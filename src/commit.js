import { filterGitCandidateDirs, gitDirArg, listRefArgsDiffFiles } from "./git.js";
import { parseGitHubRemote } from "./repo-index.js";
import { classifyPath } from "./targets.js";

const EMPTY_TREE_SHA1 = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const MAX_GITHUB_COMMIT_BYTES = 8 * 1024 * 1024;
const GITHUB_COMMIT_TIMEOUT_MS = 15_000;
export const GITHUB_COMMIT_FILES_PAGE_LIMIT = 300;
const HEX_SHA_RE = /^[0-9a-f]{40,64}$/i;
const BINARY_FILE_KINDS = new Set(["image", "pdf", "video", "audio", "archive", "docx", "xlsx"]);

const GITHUB_STATUS_MAP = Object.freeze({
  added: "added",
  removed: "deleted",
  deleted: "deleted",
  renamed: "renamed",
  copied: "copied",
  modified: "modified",
  changed: "modified",
});

/** Parses `git show -s --format='%H%x00%P%x00%an%x00%ae%x00%aI%x00%s%x00%b'` output. */
export function parseGitShowOutput(stdout) {
  const parts = String(stdout || "").split("\0");
  const sha = (parts[0] || "").trim().toLowerCase();
  if (!HEX_SHA_RE.test(sha)) {
    throw new Error("Could not parse local git commit metadata.");
  }
  const parentsRaw = (parts[1] || "").trim();
  const parents = parentsRaw ? parentsRaw.split(/\s+/).map((p) => p.toLowerCase()).filter(Boolean) : [];
  return {
    sha,
    shortSha: sha.slice(0, 7),
    parents,
    authorName: (parts[2] || "").trim(),
    authorEmail: (parts[3] || "").trim(),
    authoredAt: (parts[4] || "").trim(),
    subject: (parts[5] || "").trim(),
    body: parts.slice(6).join("\0").trim(),
  };
}

/** Formats an ISO timestamp concisely for the commit summary header. */
export function formatCommitDate(iso) {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.round((Date.now() - ts) / 1000);
  if (diffSec >= 0 && diffSec < 60) return "just now";
  if (diffSec >= 60 && diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec >= 3600 && diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  if (diffSec >= 86400 && diffSec < 86400 * 14) return `${Math.floor(diffSec / 86400)}d ago`;
  try {
    return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" }).format(new Date(ts));
  } catch {
    return iso.slice(0, 10);
  }
}

async function finishLocalCommit(git, dir, meta, { repoHint = "", urlHint = "", signal } = {}) {
  const at = ["-C", gitDirArg(dir)];
  let refArgs;
  if (meta.parents.length > 0) {
    refArgs = [`${meta.parents[0]}..${meta.sha}`];
  } else {
    const emptyTree = (
      await git([...at, "hash-object", "-t", "tree", "--stdin"], { timeoutMs: 2000, signal }).catch(
        () => EMPTY_TREE_SHA1,
      )
    ).trim();
    refArgs = [emptyTree || EMPTY_TREE_SHA1, meta.sha];
  }

  const [files, remoteUrl] = await Promise.all([
    listRefArgsDiffFiles(git, dir, refArgs, { signal }),
    repoHint
      ? Promise.resolve("")
      : git([...at, "remote", "get-url", "origin"], { limit: 4096, timeoutMs: 2000, signal }).catch(() => ""),
  ]);

  const repo = repoHint || parseGitHubRemote(remoteUrl) || "";
  const url = urlHint || (repo ? `https://github.com/${repo}/commit/${meta.sha}` : "");

  return {
    source: "local",
    ...meta,
    authorLogin: "",
    repo,
    url,
    dir,
    files,
    filesMayBeTruncated: false,
    comparison: { dir, refArgs },
    patchesByPath: null,
  };
}

/** Loads a commit's metadata and file list from a local Git checkout. */
export async function loadLocalCommit(git, dir, sha, { repoHint = "", urlHint = "", signal } = {}) {
  if (!git || !dir || !sha) throw new Error("Local git commit lookup requires git, dir, and sha.");
  const showOut = await git(["-C", gitDirArg(dir), "show", sha], { limit: 256 * 1024, timeoutMs: 5000, signal });
  const meta = parseGitShowOutput(showOut);
  return finishLocalCommit(git, dir, meta, { repoHint, urlHint, signal });
}

/** Probes candidate local Git checkouts in bounded parallel and loads the first match. */
async function probeLocalCommit(git, dirs, sha, { repoHint = "", urlHint = "", signal, concurrency = 8 } = {}) {
  const candidates = filterGitCandidateDirs(git, dirs);
  if (!git || candidates.length === 0) return null;
  if (candidates.length === 1) {
    try {
      return await loadLocalCommit(git, candidates[0], sha, { repoHint, urlHint, signal });
    } catch (err) {
      if (signal?.aborted || err?.message === "Cancelled") throw err;
      return null;
    }
  }

  const probeController = new AbortController();
  const onOuterAbort = () => probeController.abort();
  if (signal?.aborted) throw new Error("Cancelled");
  signal?.addEventListener?.("abort", onOuterAbort, { once: true });

  let hit = null;
  let next = 0;
  const workerCount = Math.min(concurrency, candidates.length);
  try {
    await Promise.all(
      Array.from({ length: workerCount }, async () => {
        while (!hit && !probeController.signal.aborted && next < candidates.length) {
          const dir = candidates[next++];
          try {
            const showOut = await git(["-C", gitDirArg(dir), "show", sha], {
              limit: 256 * 1024,
              timeoutMs: 3000,
              signal: probeController.signal,
            });
            const meta = parseGitShowOutput(showOut);
            if (!hit) {
              hit = { dir, meta };
              probeController.abort();
            }
            return;
          } catch {
            // Commit not in this checkout (or probe aborted after another checkout matched).
          }
        }
      }),
    );
  } finally {
    signal?.removeEventListener?.("abort", onOuterAbort);
  }
  if (signal?.aborted) throw new Error("Cancelled");
  if (!hit) return null;
  return finishLocalCommit(git, hit.dir, hit.meta, { repoHint, urlHint, signal });
}

/** Converts a single GitHub REST commit `files[]` item into a DiffWorkspace file entry and patchState. */
export function buildGitHubFileEntry(ghFile) {
  const path = String(ghFile?.filename || "");
  const oldPath = ghFile?.previous_filename ? String(ghFile.previous_filename) : path;
  const status = GITHUB_STATUS_MAP[ghFile?.status] || "modified";
  const additions = Number(ghFile?.additions) || 0;
  const deletions = Number(ghFile?.deletions) || 0;
  const changes = Number(ghFile?.changes) || 0;
  const rawPatch = typeof ghFile?.patch === "string" ? ghFile.patch : "";

  let binary = false;
  let patchState;
  if (rawPatch) {
    const header = [`diff --git a/${oldPath} b/${path}`];
    if (status === "added") {
      header.push("new file mode 100644", "--- /dev/null", `+++ b/${path}`);
    } else if (status === "deleted") {
      header.push("deleted file mode 100644", `--- a/${oldPath}`, "+++ /dev/null");
    } else if (status === "renamed") {
      header.push(`rename from ${oldPath}`, `rename to ${path}`, `--- a/${oldPath}`, `+++ b/${path}`);
    } else {
      header.push(`--- a/${oldPath}`, `+++ b/${path}`);
    }
    const patch = `${header.join("\n")}\n${rawPatch}${rawPatch.endsWith("\n") ? "" : "\n"}`;
    patchState = { kind: "ready", patch, error: "" };
  } else if (status === "renamed" && changes === 0) {
    patchState = {
      kind: "ready",
      patch: `diff --git a/${oldPath} b/${path}\nrename from ${oldPath}\nrename to ${path}\n`,
      error: "",
    };
  } else if (changes > 0 || additions > 0 || deletions > 0) {
    patchState = {
      kind: "truncated",
      patch: "",
      limitBytes: 0,
      full: true,
      message: "GitHub omitted this large file patch — open on GitHub to view in full.",
      error: "",
    };
  } else if ((status === "added" || status === "deleted") && !BINARY_FILE_KINDS.has(classifyPath(path))) {
    const header =
      status === "added"
        ? `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n`
        : `diff --git a/${oldPath} b/${oldPath}\ndeleted file mode 100644\n--- a/${oldPath}\n+++ /dev/null\n`;
    patchState = { kind: "ready", patch: header, error: "" };
  } else {
    binary = true;
    patchState = { kind: "binary", patch: "", error: "" };
  }

  return {
    file: {
      path,
      from: ghFile?.previous_filename ? oldPath : undefined,
      status,
      additions,
      deletions,
      binary,
      untracked: false,
    },
    patchState,
  };
}

/** Parses the JSON body of `GET /repos/:owner/:repo/commits/:sha` into a unified CommitData object. */
export function parseGitHubCommitResponse(data, { repoHint = "", urlHint = "" } = {}) {
  const sha = String(data?.sha || "").trim().toLowerCase();
  if (!HEX_SHA_RE.test(sha)) {
    throw new Error("GitHub returned an invalid commit payload.");
  }
  const fullMessage = String(data?.commit?.message || "").replace(/\r\n/g, "\n");
  const nl = fullMessage.indexOf("\n");
  const subject = (nl === -1 ? fullMessage : fullMessage.slice(0, nl)).trim();
  const body = (nl === -1 ? "" : fullMessage.slice(nl + 1)).trim();
  const parents = Array.isArray(data?.parents)
    ? data.parents.map((p) => String(p?.sha || "").trim().toLowerCase()).filter(Boolean)
    : [];

  const files = [];
  const patchesByPath = new Map();
  if (Array.isArray(data?.files)) {
    for (const ghFile of data.files) {
      if (!ghFile?.filename) continue;
      const { file, patchState } = buildGitHubFileEntry(ghFile);
      files.push(file);
      patchesByPath.set(file.path, patchState);
    }
  }

  const repo = repoHint || "";
  const htmlUrl = typeof data?.html_url === "string" && data.html_url.startsWith("https://github.com/") ? data.html_url : "";
  const url = urlHint || htmlUrl || (repo ? `https://github.com/${repo}/commit/${sha}` : "");

  return {
    source: "github",
    sha,
    shortSha: sha.slice(0, 7),
    parents,
    authorName: String(data?.commit?.author?.name || data?.author?.login || "").trim(),
    authorEmail: String(data?.commit?.author?.email || "").trim(),
    authorLogin: String(data?.author?.login || "").trim(),
    authoredAt: String(data?.commit?.author?.date || "").trim(),
    subject,
    body,
    repo,
    url,
    dir: "",
    files,
    filesMayBeTruncated: Array.isArray(data?.files) && data.files.length >= GITHUB_COMMIT_FILES_PAGE_LIMIT,
    comparison: null,
    patchesByPath,
  };
}

/** Fetches commit metadata and file diffs via the manifest's `github-reference` grant (`gh api`). */
export async function loadGitHubCommit(host, repo, sha, { signal, urlHint = "" } = {}) {
  if (!host?.spawn) throw new Error("GitHub CLI lookup is unavailable in this environment.");
  if (signal?.aborted) throw new Error("Cancelled");

  let stdout = "";
  let stderr = "";
  let overflowed = false;
  let timedOut = false;
  let aborted = false;
  let child = null;

  const onAbort = () => {
    aborted = true;
    void child?.kill?.().catch(() => {});
  };
  signal?.addEventListener?.("abort", onAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    void child?.kill?.().catch(() => {});
  }, GITHUB_COMMIT_TIMEOUT_MS);

  try {
    child = await host.spawn("github-reference", {
      args: ["commit", repo, sha],
      cwd: "~",
      onStdout: (chunk) => {
        if (overflowed) return;
        if (stdout.length + chunk.length > MAX_GITHUB_COMMIT_BYTES) {
          overflowed = true;
          void child?.kill?.().catch(() => {});
          return;
        }
        stdout += chunk;
      },
      onStderr: (chunk) => {
        if (stderr.length < 4096) stderr += chunk;
      },
    });
    if (aborted || signal?.aborted) {
      void child.kill?.().catch(() => {});
      throw new Error("Cancelled");
    }
    const code = await child.exited;
    if (aborted || signal?.aborted) throw new Error("Cancelled");
    if (timedOut) throw new Error(`Timed out loading ${repo}@${sha.slice(0, 7)} from GitHub.`);
    if (overflowed) throw new Error("Commit response exceeded 8 MB limit — open on GitHub to view.");
    if (code !== 0) {
      const detail = stderr.trim().split("\n")[0] || `gh exited with code ${code}`;
      throw new Error(`Could not fetch ${repo}@${sha.slice(0, 7)} from GitHub: ${detail}`);
    }
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.("abort", onAbort);
  }

  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error("Could not parse GitHub commit response.");
  }
  return parseGitHubCommitResponse(parsed, { repoHint: repo, urlHint });
}

/**
 * Loads a commit diff, checking prioritized local checkouts first, then remaining local repositories
 * (in bounded parallel) and GitHub REST API when a repository is known or inferred.
 */
export async function loadCommit({
  sha,
  repo = "",
  fallbackRepo = "",
  candidateDirs = [],
  fallbackDirs = [],
  git,
  host,
  signal,
  urlHint = "",
}) {
  const uniquePrimary = [...new Set(candidateDirs.filter(Boolean))];
  const seen = new Set(uniquePrimary);
  const uniqueFallback = [...new Set(fallbackDirs.filter((d) => d && !seen.has(d)))];

  if (git && uniquePrimary.length > 0) {
    for (const dir of uniquePrimary) {
      if (signal?.aborted) throw new Error("Cancelled");
      try {
        return await loadLocalCommit(git, dir, sha, { repoHint: repo, urlHint, signal });
      } catch (err) {
        if (signal?.aborted || err?.message === "Cancelled") throw err;
        // Commit not present in this checkout; try the next one.
      }
    }
  }

  if (!repo && git && uniqueFallback.length > 0) {
    const found = await probeLocalCommit(git, uniqueFallback, sha, { signal });
    if (found) return found;
  }

  let githubRepo = repo || fallbackRepo;
  if (!githubRepo && git && host?.spawn && uniquePrimary.length > 0) {
    for (const dir of uniquePrimary.slice(0, 3)) {
      if (signal?.aborted) throw new Error("Cancelled");
      const remoteUrl = await git(["-C", gitDirArg(dir), "remote", "get-url", "origin"], {
        limit: 4096,
        timeoutMs: 2000,
        signal,
      }).catch(() => "");
      githubRepo = parseGitHubRemote(remoteUrl);
      if (githubRepo) break;
    }
  }

  if (githubRepo && host?.spawn) {
    try {
      return await loadGitHubCommit(host, githubRepo, sha, { signal, urlHint: repo ? urlHint : "" });
    } catch (err) {
      if (signal?.aborted || err?.message === "Cancelled") throw err;
      // Explicit or guessed repo lookup may miss a commit that exists in another local checkout.
      if (repo && git && uniqueFallback.length > 0) {
        const found = await probeLocalCommit(git, uniqueFallback, sha, { signal });
        if (found) return found;
      }
      throw err;
    }
  }

  if (repo && git && uniqueFallback.length > 0) {
    const found = await probeLocalCommit(git, uniqueFallback, sha, { signal });
    if (found) return found;
  }

  throw new Error(
    githubRepo
      ? `Commit ${sha.slice(0, 7)} was not found in local checkouts and GitHub lookup is unavailable.`
      : `Commit ${sha.slice(0, 7)} was not found in your local repositories. Use owner/repo@${sha.slice(0, 7)} or a GitHub commit URL to load a remote commit.`,
  );
}
