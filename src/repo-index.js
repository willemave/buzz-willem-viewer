import { collectChannelFolders, gitDirArg } from "./git.js";
import { canonicalizeRoots, inferRepositoriesRoot } from "./safe-fs.js";
import { baseName, isPathInsideRoot, normalizePosixPath, rememberLocalBranch } from "./targets.js";

const INDEX_TTL_MS = 60_000;
const MAX_CHANNELS = 20;
const MAX_REPOS_PER_CHANNEL = 12;
const MAX_FILES_PER_REPO = 50_000;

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

function stripDiffPrefix(relPath) {
  return relPath.replace(/^[ab]\//, "");
}

function createIndexSnapshot(exactPaths, byBasename, localBranches, githubRepos) {
  return {
    exactPaths,
    byBasename,
    localBranches,
    githubRepos,
    primaryGitHubRepo: githubRepos[0] || "",
    hasFile(candidate) {
      const clean = normalizePosixPath(String(candidate || "").replace(/^\.\//, ""));
      if (!clean) return false;
      if (exactPaths.has(clean)) return true;
      const stripped = stripDiffPrefix(clean);
      if (stripped !== clean && exactPaths.has(stripped)) return true;
      if (!clean.includes("/")) return byBasename.has(clean);
      const matches = byBasename.get(baseName(clean));
      if (!matches) return false;
      return matches.some((m) => m.path === clean || m.path === stripped || m.path.endsWith(`/${clean}`) || m.path.endsWith(`/${stripped}`));
    },
    resolveFile(candidate) {
      const clean = normalizePosixPath(String(candidate || "").replace(/^\.\//, ""));
      if (!clean) return null;
      const stripped = stripDiffPrefix(clean);
      if (exactPaths.has(clean)) return { dir: exactPaths.get(clean), path: clean };
      if (stripped !== clean && exactPaths.has(stripped)) {
        return { dir: exactPaths.get(stripped), path: stripped };
      }
      const matches = byBasename.get(baseName(clean));
      if (!matches || matches.length === 0) return null;
      const exact = matches.find((m) => m.path === clean) || (stripped !== clean ? matches.find((m) => m.path === stripped) : null);
      if (exact) return exact;
      if (clean.includes("/")) {
        const suffix =
          matches.find((m) => m.path.endsWith(`/${clean}`)) ||
          (stripped !== clean ? matches.find((m) => m.path.endsWith(`/${stripped}`)) : null);
        return suffix || null;
      }
      // Prefer shortest repo-relative path for bare filenames.
      return matches[0];
    },
    isLocalBranch(name) {
      const clean = String(name || "").trim().toLowerCase();
      return Boolean(clean && localBranches.has(clean));
    },
  };
}

/**
 * Lightweight per-channel workspace index warmed asynchronously with 1× ls-files,
 * 1× for-each-ref, and 1× remote get-url per workspace repo. Provides O(1) synchronous
 * lookups for bare filenames, branch disambiguation, and PR #123 links.
 */
export function createRepoIndex() {
  const entries = new Map(); // channelId -> { snapshot, updatedAt, version }
  const inFlight = new Map(); // channelId -> Promise
  const listeners = new Set();
  let rev = 0;

  const notify = () => {
    rev++;
    for (const fn of listeners) fn();
  };

  async function indexRepo(git, dir) {
    const top = (
      await git(["-C", gitDirArg(dir), "rev-parse", "--show-toplevel"], {
        limit: 4096,
        timeoutMs: 2000,
      }).catch(() => "")
    ).trim();
    if (!top) return { dir, files: [], branches: [], githubRepo: "" };
    const at = ["-C", gitDirArg(top)];
    const [filesRaw, branchesRaw, remoteRaw] = await Promise.all([
      git([...at, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
        limit: 4 * 1024 * 1024,
        timeoutMs: 5000,
      }).catch(() => ""),
      git([...at, "for-each-ref", "--format=%(refname:short)", "refs/heads"], {
        limit: 256 * 1024,
        timeoutMs: 3000,
      }).catch(() => ""),
      git([...at, "remote", "get-url", "origin"], {
        limit: 4096,
        timeoutMs: 2000,
      }).catch(() => ""),
    ]);
    const files = filesRaw ? filesRaw.split("\0").filter(Boolean).slice(0, MAX_FILES_PER_REPO) : [];
    const branches = branchesRaw
      ? branchesRaw
          .split("\n")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    const githubRepo = parseGitHubRemote(remoteRaw);
    return { dir: top, files, branches, githubRepo };
  }

  return {
    version: () => rev,
    versionFor(channelId) {
      const key = channelId || "__default";
      return entries.get(key)?.version || 0;
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    lookup(channelId) {
      const key = channelId || "__default";
      return entries.get(key)?.snapshot || null;
    },
    invalidate(channelId) {
      if (channelId) {
        entries.delete(channelId);
      } else {
        entries.clear();
      }
    },
    clear() {
      entries.clear();
      inFlight.clear();
      listeners.clear();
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
      const channelVer = channelFolders ? channelFolders.versionFor(channelId) : 0;
      const rootsKey = `${(approvedRoots || []).join("\0")}|${(extraRoots || []).join("\0")}|${channelVer}`;
      const existing = entries.get(key);
      if (
        !force &&
        existing &&
        existing.rootsKey === rootsKey &&
        Date.now() - existing.updatedAt < INDEX_TTL_MS
      ) {
        return existing.snapshot;
      }
      if (inFlight.has(key)) return inFlight.get(key);

      const job = (async () => {
        try {
          const [{ folders, repoFolders }, canonicalApproved] = await Promise.all([
            collectChannelFolders({ ctx, host, channelId, scope, approvedRoots, extraRoots, channelFolders }),
            canonicalizeRoots(host, [...approvedRoots, ...extraRoots]),
          ]);
          const canonicalRepoFolders = await canonicalizeRoots(host, repoFolders);
          const repoParent = inferRepositoriesRoot(canonicalRepoFolders);
          const allowed = repoParent
            ? [...canonicalApproved, ...canonicalRepoFolders, repoParent]
            : [...canonicalApproved, ...canonicalRepoFolders];
          if (allowed.length === 0) return null;

          const merged = [...folders, ...(repoRegistry?.dirs?.() || [])];
          const canonical = (await canonicalizeRoots(host, merged))
            .filter((dir) => allowed.some((root) => isPathInsideRoot(dir, root)))
            .slice(0, MAX_REPOS_PER_CHANNEL);
          if (canonical.length === 0) return null;

          // Bounded parallel repo indexing (max 4 concurrent repos).
          const results = [];
          for (let i = 0; i < canonical.length; i += 4) {
            const slice = canonical.slice(i, i + 4);
            const batch = await Promise.all(slice.map((dir) => indexRepo(git, dir)));
            results.push(...batch);
          }

          const exactPaths = new Map();
          const byBasename = new Map();
          const localBranches = new Set();
          const githubRepos = [];
          const seenGh = new Set();
          const seenRepoDirs = new Set();

          for (const repo of results) {
            if (!repo.dir || seenRepoDirs.has(repo.dir)) continue;
            seenRepoDirs.add(repo.dir);
            if (repo.githubRepo && !seenGh.has(repo.githubRepo)) {
              seenGh.add(repo.githubRepo);
              githubRepos.push(repo.githubRepo);
            }
            for (const branch of repo.branches) {
              localBranches.add(branch.toLowerCase());
              rememberLocalBranch(branch);
            }
            for (const relPath of repo.files) {
              if (!exactPaths.has(relPath)) exactPaths.set(relPath, repo.dir);
              const name = baseName(relPath);
              if (!name) continue;
              let list = byBasename.get(name);
              if (!list) {
                list = [];
                byBasename.set(name, list);
              }
              if (list.length < 16) list.push({ dir: repo.dir, path: relPath });
            }
          }
          for (const list of byBasename.values()) {
            list.sort((a, b) => a.path.length - b.path.length);
          }

          const snapshot = createIndexSnapshot(exactPaths, byBasename, localBranches, githubRepos);
          const prevVersion = entries.get(key)?.version || 0;
          entries.set(key, { snapshot, updatedAt: Date.now(), version: prevVersion + 1, rootsKey });
          if (entries.size > MAX_CHANNELS) {
            const oldest = entries.keys().next().value;
            if (oldest !== undefined) entries.delete(oldest);
          }
          notify();
          return snapshot;
        } catch {
          return null;
        } finally {
          inFlight.delete(key);
        }
      })();

      inFlight.set(key, job);
      return job;
    },
  };
}
