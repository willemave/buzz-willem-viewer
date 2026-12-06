import { collectChannelFolders, gitDirArg, isKnownNonGitDir } from "./git.js";
import { canonicalizeRoots, repositoryDiscoveryRoots } from "./safe-fs.js";
import { baseName, isPathInsideRoot, normalizePosixPath, rememberLocalBranch } from "./targets.js";

const INDEX_TTL_MS = 60_000;
const FRESH_REFRESH_MS = 10_000;
const TOPLEVEL_TTL_MS = 300_000;
const MAX_TOPLEVEL_CACHE = 512;
const MAX_CHANNELS = 20;
const MAX_REPOS_PER_CHANNEL = 12;
const MAX_TRACKED_BYTES = 32 * 1024 * 1024;
const MAX_FILES_PER_REPO = 300_000;
const MAX_CACHED_FILES = 1_000_000;
const MAX_CACHED_REPOS = 32;
const MAX_UNTRACKED_SCAN_FILES = 50_000;

/** Extracts `owner/repo` from a GitHub HTTPS or SSH remote URL, or returns "". */
export function parseGitHubRemote(remoteUrl) {
  const raw = String(remoteUrl || "").trim();
  if (!raw) return "";
  const m =
    /^(?:https?:\/\/(?:[^@\s/]+@)?github\.com\/|ssh:\/\/[^@\s/]+@github\.com\/|[^@\s/:]+@github\.com:)([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/i.exec(
      raw,
    );
  return m ? `${m[1]}/${m[2]}` : "";
}

/** Keep only whole NUL-delimited paths when Git hits the output limit. */
async function listPaths(git, dir, flags, limit, maxFiles) {
  const { stdout, truncated } = await git(["-C", dir, "ls-files", "-z", ...flags], {
    limit,
    timeoutMs: 8000,
    allowTruncate: true,
  });
  const end = stdout.lastIndexOf("\0");
  const paths = end > 0 ? stdout.slice(0, end).split("\0", maxFiles) : [];
  return { paths, truncated: truncated || paths.length === maxFiles };
}

async function fetchCheckoutMetadata(git, top) {
  const [branches, remote] = await Promise.all([
    git(["-C", top, "for-each-ref", "--format=%(refname:short)", "refs/heads"], {
      limit: 256 * 1024,
      timeoutMs: 3000,
    }).catch(() => ""),
    git(["-C", top, "remote", "get-url", "origin"], { limit: 4096, timeoutMs: 2000 }).catch(() => ""),
  ]);
  return {
    branches: branches.trim().split("\n").filter(Boolean),
    githubRepo: parseGitHubRemote(remote),
  };
}

async function indexCheckout(git, top, head, { needMetadata = true } = {}) {
  const [tracked, meta] = await Promise.all([
    listPaths(git, top, ["--cached"], MAX_TRACKED_BYTES, MAX_FILES_PER_REPO),
    needMetadata ? fetchCheckoutMetadata(git, top) : Promise.resolve(null),
  ]);
  let paths = tracked.paths;
  let complete = false;
  if (!tracked.truncated && paths.length < MAX_UNTRACKED_SCAN_FILES) {
    // Walking untracked files in large worktrees can take seconds. Exact-path
    // lookup still finds new files there on click.
    const untracked = await listPaths(
      git, top, ["--others", "--exclude-standard"],
      4 * 1024 * 1024, MAX_UNTRACKED_SCAN_FILES - paths.length,
    ).catch(() => null);
    if (untracked) {
      paths = paths.concat(untracked.paths);
      complete = !untracked.truncated;
    }
  }
  const names = new Map();
  const dirPaths = new Set();
  for (const path of paths) {
    const slash = path.lastIndexOf("/");
    const name = path.slice(slash + 1);
    const matches = names.get(name);
    if (matches === undefined) names.set(name, path);
    else if (typeof matches === "string") names.set(name, [matches, path]);
    else matches.push(path);
    for (let i = slash; i > 0; i = path.lastIndexOf("/", i - 1)) {
      const dir = path.slice(0, i);
      if (dirPaths.has(dir)) break;
      dirPaths.add(dir);
    }
  }
  return {
    top,
    names,
    dirPaths,
    head,
    complete,
    size: paths.length,
    hasMetadata: Boolean(meta),
    branches: meta?.branches || [],
    githubRepo: meta?.githubRepo || "",
    at: Date.now(),
  };
}

/** A chat keeps checkout order. Multiple chats can share the same bounded index of filenames. */
function createIndexSnapshot(dirs, checkouts, contextMetadata, allIncluded, builtAt = Date.now()) {
  const branches = new Set();
  let primaryGitHubRepo = "";
  for (const checkout of contextMetadata) {
    if (!primaryGitHubRepo && checkout?.githubRepo) primaryGitHubRepo = checkout.githubRepo;
    for (const branch of checkout?.branches || []) {
      rememberLocalBranch(branch);
      branches.add(branch.toLowerCase());
    }
  }
  function resolveFile(candidate, { preferDir = "" } = {}) {
    const path = normalizePosixPath(candidate);
    const stripped = path.replace(/^[ab]\//, "");
    const name = baseName(path);
    const slash = path.indexOf("/");
    const firstSeg = slash > 0 ? path.slice(0, slash) : "";
    const afterRepoPrefix = slash > 0 ? path.slice(slash + 1) : "";
    const orderedDirs =
      preferDir && dirs.includes(preferDir) && dirs[0] !== preferDir
        ? [preferDir, ...dirs.filter((dir) => dir !== preferDir)]
        : dirs;
    let repoPrefixMatch = null;
    let diffMatch = null;
    let suffixMatch = null;
    let diffSuffixMatch = null;
    for (const dir of orderedDirs) {
      const checkout = checkouts.get(dir);
      if (!checkout) return null;
      const matches = checkout.names.get(name);
      if (!matches) continue;
      const paths = typeof matches === "string" ? [matches] : matches;
      const dirPrefixMatches = Boolean(firstSeg && afterRepoPrefix && baseName(dir) === firstSeg);
      for (const file of paths) {
        if (file === path) return { dir, path: file };
        if (dirPrefixMatches && file === afterRepoPrefix && !repoPrefixMatch) {
          repoPrefixMatch = { dir, path: file };
        }
        if (file === stripped && !diffMatch) diffMatch = { dir, path: file };
        if (file.endsWith("/" + path) && (!suffixMatch || file.length < suffixMatch.path.length)) {
          suffixMatch = { dir, path: file };
        } else if (path !== stripped && file.endsWith("/" + stripped) &&
          (!diffSuffixMatch || file.length < diffSuffixMatch.path.length)) {
          diffSuffixMatch = { dir, path: file };
        }
      }
    }
    return repoPrefixMatch || diffMatch || suffixMatch || diffSuffixMatch;
  }
  const dirsByRepo = new Map();
  for (const dir of dirs) {
    const gh = checkouts.get(dir)?.githubRepo;
    if (gh) {
      const key = gh.toLowerCase();
      if (!dirsByRepo.has(key)) dirsByRepo.set(key, dir);
    }
  }
  const frozenDirs = Object.freeze([...dirs]);
  return {
    at: builtAt,
    isStale: () => Date.now() - builtAt >= FRESH_REFRESH_MS,
    primaryGitHubRepo,
    dirs: frozenDirs,
    dirForGitHubRepo: (repo) => dirsByRepo.get(String(repo || "").trim().toLowerCase()) || "",
    get complete() {
      return allIncluded && dirs.length > 0 && dirs.every((dir) => checkouts.get(dir)?.complete);
    },
    resolveFile,
    hasFile(candidate) {
      // Message rendering only needs to know whether a bare filename exists.
      const path = normalizePosixPath(candidate);
      if (path.includes("/") || !dirs.every((dir) => checkouts.has(dir))) return Boolean(resolveFile(path));
      return dirs.some((dir) => checkouts.get(dir).names.has(path));
    },
    hasDir(candidate) {
      const path = normalizePosixPath(candidate).replace(/\/+$/, "");
      if (!path || path.length < 2) return false;
      return dirs.some((dir) => checkouts.get(dir)?.dirPaths?.has(path));
    },
    isLocalBranch: (name) => branches.has(String(name || "").trim().toLowerCase()),
  };
}

export function createRepoIndex() {
  const entries = new Map();
  const inFlight = new Map();
  const listeners = new Set();
  const lastWarmOptions = new Map();
  const lastRefreshAt = new Map();
  let checkouts = new Map();
  let builds = new Map();
  let heads = new Map();
  let topLevels = new Map();
  let rev = 0;

  function cachedTopLevel(dir) {
    const rec = topLevels.get(dir);
    if (!rec) return "";
    if (Date.now() - rec.at >= TOPLEVEL_TTL_MS) {
      topLevels.delete(dir);
      return "";
    }
    return rec.top;
  }

  function rememberTopLevel(dir, top) {
    if (!dir || !top) return;
    topLevels.delete(dir);
    topLevels.set(dir, { top, at: Date.now() });
    if (topLevels.size > MAX_TOPLEVEL_CACHE) {
      topLevels.delete(topLevels.keys().next().value);
    }
  }

  // Sharing by canonical worktree (not Git's common directory) preserves branch contents.
  async function warmCheckout(git, dir, allowed, cache, jobs, revisions, { needMetadata = true, refresh = false } = {}) {
    if (isKnownNonGitDir(git, dir)) return null;
    const info = await git(["-C", gitDirArg(dir), "rev-parse", "--show-toplevel", "--revs-only", "HEAD"], {
      limit: 4096,
      timeoutMs: 2000,
    }).catch(() => "");
    const [top, head = ""] = info.trim().split("\n");
    if (!top || !allowed.some((root) => isPathInsideRoot(top, root))) return null;
    rememberTopLevel(dir, top);
    rememberTopLevel(top, top);
    // Overlapping chat warmers can observe different HEADs of the same worktree.
    // A slower build must never publish after a newer observed revision.
    revisions.delete(top);
    revisions.set(top, head);
    if (revisions.size > 256) revisions.delete(revisions.keys().next().value);
    const hit = cache.get(top);
    if (hit && hit.head === head && (!refresh && Date.now() - hit.at < INDEX_TTL_MS)) {
      if (needMetadata && !hit.hasMetadata) {
        const meta = await fetchCheckoutMetadata(git, top);
        hit.branches = meta.branches;
        hit.githubRepo = meta.githubRepo;
        hit.hasMetadata = true;
      }
      return hit;
    }
    const key = top + "\0" + head + (refresh ? "\0refresh" : "");
    if (!jobs.has(key)) {
      jobs.set(key, indexCheckout(git, top, head, { needMetadata }).finally(() => jobs.delete(key)));
    }
    const checkout = await jobs.get(key);
    if (checkout && needMetadata && !checkout.hasMetadata) {
      const meta = await fetchCheckoutMetadata(git, top);
      checkout.branches = meta.branches;
      checkout.githubRepo = meta.githubRepo;
      checkout.hasMetadata = true;
    }
    return revisions.get(top) === head ? checkout : null;
  }

  function publishCheckouts(cache, kept) {
    // Move this chat's selected checkouts to the end so older chats are evicted first.
    for (const checkout of kept.values()) {
      cache.delete(checkout.top);
      cache.set(checkout.top, checkout);
    }
    let size = 0;
    for (const checkout of cache.values()) size += checkout.size;
    for (const [dir, checkout] of cache) {
      if (size <= MAX_CACHED_FILES && cache.size <= MAX_CACHED_REPOS) break;
      size -= checkout.size;
      cache.delete(dir);
    }
  }

  function notify() {
    for (const fn of listeners) fn();
  }

  function invalidate(channelId) {
    const changed = channelId ? entries.has(channelId) : entries.size > 0;
    if (channelId) {
      const entry = entries.get(channelId);
      for (const dir of entry?.dirs || []) checkouts.delete(dir);
      entries.delete(channelId);
      inFlight.delete(channelId);
      lastRefreshAt.delete(channelId);
    } else {
      entries.clear();
      inFlight.clear();
      lastWarmOptions.clear();
      lastRefreshAt.clear();
      checkouts = new Map();
      builds = new Map();
      heads = new Map();
      topLevels = new Map();
    }
    if (changed) {
      rev++;
      notify();
    }
  }

  async function warm({
    channelId,
    scope = "",
    ctx,
    git,
    host,
    extraRoots = [],
    repoRegistry,
    channelFolders,
    force = false,
    refresh = false,
  }) {
    if (!git) return null;
    const key = channelId || "__default";
    lastWarmOptions.delete(key);
    lastWarmOptions.set(key, { channelId, scope, ctx, git, host, extraRoots, repoRegistry, channelFolders });
    if (lastWarmOptions.size > MAX_CHANNELS) {
      lastWarmOptions.delete(lastWarmOptions.keys().next().value);
    }
    const rootsKey = JSON.stringify([scope, extraRoots, channelFolders?.versionFor(channelId)]);
    if (force) invalidate(key);
    const existing = entries.get(key);
    if (!refresh && existing?.rootsKey === rootsKey && existing.host === host &&
        Date.now() - existing.at < INDEX_TTL_MS && existing.dirs.every((dir) => checkouts.has(dir))) {
      return existing.snapshot;
    }
    const pending = inFlight.get(key);
    if (pending?.rootsKey === rootsKey && pending.host === host && (!refresh || pending.refresh)) {
      return pending.promise;
    }
    const task = { rootsKey, host, refresh };
    inFlight.set(key, task);
    const cache = checkouts;
    const jobs = builds;
    const revisions = heads;
    task.promise = (async () => {
      const { canvasFolders, folders, repoFolders } = await collectChannelFolders({
        ctx,
        host,
        channelId,
        scope,
        extraRoots,
        channelFolders,
      });
      const [configured, context] = await Promise.all([
        canonicalizeRoots(host, canvasFolders),
        canonicalizeRoots(host, folders),
      ]);
      // Only fall back to unrelated recently-opened checkouts when this chat has no configured or mentioned folders.
      const usePrevious = configured.length === 0 && context.length === 0;
      const recent = usePrevious ? repoRegistry?.dirs?.() || [] : [];
      const previous = usePrevious
        ? await canonicalizeRoots(host, recent.slice(0, MAX_REPOS_PER_CHANNEL))
        : [];
      const allowed = [...new Set([...configured, ...repositoryDiscoveryRoots(repoFolders)])];
      const contextSet = new Set(context);
      const configuredSet = new Set(configured);

      // Deduplicate mentioned paths by known toplevel before enforcing MAX_REPOS_PER_CHANNEL.
      const seenTops = new Set();
      const rawCandidates = [];
      for (const dir of [...new Set([...context, ...previous, ...configured])]) {
        if (!allowed.some((root) => isPathInsideRoot(dir, root))) continue;
        if (isKnownNonGitDir(git, dir)) continue;
        const knownTop = cachedTopLevel(dir);
        if (knownTop) {
          if (seenTops.has(knownTop)) continue;
          seenTops.add(knownTop);
        }
        rawCandidates.push(dir);
      }

      if (!rawCandidates.length) {
        if (inFlight.get(key) === task && entries.delete(key)) {
          rev++;
          notify();
        }
        return null;
      }
      const kept = new Map();
      const contextMetadata = [];
      let fileCount = 0;
      let allIncluded = !usePrevious || recent.length <= MAX_REPOS_PER_CHANNEL;
      let truncatedCandidates = false;
      for (const dir of rawCandidates) {
        if (inFlight.get(key) !== task) return null;
        if (kept.size >= MAX_REPOS_PER_CHANNEL) {
          const knownTop = cachedTopLevel(dir);
          if (!knownTop || !kept.has(knownTop)) {
            truncatedCandidates = true;
            break;
          }
          continue;
        }
        const needMetadata = contextSet.has(dir) || configuredSet.has(dir);
        const checkout = await warmCheckout(git, dir, allowed, cache, jobs, revisions, {
          needMetadata,
          refresh,
        }).catch(() => null);
        if (!checkout) {
          allIncluded = false;
          continue;
        }
        if (kept.has(checkout.top)) {
          if (contextSet.has(dir) && !contextMetadata.some((m) => m.top === checkout.top)) {
            contextMetadata.push({ top: checkout.top, branches: checkout.branches, githubRepo: checkout.githubRepo });
          }
          continue;
        }
        if (contextSet.has(dir)) {
          contextMetadata.push({ top: checkout.top, branches: checkout.branches, githubRepo: checkout.githubRepo });
        }
        fileCount += checkout.size;
        if (fileCount > MAX_CACHED_FILES) {
          allIncluded = false;
          break;
        }
        kept.set(checkout.top, checkout);
      }
      if (inFlight.get(key) !== task) return null;
      for (const [dir, checkout] of kept) {
        if (revisions.get(dir) !== checkout.head) {
          kept.delete(dir);
          allIncluded = false;
        }
      }
      publishCheckouts(cache, kept);
      const dirs = [...kept.keys()];
      const now = Date.now();
      const snapshot = createIndexSnapshot(
        dirs, cache, contextMetadata, allIncluded && !truncatedCandidates, now,
      );
      entries.set(key, { at: now, dirs, host, rootsKey, snapshot, version: ++rev });
      if (entries.size > MAX_CHANNELS) entries.delete(entries.keys().next().value);
      notify();
      return snapshot;
    })().catch(() => null).finally(() => {
      if (inFlight.get(key) === task) inFlight.delete(key);
    });
    return task.promise;
  }

  return {
    version: () => rev,
    versionFor: (id) => entries.get(id || "__default")?.version || 0,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    lookup: (id) => entries.get(id || "__default")?.snapshot || null,
    noteMissingCandidate(channelId) {
      const key = channelId || "__default";
      const existing = entries.get(key);
      if (!existing || inFlight.has(key)) return false;
      const now = Date.now();
      const last = Math.max(existing.at, lastRefreshAt.get(key) || 0);
      if (now - last < FRESH_REFRESH_MS) return false;
      const opts = lastWarmOptions.get(key);
      if (!opts) return false;
      lastRefreshAt.set(key, now);
      void warm({ ...opts, refresh: true });
      return true;
    },
    invalidate,
    clear() {
      listeners.clear();
      invalidate();
    },
    warm,
  };
}
