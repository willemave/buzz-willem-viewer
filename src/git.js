import { assertRegularFile, resolveSafeFilePath } from "./safe-fs.js";
import { baseName, isPathInsideRoot, normalizePosixPath, rememberLocalBranch } from "./targets.js";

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
    await child.end().catch(() => {});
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

/**
 * Finds a repository-relative path, such as a bare `CommentStrip.js` from chat,
 * in the given repositories. Returns the first repository (in order) holding a
 * tracked or untracked file whose path is, or ends with, `relPath`.
 */
export async function findFileInRepos(git, dirs, relPath, { maxRepos = MAX_SEARCH_REPOS } = {}) {
  const wanted = String(relPath || "").replace(/^\.\//, "");
  if (!git || !wanted || wanted.includes("\0") || /[*?[\]\\]/.test(wanted) || /(?:^|\/)\.\.(?:\/|$)/.test(wanted)) {
    return null;
  }
  const candidates = [...new Set(dirs.filter(Boolean))].slice(0, maxRepos);
  const results = await mapBounded(candidates, 6, (dir) =>
    git(["-C", gitDirArg(dir), "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", `:(glob)**/${wanted}`], {
      limit: 256 * 1024,
      timeoutMs: 4000,
    })
      .then((out) => out.split("\0").filter(Boolean))
      .catch(() => []),
  );
  for (let index = 0; index < candidates.length; index++) {
    // Prefer the shortest match: `CommentStrip.js` over `vendor/x/CommentStrip.js`.
    const [path] = results[index].sort((a, b) => a.length - b.length);
    if (path) return { dir: candidates[index], path };
  }
  return null;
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
  const batches = await mapBounded(cleanFolders, 4, async (folder) => {
    try {
      const top = (await git(["-C", gitDirArg(folder), "rev-parse", "--show-toplevel"])).trim();
      if (!top) return [];
      let entries = [];
      try {
        const raw = await git(["-C", top, "worktree", "list", "--porcelain", "-z"]);
        entries = parseWorktreePorcelainZ(raw);
      } catch {
        const branch = (await git(["-C", top, "rev-parse", "--abbrev-ref", "HEAD"]).catch(() => "")).trim();
        const name = baseName(top);
        entries = [
          {
            dir: top,
            head: "",
            branch: branch === "HEAD" ? "" : branch,
            detached: branch === "HEAD",
            isMain: true,
            name,
            label: branch && branch !== "HEAD" ? `${name} (${branch})` : name,
          },
        ];
      }
      const repoName = baseName(entries[0]?.dir || top);
      return entries.map((entry) => ({ ...entry, repoName }));
    } catch {
      return [];
    }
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

  const at = ["-C", dir];
  const flags = [
    "diff",
    "--patch",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "-M",
  ];

  const paths = [file.from, file.path]
    .filter(Boolean)
    .map((p) => `:(top,literal)${p}`);

  const result = await git([...at, ...flags, ...refArgs, "--", ...paths], {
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

/** Reads workspace folders from the active channel's Canvas plus user-configured extra roots. */
export async function getWorkspaceFolders(ctx, channelId, extraRoots = []) {
  const folders = [];
  const seen = new Set();
  const add = (p) => {
    const norm = normalizePosixPath(String(p || "").trim());
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    folders.push(norm);
  };

  if (channelId && ctx?.relay?.snapshot) {
    try {
      const snap = ctx.relay.snapshot();
      const canvasApi = snap?.session?.canvas;
      if (canvasApi?.read) {
        const doc = await canvasApi.read(channelId);
        // Only trust Canvas folders authored by the signed-in owner when author metadata is present.
        const ownerTrusted =
          !doc ||
          typeof doc === "string" ||
          !doc.pubkey ||
          !snap.viewer ||
          doc.pubkey === snap.viewer;
        const content = ownerTrusted ? (typeof doc === "string" ? doc : doc?.content) : "";
        for (const folder of parseCanvasFolders(content)) add(folder);
      }
    } catch {
      // Canvas unavailable or channel has no canvas; fall through to extraRoots.
    }
  }

  for (const extra of extraRoots || []) add(extra);
  return folders;
}
