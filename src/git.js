import { createHostLookupCache } from "./host-cache.js";
import {
  assertRegularFile,
  resolveDirCached,
  resolveSafeFilePath,
  resolveTrustedChannelFolders,
} from "./safe-fs.js";
import { baseName, dirName, isPathInsideRoot, normalizePosixPath, rememberLocalBranch } from "./targets.js";

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });
export const MAX_PATCH_BYTES = 1_000_000;
export const MAX_FULL_PATCH_BYTES = 16 * 1024 * 1024;
export const TRUNCATED_PREVIEW_BYTES = 64 * 1024;
export const MAX_LIST_BYTES = 8 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 20_000;

const SAFE_GIT_FLAGS = [
  "--no-pager",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.quotepath=false",
];

const STATUS_MAP = {
  A: "added",
  D: "deleted",
  R: "renamed",
  C: "copied",
  M: "modified",
  T: "modified",
  U: "modified",
};

/** Safe git runner wrapping ctx.host.spawn("git", ...) with output, timeout, and AbortSignal caps. */
export function createGitRunner(spawn) {
  return async function git(
    args,
    {
      limit = 2 * 1024 * 1024,
      timeoutMs = DEFAULT_TIMEOUT_MS,
      acceptExitCodes = [0],
      allowTruncate = false,
      signal,
    } = {},
  ) {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    const out = [];
    const err = [];
    let size = 0;
    let stopped = null;
    let childRef = null;

    const stop = (reason) => {
      if (!stopped) stopped = reason;
      if (childRef) childRef.kill().catch(() => {});
    };

    const onAbort = () => stop("abort");
    signal?.addEventListener?.("abort", onAbort, { once: true });

    let child;
    try {
      child = await spawn("git", {
        args: [...SAFE_GIT_FLAGS, ...args],
        cwd: "~",
        env: {
          GIT_OPTIONAL_LOCKS: "0",
          GIT_TERMINAL_PROMPT: "0",
          LC_ALL: "C",
        },
        onStdout(data) {
          if (stopped) return;
          const remaining = limit - size;
          if (data.length > remaining) {
            if (allowTruncate && remaining > 0) out.push(data.slice(0, remaining));
            size = limit + 1;
            stop("big");
          } else {
            size += data.length;
            out.push(data);
          }
        },
        onStderr(data) {
          if (err.length < 32) err.push(data);
        },
      });
    } catch (spawnErr) {
      signal?.removeEventListener?.("abort", onAbort);
      if (stopped === "abort") throw new DOMException("Aborted", "AbortError");
      throw spawnErr;
    }
    childRef = child;
    if (stopped) child.kill().catch(() => {});

    const timer = setTimeout(() => stop("slow"), timeoutMs);
    // Only the empty-tree hash reads stdin. Closing it is a separate host IPC.
    if (args.includes("--stdin")) await child.end().catch(() => {});
    let code;
    try {
      code = await child.exited;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
    }

    if (stopped === "abort") throw new DOMException("Aborted", "AbortError");
    if (stopped === "big") {
      if (allowTruncate) return { stdout: out.join(""), truncated: true };
      throw new Error("Output exceeded viewer size limit.");
    }
    if (stopped === "slow") throw new Error("git command timed out.");
    if (!acceptExitCodes.includes(code)) {
      const msg = err.join("").trim().split("\n")[0];
      throw new Error(msg || `git exited with code ${code}`);
    }
    const stdout = out.join("");
    return allowTruncate ? { stdout, truncated: false } : stdout;
  };
}

/** Runs an async mapper across items with bounded concurrency while preserving output order. */
async function mapBounded(items, concurrency, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

const MAX_SEARCH_REPOS = 24;
export const MAX_REPOSITORY_FOLDERS = 256;
const repositoryFoldersLookup = createHostLookupCache(15_000, 32);
const REPO_FOLDERS_TIMEOUT_MS = 3000;

/** Lists Buzz's configured community repositories folders (cached briefly per host + scope). */
export async function getRepositoryFolders(host, scope, { timeoutMs = REPO_FOLDERS_TIMEOUT_MS } = {}) {
  if (!host?.repositoryFolders || !scope) return [];
  return repositoryFoldersLookup(host, `${timeoutMs}:${scope}`, async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const folders = await host.repositoryFolders({ scope, viewer: "", incarnation: "" }, controller.signal);
      const paths = new Set();
      for (const folder of Array.isArray(folders) ? folders : []) {
        const path = typeof folder === "string" ? folder : folder?.path;
        if (typeof path === "string" && path.trim()) paths.add(path.trim());
        if (paths.size === MAX_REPOSITORY_FOLDERS) break;
      }
      return [...paths];
    } finally {
      clearTimeout(timer);
    }
  }).catch(() => []);
}

async function directoryExists(host, dir, subdir) {
  if (!host?.resolveDirectory || !subdir) return true;
  const sub = dir.endsWith("/") ? dir + subdir : dir + "/" + subdir;
  return Boolean(await resolveDirCached(host, sub, { allowMissing: true }));
}

async function lsFilesMatch(git, candidates, pathspec, concurrency, { includeUntracked, host, exactPath } = {}) {
  const flags = includeUntracked ? ["--cached", "--others", "--exclude-standard"] : ["--cached"];
  const parent = exactPath && dirName(exactPath);
  // Consume concurrent probes in checkout order. A later slow repository can
  // never outrank a hit already found in an earlier one.
  for (let i = 0; i < candidates.length; i += concurrency) {
    const controller = new AbortController();
    const jobs = candidates.slice(i, i + concurrency).map(async (dir) => {
      if (parent && !(await directoryExists(host, dir, parent))) return null;
      if (controller.signal.aborted) return null;
      const out = await git(["-C", gitDirArg(dir), "ls-files", "-z", ...flags, "--", pathspec], {
        limit: 256 * 1024,
        timeoutMs: 4000,
        signal: controller.signal,
      }).catch(() => "");
      const paths = out.split("\0").filter(Boolean);
      const path = exactPath
        ? paths.find((item) => item === exactPath)
        : paths.sort((a, b) => a.length - b.length)[0];
      return path ? { dir, path } : null;
    });
    for (const job of jobs) {
      const hit = await job;
      if (hit) {
        controller.abort();
        return hit;
      }
    }
  }
  return null;
}

function searchablePath(relPath) {
  const wanted = String(relPath || "").replace(/^\.\//, "");
  if (!wanted || wanted.includes("\0") || /[*?[\]\\]/.test(wanted) || /(?:^|\/)\.\.(?:\/|$)/.test(wanted)) {
    return "";
  }
  return wanted;
}

export async function findFileBySuffix(git, dirs, relPath, { maxRepos = MAX_SEARCH_REPOS, includeUntracked = false } = {}) {
  const wanted = searchablePath(relPath);
  if (!git || !wanted) return null;
  const candidates = [...new Set(dirs.filter(Boolean))].slice(0, maxRepos);
  return lsFilesMatch(git, candidates, `:(glob)**/${wanted}`, includeUntracked ? 6 : 8, { includeUntracked });
}

/**
 * Finds a repository-relative path, such as a bare `CommentStrip.js` or
 * `apps/foo/bar.yaml` from chat, in the given repositories. Returns the first
 * repository (in order) holding a tracked or untracked file whose path is,
 * or ends with, `relPath`.
 */
export async function findFileInRepos(
  git,
  dirs,
  relPath,
  { maxRepos, host = null, exactOnly = false, includeUntrackedGlob = true } = {},
) {
  const wanted = searchablePath(relPath);
  if (!git || !wanted) return null;
  const unique = [...new Set(dirs.filter(Boolean))];
  if (unique.length === 0) return null;

  // Fast exact-path pass for multi-segment repo-relative paths before glob fallback.
  if (wanted.includes("/")) {
    const exactDirs = unique.slice(0, Math.min(maxRepos ?? MAX_REPOSITORY_FOLDERS, MAX_REPOSITORY_FOLDERS));
    const exact = await lsFilesMatch(git, exactDirs, `:(top,literal)${wanted}`, 8, {
      includeUntracked: true,
      host,
      exactPath: wanted,
    });
    if (exact) return exact;
  }
  if (exactOnly) return null;
  const cachedHit = await findFileBySuffix(git, unique, wanted, { maxRepos });
  if (cachedHit || !includeUntrackedGlob) return cachedHit;
  return findFileBySuffix(git, unique, wanted, { maxRepos, includeUntracked: true });
}

/**
 * Searches linked worktrees of candidate repositories whose top-level directory
 * matches `relPath`'s leading segment (for files that exist only on a worktree branch).
 */
export async function findFileInRepositoryWorktrees(git, host, repoDirs, relPath, { excludeDirs = [] } = {}) {
  const wanted = String(relPath || "").replace(/^\.\//, "");
  if (!git || !wanted || !wanted.includes("/") || !Array.isArray(repoDirs) || repoDirs.length === 0) {
    return null;
  }
  const firstSeg = wanted.split("/")[0];
  if (!firstSeg || firstSeg === "." || firstSeg === "..") return null;

  const matches = await mapBounded(repoDirs, 12, (dir) => directoryExists(host, dir, firstSeg));
  const matchingRepos = repoDirs.filter((_, i) => matches[i]).slice(0, 12);
  if (matchingRepos.length === 0) return null;

  const excluded = new Set(excludeDirs.filter(Boolean));
  const worktrees = await discoverWorktrees(git, matchingRepos);
  const worktreeDirs = worktrees.map((wt) => wt.dir).filter((dir) => dir && !excluded.has(dir));
  if (worktreeDirs.length === 0) return null;
  return findFileInRepos(git, worktreeDirs, wanted, { host, exactOnly: true, maxRepos: 128 });
}

/** Lightweight probe that identifies top-level git repositories and their current branch. */
export async function discoverGitRepos(git, folders, { maxRepos = MAX_REPOSITORY_FOLDERS } = {}) {
  if (!git) return [];
  const candidates = [...new Set((folders || []).filter(Boolean))].slice(0, maxRepos);
  if (candidates.length === 0) return [];
  const probed = await mapBounded(candidates, 8, async (folder) => {
    try {
      const raw = await git(["-C", gitDirArg(folder), "rev-parse", "--show-toplevel", "--abbrev-ref", "HEAD"], {
        limit: 4096,
        timeoutMs: 3000,
      });
      const lines = raw
        .trim()
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const top = lines[0];
      if (!top) return null;
      const headRef = lines[1] || "";
      const detached = headRef === "HEAD";
      const branch = detached ? "" : headRef;
      const name = baseName(top);
      return {
        dir: top,
        head: "",
        branch,
        detached,
        isMain: true,
        name,
        repoName: name,
        label: branch ? `${name} (${branch})` : name,
      };
    } catch {
      return null;
    }
  });

  const seen = new Set();
  const repos = [];
  for (const entry of probed) {
    if (!entry || seen.has(entry.dir)) continue;
    seen.add(entry.dir);
    if (entry.branch) rememberLocalBranch(entry.branch);
    repos.push(entry);
  }
  return repos;
}

/** Converts `~/foo` to `foo` relative to `~` for `git -C`. */
export function gitDirArg(folder) {
  const m = /^~(?:[\\/](.*))?$/.exec(String(folder || "").trim());
  return m ? m[1] || "." : String(folder || "").trim();
}

/** Extracts workspace folders from Buzz's managed workspace block or plain Markdown Canvas paths. */
export function parseCanvasFolders(canvasMarkdown) {
  if (!canvasMarkdown || typeof canvasMarkdown !== "string") return [];
  const folders = [];
  const seen = new Set();
  const add = (raw) => {
    const clean = String(raw || "").replace(/[),.;:]+$/, "").trim();
    if (!clean || clean.includes("\0") || /(?:^|\/)\.\.(?:\/|$)/.test(clean)) return;
    if (!/^(?:\/|~(?:\/|$))/.test(clean)) return;
    const norm = normalizePosixPath(clean);
    if (seen.has(norm)) return;
    seen.add(norm);
    if (folders.length < 20) folders.push(norm);
  };

  // Official Buzz workspace Canvas metadata header: <!-- buzz-session-workspace:v1 {"folders":[...]} -->
  const metaMatch = /^<!--\s*buzz-session-workspace:v1\s+([\s\S]*?)\s*-->/.exec(canvasMarkdown.trimStart());
  if (metaMatch) {
    try {
      const parsed = JSON.parse(metaMatch[1]);
      if (Array.isArray(parsed?.folders)) {
        for (const folder of parsed.folders) add(folder);
      }
    } catch {
      // Malformed header JSON; fall back to Markdown line scan.
    }
  }

  const lines = canvasMarkdown.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("<!--")) continue;
    const candidates = [];
    for (const m of line.matchAll(/`((?:\/|~\/)[^`\n]+)`/g)) candidates.push(m[1]);
    const listMatch = /^(?:[-*+]|\d+\.)\s+((?:\/|~\/)\S+)/.exec(line);
    if (listMatch) candidates.push(listMatch[1]);
    if (/^(?:\/|~\/)\S+$/.test(line)) candidates.push(line);
    for (const cand of candidates) add(cand);
    if (folders.length >= 20) break;
  }
  return folders;
}

/** Parses `git worktree list --porcelain -z` into structured worktree entries. */
export function parseWorktreePorcelainZ(output) {
  if (!output) return [];
  const tokens = output.split("\0");
  const list = [];
  let current = null;

  const commit = () => {
    if (!current || !current.dir || current.bare || current.prunable) return;
    const name = baseName(current.dir);
    const branch = current.branch || (current.detached ? `detached@${(current.head || "").slice(0, 7)}` : "");
    list.push({
      dir: current.dir,
      head: current.head || "",
      branch: current.branch || "",
      detached: Boolean(current.detached),
      isMain: list.length === 0,
      name,
      label: branch ? `${name} (${branch})` : name,
    });
  };

  for (const token of tokens) {
    if (token === "") {
      commit();
      current = null;
      continue;
    }
    if (token.startsWith("worktree ")) {
      commit();
      current = { dir: token.slice("worktree ".length) };
    } else if (!current) {
      continue;
    } else if (token.startsWith("HEAD ")) {
      current.head = token.slice("HEAD ".length);
    } else if (token.startsWith("branch refs/heads/")) {
      current.branch = token.slice("branch refs/heads/".length);
    } else if (token === "bare") {
      current.bare = true;
    } else if (token === "detached") {
      current.detached = true;
    } else if (token === "prunable" || token.startsWith("prunable ")) {
      current.prunable = true;
    }
  }
  commit();
  return list;
}

/** Discovers all git worktrees reachable from the given workspace folders (bounded parallel). */
export async function discoverWorktrees(git, folders) {
  const cleanFolders = [...new Set((folders || []).filter(Boolean))];
  const familyByDir = new Map();
  const batches = await mapBounded(cleanFolders, 4, async (folder) => {
    let entries = familyByDir.get(folder);
    let top = folder;
    try {
      if (!entries) {
        const raw = await git(["-C", gitDirArg(folder), "worktree", "list", "--porcelain", "-z"]);
        entries = parseWorktreePorcelainZ(raw);
        const repoName = baseName(entries[0]?.dir || folder);
        for (const entry of entries) {
          entry.repoName = repoName;
          familyByDir.set(entry.dir, entries);
        }
        // Canvas entries may be subdirectories or aliases for the actual checkout.
        if (!familyByDir.has(folder)) {
          top = (await git(["-C", gitDirArg(folder), "rev-parse", "--show-toplevel"])).trim();
        }
      }
    } catch {
      top = (await git(["-C", gitDirArg(folder), "rev-parse", "--show-toplevel"]).catch(() => "")).trim();
      if (!top) return [];
      const branch = (await git(["-C", top, "rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "")).trim();
      const name = baseName(top);
      return [{
        dir: top, head: "", branch: branch === "HEAD" ? "" : branch, detached: branch === "HEAD",
        isMain: true, name, repoName: name, label: branch && branch !== "HEAD" ? `${name} (${branch})` : name,
      }];
    }
    const index = entries.findIndex((entry) => entry.dir === top);
    return index > 0 ? [entries[index], ...entries.slice(0, index), ...entries.slice(index + 1)] : entries;
  });

  const seenDirs = new Set();
  const worktrees = [];
  for (const entries of batches) {
    for (const entry of entries) {
      if (entry.branch) rememberLocalBranch(entry.branch);
      if (seenDirs.has(entry.dir)) continue;
      seenDirs.add(entry.dir);
      worktrees.push(entry);
    }
  }
  return worktrees;
}

/** Resolves the repository's default base branch (origin/HEAD, main, master, or HEAD~1). */
export async function resolveBaseRef(git, dir) {
  const at = ["-C", dir];
  try {
    const sym = (await git([...at, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"])).trim();
    if (sym) return sym;
  } catch {
    // Fall through to local branch probes.
  }
  for (const candidate of ["main", "master", "origin/main", "origin/master"]) {
    try {
      await git([...at, "rev-parse", "--verify", "-q", candidate]);
      return candidate;
    } catch {
      // Try next candidate.
    }
  }
  return "HEAD~1";
}

export async function listRefs(git, dir) {
  try {
    const raw = await git([
      "-C",
      dir,
      "for-each-ref",
      "--sort=-committerdate",
      "--format=%(refname:short)",
      "refs/heads",
      "refs/remotes",
    ]);
    return raw
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => s && !s.endsWith("/HEAD"))
      .slice(0, 60);
  } catch {
    return [];
  }
}

/** Git emits raw status records first, then numstat records in the same order. */
function parseGitChangedFiles(output) {
  const tokens = output.split("\0");
  const files = [];
  let i = 0;
  while (tokens[i]?.startsWith(":")) {
    const status = tokens[i++].split(" ").at(-1)[0];
    const from = status === "R" || status === "C" ? tokens[i++] : undefined;
    const path = tokens[i++];
    files.push({ path, from, status: STATUS_MAP[status] || "modified", untracked: false });
  }
  for (const file of files) {
    const count = tokens[i++];
    const [added, deleted] = count.split("\t", 2);
    file.binary = added === "-";
    file.additions = file.binary ? 0 : Number(added);
    file.deletions = file.binary ? 0 : Number(deleted);
    // Rename and copy counts are followed by separate old and new paths.
    if (file.from) i += 2;
  }
  return files;
}

/** Rejects git ref strings that could inject flags or malformed ranges. */
export function validateGitRef(ref) {
  const value = String(ref || "").trim();
  if (!value) return undefined;
  if (
    value.startsWith("-") ||
    value.includes("..") ||
    value.includes("@{") ||
    /[\s\0~^:?*[\\]/.test(value)
  ) {
    throw new Error(`Invalid git ref: ${value}`);
  }
  return value;
}

/** Resolves a validated git ref to its canonical commit SHA using `--end-of-options`. */
async function resolveCommitSha(git, dir, ref) {
  const sha = (
    await git(["-C", dir, "rev-parse", "--verify", "-q", "--end-of-options", `${ref}^{commit}`])
  ).trim();
  if (!/^[0-9a-f]{40,64}$/i.test(sha)) {
    throw new Error(`Could not resolve git ref: ${ref}`);
  }
  return sha;
}

/** Resolve comparison endpoints once for the file list and its patches. */
async function resolveDiffSpec(git, dir, { mode = "working", base, head } = {}) {
  const at = ["-C", dir];
  if (mode === "staged") {
    return { refArgs: ["--cached"], includeUntracked: false, label: "Staged changes" };
  }
  if (mode === "unstaged") {
    return { refArgs: [], includeUntracked: false, label: "Unstaged changes" };
  }
  if (mode === "branch" || (mode === "range" && base)) {
    const baseRef = base ? validateGitRef(base) : await resolveBaseRef(git, dir);
    const headRef = head ? validateGitRef(head) : "HEAD";
    const [baseSha, headSha] = await Promise.all([
      resolveCommitSha(git, dir, baseRef),
      resolveCommitSha(git, dir, headRef),
    ]);
    const separator = mode === "branch" ? "..." : "..";
    return {
      refArgs: [baseSha + separator + headSha],
      includeUntracked: false,
      label: baseRef + separator + headRef,
    };
  }
  const headSha = (await git([...at, "rev-parse", "--verify", "-q", "HEAD"], { acceptExitCodes: [0, 1] })).trim();
  // Before the first commit, compare all working content against Git's empty tree.
  const baseline = headSha || (await git([...at, "hash-object", "-t", "tree", "--stdin"])).trim();
  return {
    refArgs: [baseline],
    includeUntracked: true,
    label: "Working tree",
  };
}

/** Lists changed files for a worktree under the selected comparison mode. */
export async function listDiffFiles(git, dir, options = {}) {
  const at = ["-C", dir];
  const spec = await resolveDiffSpec(git, dir, options);
  const baseArgs = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "-M", "-z", ...spec.refArgs];
  const filterFiles = options.filterFiles || [];
  const pathspec =
    filterFiles.length > 0 ? ["--", ...filterFiles.map((f) => `:(top,literal)${f}`)] : [];

  const [raw, untrackedRaw] = await Promise.all([
    git([...at, ...baseArgs, "--raw", "--numstat", ...pathspec], {
      limit: MAX_LIST_BYTES * 2,
    }),
    spec.includeUntracked
      ? git([...at, "ls-files", "--others", "--exclude-standard", "-z", ...pathspec], {
          limit: MAX_LIST_BYTES,
        }).catch(() => "")
      : Promise.resolve(""),
  ]);
  const files = parseGitChangedFiles(raw);

  if (untrackedRaw) {
    const existing = new Set(files.map((f) => f.path));
    for (const path of untrackedRaw.split("\0").filter(Boolean)) {
      if (existing.has(path)) continue;
      files.push({
        path,
        status: "added",
        additions: 0,
        deletions: 0,
        binary: false,
        untracked: true,
      });
    }
  }

  return { files, label: spec.label, comparison: { dir, refArgs: spec.refArgs } };
}

/** Builds a synthetic unified patch for an untracked file from its UTF-8 content. */
export function buildUntrackedPatch(filePath, bytes, maxBytes = MAX_PATCH_BYTES) {
  // Detect binary via NUL byte in first 8 KiB.
  const sampleLen = Math.min(bytes.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (bytes[i] === 0) return null;
  }
  const text = UTF8_DECODER.decode(bytes);
  if (text.length > maxBytes) {
    return { truncated: true, text: text.slice(0, TRUNCATED_PREVIEW_BYTES) };
  }
  const rawLines = text.replace(/\r\n/g, "\n").split("\n");
  if (rawLines.length > 0 && rawLines.at(-1) === "") rawLines.pop();
  const count = rawLines.length;
  const body = rawLines.map((line) => `+${line}`).join("\n");
  const patch = [
    `diff --git a/${filePath} b/${filePath}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${filePath}`,
    `@@ -0,0 +1,${count} @@`,
    body,
  ].join("\n");
  return { truncated: false, patch, additions: count };
}

const PATCH_DIFF_FLAGS = Object.freeze([
  "diff",
  "--patch",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
]);

function splitRawGitDiffSections(stdout) {
  if (!stdout) return [];
  const starts = [];
  if (stdout.startsWith("diff --git ")) starts.push(0);
  let pos = 0;
  while ((pos = stdout.indexOf("\ndiff --git ", pos)) !== -1) {
    starts.push(pos + 1);
    pos += 12;
  }
  const sections = [];
  for (let i = 0; i < starts.length; i++) {
    sections.push(stdout.slice(starts[i], i + 1 < starts.length ? starts[i + 1] : stdout.length));
  }
  return sections;
}

function isBinaryDiffSection(section) {
  return /^(?:Binary files |GIT binary patch)/m.test(section);
}

/** Loads a single file's unified patch for the given worktree & comparison mode. */
export async function loadFilePatch(git, host, { dir, refArgs }, file, { full = false, signal } = {}) {
  if (file.binary) return { binary: true, truncated: false, patch: "" };
  const limitBytes = full ? MAX_FULL_PATCH_BYTES : MAX_PATCH_BYTES;

  if (file.untracked) {
    if (host?.readFile) {
      const { canonicalParent, finalPath } = await resolveSafeFilePath(host, dir, file.path);
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      await assertRegularFile(git, finalPath);
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const bytes = await host.readFile(finalPath, { cwd: canonicalParent });
      const built = buildUntrackedPatch(file.path, bytes, limitBytes);
      if (!built) return { binary: true, truncated: false, patch: "" };
      if (built.truncated) {
        return { binary: false, truncated: true, patch: built.text, limitBytes, full };
      }
      return { binary: false, truncated: false, patch: built.patch };
    }
    return { binary: false, truncated: false, patch: "" };
  }

  const paths = [file.from, file.path]
    .filter(Boolean)
    .map((p) => `:(top,literal)${p}`);

  const result = await git(["-C", dir, ...PATCH_DIFF_FLAGS, "-M", ...refArgs, "--", ...paths], {
    limit: limitBytes,
    allowTruncate: true,
    signal,
  });
  if (result.truncated) {
    return {
      binary: false,
      truncated: true,
      patch: result.stdout.slice(0, TRUNCATED_PREVIEW_BYTES),
      limitBytes,
      full,
    };
  }
  return { binary: false, truncated: false, patch: result.stdout };
}

/**
 * Loads unified patches for a batch of tracked modified files in one git diff spawn.
 * Preserves exact raw section bytes and reports any missing, ambiguous, or truncated paths
 * in fallbackPaths so the caller routes them once through loadFilePatch.
 */
export async function loadBatchFilePatches(git, { dir, refArgs }, files, { limitBytes = 2 * MAX_PATCH_BYTES, signal } = {}) {
  const pathspecs = files.map((file) => `:(top,literal)${file.path}`);
  const result = await git(
    ["-C", dir, "-c", "core.quotePath=false", ...PATCH_DIFF_FLAGS, "--no-renames", ...refArgs, "--", ...pathspecs],
    { limit: limitBytes, allowTruncate: true, signal },
  );

  const rawSections = splitRawGitDiffSections(result.stdout);
  // Drop the last potentially cut-off section when stdout hit the byte cap.
  if (result.truncated && rawSections.length > 0) rawSections.pop();

  const headerToPath = new Map();
  for (const file of files) {
    headerToPath.set(`diff --git a/${file.path} b/${file.path}`, file.path);
  }

  const patches = new Map();
  const ambiguous = new Set();
  for (const section of rawSections) {
    const nl = section.indexOf("\n");
    const firstLine = (nl === -1 ? section : section.slice(0, nl)).replace(/\r$/, "");
    const matchedPath = headerToPath.get(firstLine);
    if (!matchedPath) continue;
    if (patches.has(matchedPath) || ambiguous.has(matchedPath)) {
      patches.delete(matchedPath);
      ambiguous.add(matchedPath);
      continue;
    }
    if (isBinaryDiffSection(section)) {
      patches.set(matchedPath, { binary: true, truncated: false, patch: "" });
    } else if (section.length > MAX_PATCH_BYTES) {
      patches.set(matchedPath, {
        binary: false,
        truncated: true,
        patch: section.slice(0, TRUNCATED_PREVIEW_BYTES),
        limitBytes: MAX_PATCH_BYTES,
        full: false,
      });
    } else {
      patches.set(matchedPath, { binary: false, truncated: false, patch: section });
    }
  }

  const fallbackPaths = new Set();
  for (const file of files) {
    if (!patches.has(file.path)) fallbackPaths.add(file.path);
  }
  return { patches, fallbackPaths };
}

const canvasCaches = new WeakMap();

// Canvas.read issues a fresh relay request. Share it across the warmer and panel
// while live revisions can invalidate it, including an earlier "no Canvas" result.
export function watchWorkspaceFolders(session, changed) {
  if (!session?.subscribeLive || !session.canvas?.read) return;
  const cache = new Map();
  canvasCaches.set(session, cache);
  const stop = session.subscribeLive(({ events }) => {
    for (const event of events) {
      if (event.kind !== 40100) continue;
      const channelId = event.tags?.find(([tag]) => tag === "h")?.[1];
      if (channelId) {
        cache.delete(channelId);
        changed(channelId);
      }
    }
  }, { replay: true });
  return () => {
    stop();
    canvasCaches.delete(session);
  };
}

async function canvasFoldersFor(session, viewer, channelId) {
  if (!session?.canvas?.read || !channelId) return [];
  const cache = canvasCaches.get(session);
  const cached = cache?.get(channelId);
  if (cached && cached.viewer === viewer && Date.now() - cached.at < 60_000) return cached.promise;
  const promise = Promise.resolve().then(() => session.canvas.read(channelId)).then((doc) => {
    // Only trust Canvas folders authored by the signed-in owner when metadata is present.
    if (doc?.pubkey && viewer && doc.pubkey !== viewer) return [];
    return parseCanvasFolders(typeof doc === "string" ? doc : doc?.content);
  }).catch(() => {
    if (cache?.get(channelId)?.promise === promise) cache.delete(channelId);
    return [];
  });
  if (cache) {
    cache.delete(channelId);
    cache.set(channelId, { at: Date.now(), viewer, promise });
    if (cache.size > 20) cache.delete(cache.keys().next().value);
  }
  return promise;
}

/** Reads workspace folders from the active channel's Canvas plus user-configured extra roots. */
export async function getWorkspaceFolders(ctx, channelId, extraRoots = []) {
  const snap = ctx?.relay?.snapshot?.();
  const canvas = await canvasFoldersFor(snap?.session, snap?.viewer, channelId);
  const folders = [...canvas, ...extraRoots].map((path) => normalizePosixPath(String(path || "").trim()));
  return [...new Set(folders.filter(Boolean))];
}

/** Collects Canvas/extra folders, Buzz repositories folders, and trusted chat-mentioned folders. */
export async function collectChannelFolders({
  ctx,
  host,
  channelId,
  scope = "",
  approvedRoots = [],
  extraRoots = [],
  channelFolders,
}) {
  const [canvasFolders, repoFolders] = await Promise.all([
    getWorkspaceFolders(ctx, channelId, extraRoots),
    getRepositoryFolders(host, scope),
  ]);
  const ownerPubkey = ctx?.relay?.snapshot?.()?.viewer || "";
  const mentionedFolders = channelFolders
    ? await resolveTrustedChannelFolders({
        host,
        entries: channelFolders.entries(channelId),
        approvedRoots,
        extraRoots,
        repoFolders,
        ownerPubkey,
      })
    : [];
  const folders = [...new Set([...canvasFolders, ...mentionedFolders])];
  return { canvasFolders, repoFolders, mentionedFolders, folders };
}
