import { collectChannelFolders, gitDirArg } from "./git.js";
import { canonicalizeRoots, repositoryDiscoveryRoots } from "./safe-fs.js";
import { baseName, isPathInsideRoot, normalizePosixPath, rememberLocalBranch } from "./targets.js";

const INDEX_TTL_MS = 60_000;
const MAX_CHANNELS = 20;
const MAX_REPOS_PER_CHANNEL = 12;
const MAX_FILES_PER_REPO = 200_000;
const MAX_CACHED_FILES = 350_000;
const MAX_CACHED_REPOS = 32;
const MAX_UNTRACKED_SCAN_FILES = 50_000;

/** Extracts `owner/repo` from a GitHub HTTPS or SSH remote URL, or returns "". */
export function parseGitHubRemote(remoteUrl) {
  const raw = String(remoteUrl || "").trim();
  if (!raw) return "";
  const m =
    /^(?:https?:\/\/(?:[^@\s/]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/i.exec(
      raw,
    );
  return m ? `${m[1]}/${m[2]}` : "";
}

/** Keep only whole NUL-delimited paths when Git hits the output limit. */
async function listPaths(git, dir, flags, limit, maxFiles) {
  const { stdout, truncated } = await git(["-C", dir, "ls-files", "-z", ...flags], {
    limit,
    timeoutMs: 5000,
    allowTruncate: true,
  });
  const end = stdout.lastIndexOf("\0");
  const paths = end > 0 ? stdout.slice(0, end).split("\0", maxFiles) : [];
  return { paths, truncated: truncated || paths.length === maxFiles };
}

async function indexCheckout(git, top, head) {
  const [tracked, branches, remote] = await Promise.all([
    listPaths(git, top, ["--cached"], 16 * 1024 * 1024, MAX_FILES_PER_REPO),
    git(["-C", top, "for-each-ref", "--format=%(refname:short)", "refs/heads"], {
      limit: 256 * 1024,
      timeoutMs: 3000,
    }).catch(() => ""),
    git(["-C", top, "remote", "get-url", "origin"], { limit: 4096, timeoutMs: 2000 }).catch(() => ""),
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
  for (const path of paths) {
    const name = path.slice(path.lastIndexOf("/") + 1);
    const matches = names.get(name);
    if (matches === undefined) names.set(name, path);
    else if (typeof matches === "string") names.set(name, [matches, path]);
    else matches.push(path);
  }
  return {
    top,
    names,
    head,
    complete,
    size: paths.length,
    branches: branches.trim().split("\n").filter(Boolean),
    githubRepo: parseGitHubRemote(remote),
    at: Date.now(),
  };
}

/** A chat keeps checkout order. Multiple chats can share the same bounded index of filenames. */
function createIndexSnapshot(dirs, checkouts, contextMetadata, allIncluded) {
  const branches = new Set();
  let primaryGitHubRepo = "";
  for (const checkout of contextMetadata) {
    if (!primaryGitHubRepo && checkout?.githubRepo) primaryGitHubRepo = checkout.githubRepo;
    for (const branch of checkout?.branches || []) {
      rememberLocalBranch(branch);
      branches.add(branch.toLowerCase());
    }
  }
  function resolveFile(candidate) {
    const path = normalizePosixPath(candidate);
    const stripped = path.replace(/^[ab]\//, "");
    const name = baseName(path);
    let diffMatch = null;
    let suffixMatch = null;
    let diffSuffixMatch = null;
    for (const dir of dirs) {
      const checkout = checkouts.get(dir);
      if (!checkout) return null;
      const matches = checkout.names.get(name);
      if (!matches) continue;
      const paths = typeof matches === "string" ? [matches] : matches;
      for (const file of paths) {
        if (file === path) return { dir, path: file };
        if (file === stripped && !diffMatch) diffMatch = { dir, path: file };
        if (file.endsWith("/" + path) && (!suffixMatch || file.length < suffixMatch.path.length)) {
          suffixMatch = { dir, path: file };
        } else if (path !== stripped && file.endsWith("/" + stripped) &&
          (!diffSuffixMatch || file.length < diffSuffixMatch.path.length)) {
          diffSuffixMatch = { dir, path: file };
        }
      }
    }
    return diffMatch || suffixMatch || diffSuffixMatch;
  }
  return {
    primaryGitHubRepo,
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
    isLocalBranch: (name) => branches.has(String(name || "").trim().toLowerCase()),
  };
}

export function createRepoIndex() {
  const entries = new Map();
  const inFlight = new Map();
  const listeners = new Set();
  let checkouts = new Map();
  let builds = new Map();
  let heads = new Map();
  let rev = 0;

  // Sharing by canonical worktree (not Git's common directory) preserves branch contents.
  async function warmCheckout(git, dir, allowed, cache, jobs, revisions) {
    const info = await git(["-C", gitDirArg(dir), "rev-parse", "--show-toplevel", "--revs-only", "HEAD"], {
      limit: 4096,
      timeoutMs: 2000,
    }).catch(() => "");
    const [top, head = ""] = info.trim().split("\n");
    if (!top || !allowed.some((root) => isPathInsideRoot(top, root))) return null;
    // Overlapping chat warmers can observe different HEADs of the same worktree.
    // A slower build must never publish after a newer observed revision.
    revisions.delete(top);
    revisions.set(top, head);
    if (revisions.size > 256) revisions.delete(revisions.keys().next().value);
    const hit = cache.get(top);
    if (hit && hit.head === head && Date.now() - hit.at < INDEX_TTL_MS) return hit;
    const key = top + "\0" + head;
    if (!jobs.has(key)) {
      jobs.set(key, indexCheckout(git, top, head).finally(() => jobs.delete(key)));
    }
    const checkout = await jobs.get(key);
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
    } else {
      entries.clear();
      inFlight.clear();
      checkouts = new Map();
      builds = new Map();
      heads = new Map();
    }
    if (changed) {
      rev++;
      notify();
    }
  }

  return {
    version: () => rev,
    versionFor: (id) => entries.get(id || "__default")?.version || 0,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    lookup: (id) => entries.get(id || "__default")?.snapshot || null,
    invalidate,
    clear() {
      listeners.clear();
      invalidate();
    },
    async warm({
      channelId,
      scope = "",
      ctx,
      git,
      host,
      approvedRoots = [],
      extraRoots = [],
      repoRegistry,
      channelFolders,
      force = false,
    }) {
      if (!git) return null;
      const key = channelId || "__default";
      const rootsKey = JSON.stringify([scope, approvedRoots, extraRoots, channelFolders?.versionFor(channelId)]);
      if (force) invalidate(key);
      const existing = entries.get(key);
      if (existing?.rootsKey === rootsKey && existing.host === host &&
          Date.now() - existing.at < INDEX_TTL_MS && existing.dirs.every((dir) => checkouts.has(dir))) {
        return existing.snapshot;
      }
      const pending = inFlight.get(key);
      if (pending?.rootsKey === rootsKey && pending.host === host) return pending.promise;
      const task = { rootsKey, host };
      inFlight.set(key, task);
      const cache = checkouts;
      const jobs = builds;
      const revisions = heads;
      task.promise = (async () => {
        const [{ folders, repoFolders }, approved] = await Promise.all([
          collectChannelFolders({ ctx, host, channelId, scope, approvedRoots, extraRoots, channelFolders }),
          canonicalizeRoots(host, [...approvedRoots, ...extraRoots]),
        ]);
        const allowed = [...approved, ...repositoryDiscoveryRoots(repoFolders)];
        const recent = repoRegistry?.dirs?.() || [];
        const context = await canonicalizeRoots(host, folders.slice(0, MAX_REPOS_PER_CHANNEL));
        const previous = await canonicalizeRoots(host, recent.slice(0, MAX_REPOS_PER_CHANNEL));
        // For a chat without a Canvas or previous open, index previously approved
        // checkouts for file lookups. Only chat context contributes PR/branch shortcuts.
        const candidates = [...new Set([...context, ...previous, ...approved])].filter((dir) =>
          allowed.some((root) => isPathInsideRoot(dir, root)),
        );
        if (!candidates.length) {
          if (inFlight.get(key) === task && entries.delete(key)) {
            rev++;
            notify();
          }
          return null;
        }
        const kept = new Map();
        const contextMetadata = [];
        let fileCount = 0;
        let allIncluded = folders.length <= MAX_REPOS_PER_CHANNEL && recent.length <= MAX_REPOS_PER_CHANNEL;
        for (const dir of candidates.slice(0, MAX_REPOS_PER_CHANNEL)) {
          if (inFlight.get(key) !== task) return null;
          const checkout = await warmCheckout(git, dir, allowed, cache, jobs, revisions).catch(() => null);
          if (!checkout) {
            allIncluded = false;
            continue;
          }
          if (kept.has(checkout.top)) continue;
          if (context.includes(dir) || previous.includes(dir)) {
            contextMetadata.push({ branches: checkout.branches, githubRepo: checkout.githubRepo });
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
        const snapshot = createIndexSnapshot(
          dirs, cache, contextMetadata, allIncluded && candidates.length <= MAX_REPOS_PER_CHANNEL,
        );
        entries.set(key, { at: Date.now(), dirs, host, rootsKey, snapshot, version: ++rev });
        if (entries.size > MAX_CHANNELS) entries.delete(entries.keys().next().value);
        notify();
        return snapshot;
      })().catch(() => null).finally(() => {
        if (inFlight.get(key) === task) inFlight.delete(key);
      });
      return task.promise;
    },
  };
}
