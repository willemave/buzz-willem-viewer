import { createHostLookupCache } from "./host-cache.js";
import {
  buildFileTarget,
  classifyPath,
  isBrowsableWebUrl,
  isKnownBasename,
  parseViewerTarget,
  stripLineAnchor,
  stripUrlCredentials,
} from "./targets.js";

const BUZZ_MEDIA_PATH_RE = /\/media\/[0-9a-f]{64}\.[a-z0-9]+$/i;
const OS_ABS_PATH_PREFIX_RE = /^\/(?:Users|home|tmp|var|opt|etc|Volumes|private)\//;

// Local Git branch names discovered from worktrees or repo indexes, so they are never mislinked as GitHub repos.
const knownLocalBranches = new Set();

export function rememberLocalBranch(branch) {
  const clean = typeof branch === "string" ? branch.trim().toLowerCase() : "";
  if (!clean || !clean.includes("/")) return;
  knownLocalBranches.add(clean);
  if (knownLocalBranches.size > 500) {
    const oldest = knownLocalBranches.values().next().value;
    if (oldest !== undefined) knownLocalBranches.delete(oldest);
  }
}

export function clearLocalBranches() {
  knownLocalBranches.clear();
}

function cleanInlineCandidate(value) {
  while (/[.,;:!?'"`]$/.test(value)) value = value.slice(0, -1);
  while (value.endsWith(")")) {
    const opens = (value.match(/\(/g) || []).length;
    const closes = (value.match(/\)/g) || []).length;
    if (closes > opens) value = value.slice(0, -1);
    else break;
  }
  return value;
}

function isMediaEmbedUrl(rawUrl) {
  try {
    return BUZZ_MEDIA_PATH_RE.test(new URL(rawUrl).pathname);
  } catch {
    return false;
  }
}

// `owner/repo` (or `owner/repo#123` / `owner/repo/pull/12` / `owner/repo/issues/12`) in backticks links to GitHub,
// except where the text is a folder, branch, numeric ratio, slash-pair, MIME type, or surrounded by branch prose.
const GITHUB_REPO_RE =
  /^([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})(?:\/(pull|issues)\/(\d+)|#(\d+))?$/;

const NOT_GITHUB_OWNERS = new Set([
  "src", "lib", "libs", "test", "tests", "spec", "docs", "doc", "app", "apps", "packages", "pkg", "cmd",
  "bin", "dist", "build", "out", "scripts", "public", "static", "assets", "config", "configs", "components",
  "ui", "api", "internal", "examples", "example", "vendor", "tmp", "temp", "data", "fixtures", "node_modules",
  "origin", "upstream", "refs", "heads", "feat", "feature", "features", "fix", "bugfix", "hotfix", "release",
  "chore", "refactor", "perf", "ci", "revert", "wip", "exp", "experiment", "draft", "ops", "user",
  "main", "master", "dev", "application", "text", "image", "audio", "video", "font",
  "multipart", "model", "message", "and", "or",
  "codex", "claude", "goose", "agent", "bot", "vader", "art", "daneel", "luke", "honey", "fizz", "pollen",
]);

const NOT_GITHUB_PAIRS = new Set([
  "yes/no", "true/false", "read/write", "light/dark", "input/output", "before/after",
  "start/end", "old/new", "on/off", "get/set", "in/out", "up/down", "min/max",
  "left/right", "top/bottom", "foo/bar", "baz/qux", "client/server", "dev/prod",
  "local/remote", "sync/async", "http/https", "json/yaml", "html/css", "mac/linux",
  "ios/android", "either/or", "pass/fail", "hit/miss", "push/pull", "add/remove",
  "open/close", "show/hide", "expand/collapse", "allow/deny", "pub/sub", "key/value",
  "row/col", "rows/cols", "width/height", "prev/next", "first/last", "high/low",
  "stdout/stderr", "stdin/stdout", "utf/ascii", "n/a", "w/o",
]);

// Bare code expressions and domain/library names that share file extensions (e.g. `.log`, `.env`, `.json`, `.js`, `.rs`, `.sh`).
const NOT_BARE_FILES = new Set([
  "console.log", "math.log", "req.log", "logger.log", "process.env", "import.meta",
  "res.json", "req.json", "response.json", "fetch.json", "json.parse",
  "git.diff", "foo.patch", "bar.patch",
  "docs.rs", "crates.rs", "bun.sh", "deno.sh", "brew.sh", "curl.sh",
  "next.js", "node.js", "vue.js", "nuxt.js", "react.js", "pdf.js", "three.js", "d3.js", "chart.js", "esbuild.js",
  "a.c", "b.c", "x.r", "arr.h",
]);

const EXPLICIT_BRANCH_BEFORE_RE =
  /(?:\b(?:branch|branches|worktree|worktrees|checkout|rebased?(?:\s+onto)?|merged?(?:\s+(?:into|from))?|pushed(?:\s+to)?|pulled(?:\s+from)?|switched(?:\s+to)?)\s*[:(["']?\s*|\b[0-9a-f]{7,40}\s*[(,:–—-]\s*)$/i;
const SOFT_BRANCH_BEFORE_RE = /(?:\b(?:on|onto|from)\s*[(["']?\s*)$/i;
const BRANCH_AFTER_RE = /^\s*[)"']?\s*(?:branch|branches|worktree|worktrees|commits?)\b/i;
const REPO_CONTEXT_RE =
  /\b(?:repos?|repositor(?:y|ies)|github|cloned?|installed?|forked?|packages?|issues?|prs?|pull\s+requests?)\b/i;

function looksLikeBranchContext(beforeText, afterText) {
  const before = typeof beforeText === "string" ? beforeText.slice(-64) : "";
  const after = typeof afterText === "string" ? afterText.slice(0, 32) : "";
  if (EXPLICIT_BRANCH_BEFORE_RE.test(before) || BRANCH_AFTER_RE.test(after)) return true;
  if (!SOFT_BRANCH_BEFORE_RE.test(before)) return false;
  const currentSentence = before.split(/[.!?\n]/).pop() || "";
  return !REPO_CONTEXT_RE.test(currentSentence);
}

/** Extracts a trailing `(line 42)` or `(lines 42-55)` reference immediately following a path token. */
export function parseTrailingLineRef(afterText) {
  if (typeof afterText !== "string" || !afterText) return null;
  const m = /^\s*\(\s*lines?\s+(\d+)(?:\s*[-–—]\s*(\d+))?\s*\)/i.exec(afterText);
  if (!m) return null;
  const line = Number(m[1]);
  const endLine = m[2] ? Number(m[2]) : undefined;
  return line > 0 ? { line, endLine: endLine && endLine >= line ? endLine : undefined } : null;
}

/** The GitHub URL for a backticked `owner/repo` (or `owner/repo#123`, `owner/repo/pull/12`), or null. */
export function githubRepoUrl(candidate, { beforeText = "", afterText = "", repoIndex = null } = {}) {
  const match = GITHUB_REPO_RE.exec(candidate);
  if (!match) return null;
  const [, owner, rawRepo, subKind, subNum, issueNum] = match;
  const ownerLower = owner.toLowerCase();
  if (NOT_GITHUB_OWNERS.has(ownerLower)) return null;
  const repo = rawRepo.replace(/\.git$/i, "");
  if (!repo || repo === "." || repo === "..") return null;
  // Reject numeric ratios/dates (`2026/04`, `10/20`) and common slash-pairs (`yes/no`, `read/write`).
  if (/^\d+$/.test(owner) && /^\d+$/.test(repo)) return null;
  const pairLower = `${ownerLower}/${repo.toLowerCase()}`;
  if (NOT_GITHUB_PAIRS.has(pairLower)) return null;
  // A repo segment with a known file extension reads as a path (`docs/README.md`).
  if (classifyPath(rawRepo) !== "unknown") return null;
  // Explicit `owner/repo/pull/12`, `owner/repo/issues/12`, or `owner/repo#123`.
  if (subKind && subNum) return `https://github.com/${owner}/${repo}/${subKind.toLowerCase()}/${subNum}`;
  if (issueNum) return `https://github.com/${owner}/${repo}/issues/${issueNum}`;
  if (knownLocalBranches.has(pairLower) || repoIndex?.isLocalBranch?.(pairLower)) return null;
  if (looksLikeBranchContext(beforeText, afterText)) return null;
  return `https://github.com/${owner}/${repo}`;
}

const PR_REF_RE = /^PR\s*#(\d+)$/i;

const numberedReferences = createHostLookupCache(3_600_000, 256);

// GitHub shares numbers between issues and PRs. The bundled panel uses the URL
// to select its view, so ask for the canonical kind only when a shorthand is opened.
export async function resolveGitHubNumber(issueUrl, githubPulls, host) {
  const pullUrl = issueUrl.replace(/\/issues\/(\d+)$/, "/pull/$1");
  if (githubPulls?.prState(pullUrl)) return pullUrl;
  if (!githubPulls || !host?.spawn) return issueUrl;
  const canonical = await numberedReferences(host, issueUrl, () => new Promise((resolve) => {
    let child;
    let expired = false;
    let output = "";
    const deadline = setTimeout(() => {
      expired = true;
      resolve("");
      void child?.kill().catch(() => {});
    }, 3000);
    const lookup = async () => {
      child = await host.spawn("github-reference", {
        args: [issueUrl], cwd: "~", env: { GH_PROMPT_DISABLED: "1" },
        onStdout: (text) => { output += text; },
      });
      if (expired) { void child.kill().catch(() => {}); return ""; }
      if (await child.exited !== 0) return "";
      const url = output.trim().toLowerCase();
      return [pullUrl, issueUrl].find((candidate) => candidate.toLowerCase() === url) || "";
    };
    lookup().then(resolve, () => resolve("")).finally(() => clearTimeout(deadline));
  }));
  return canonical || issueUrl;
}

/**
 * Resolves the text inside an inline `code` span into a clickable viewer target
 * (raw web/GitHub URL so specialized Buzz panels win, viewer:// link, or local/relative file path).
 */
export function resolveBacktickTarget(
  rawText,
  { allowLocal = true, beforeText = "", afterText = "", repoIndex = null } = {},
) {
  if (typeof rawText !== "string") return null;
  if (rawText.includes("\n") || rawText.includes("\r")) return null;
  const literal = rawText.trim().replace(/^<|>$/g, "");
  if (literal.length < 3 || literal.length > 1024) return null;
  if (isBrowsableWebUrl(literal)) {
    if (isMediaEmbedUrl(literal)) return null;
    const cleanUrl = stripUrlCredentials(literal);
    // Pass raw URL so buzz.github / Docs / Builderlab win at order 0 and Wry Browser catches at order 100.
    return { kind: "browser", target: cleanUrl, title: cleanUrl };
  }
  const candidate = cleanInlineCandidate(literal);

  // Contextual `PR #123` resolves against the channel's GitHub remote.
  const prMatch = PR_REF_RE.exec(candidate);
  if (prMatch && repoIndex?.primaryGitHubRepo) {
    const prUrl = `https://github.com/${repoIndex.primaryGitHubRepo}/pull/${prMatch[1]}`;
    return { kind: "browser", target: prUrl, title: prUrl };
  }

  // Resolve backticked `owner/repo` to raw GitHub URL so buzz.github handles it natively.
  const github = githubRepoUrl(candidate, { beforeText, afterText, repoIndex });
  if (github) {
    return { kind: "browser", target: github, title: github, numberedReference: candidate.includes("#") };
  }

  const parsed = parseViewerTarget(candidate, { allowWeb: false, allowLocal });
  if (!parsed) return null;

  if (parsed.kind === "file" || parsed.kind === "diff-file") {
    const isAbsolute = candidate.startsWith("/");
    if (isAbsolute) {
      if (candidate.startsWith("//") || /^\/[\^*[(\s]/.test(candidate)) return null;
      if (parsed.fileKind === "unknown" && !OS_ABS_PATH_PREFIX_RE.test(candidate)) return null;
    } else if (
      parsed.fileKind === "unknown" &&
      !/^(?:~\/|\.\/|\.\.\/|file:\/\/|viewer:\/\/)/i.test(candidate)
    ) {
      return null;
    }

    // Bare filename without slash (`console.log`, `docs.rs`, `FilePanel.js`):
    // reject known code/domain false positives and, when a workspace index is loaded,
    // require either a repo match, an explicit line anchor, or a known config basename.
    const isBareName = !isAbsolute && !candidate.includes("/") && !/^(?:file:|viewer:)/i.test(candidate);
    if (isBareName) {
      const barePath = parsed.path.toLowerCase();
      if (NOT_BARE_FILES.has(barePath)) return null;
      if (repoIndex && !parsed.line && !isKnownBasename(barePath) && repoIndex.complete !== false && !repoIndex.hasFile(parsed.path)) {
        return null;
      }
    }

    // Append trailing `(line 42)` / `(lines 42-55)` from surrounding prose when the token has no line anchor.
    let target = candidate;
    let line = parsed.line;
    let endLine = parsed.endLine;
    if (!line && afterText) {
      const trailing = parseTrailingLineRef(afterText);
      if (trailing) {
        line = trailing.line;
        endLine = trailing.endLine;
        target = candidate.startsWith("viewer://")
          ? buildFileTarget({ path: parsed.path, ref: parsed.ref, line, endLine })
          : `${parsed.path}#L${line}${endLine ? `-L${endLine}` : ""}`;
      }
    }
    return {
      kind: parsed.kind,
      target,
      title: target,
      parsed: { ...parsed, line, endLine },
    };
  }

  return {
    kind: parsed.kind,
    target: candidate,
    title: candidate,
    parsed,
  };
}

/** Finds bare local file path references (and contextual `PR #123` / indexed basenames) in plain prose. */
const INLINE_PATH_RE =
  /(?:^|[\s([{"'`])((?:(?:~\/|\/(?:Users|home|tmp|var|opt|etc|Volumes|private)\/|\.\/|\.\.\/)[A-Za-z0-9._@/+[\]()$-]+|[A-Za-z0-9._-]+\/[A-Za-z0-9._@/+[\]()$-]+)(?:\.[A-Za-z0-9]{1,12})?(?::L?\d+(?:(?::\d+)?[-–—]L?\d+(?::\d+)?|:\d+)?)?(?:#L\d+(?:C\d+)?(?:[-–—]L?\d+(?:C\d+)?)?)?)/g;

const INLINE_BARE_FILE_RE =
  /(?:^|[\s([{"])([A-Za-z0-9._-]+\.[A-Za-z0-9]{1,12}(?::L?\d+(?:[-–—]L?\d+)?)?(?:#L\d+(?:[-–—]L?\d+)?)?)/g;

const INLINE_PR_RE = /\bPR\s*#(\d+)\b/gi;

function overlapsExisting(ranges, start, end) {
  return ranges.some((r) => start < r.end && end > r.start);
}

export function findInlinePathRanges(text, { repoIndex = null } = {}) {
  if (!text || text.length > 16_000) return [];
  const ranges = [];

  if (text.includes("/")) {
    INLINE_PATH_RE.lastIndex = 0;
    let match;
    while ((match = INLINE_PATH_RE.exec(text)) !== null) {
      const token = match[1];
      if (!token) continue;
      const offset = match.index + match[0].length - token.length;
      const prefix = text.slice(Math.max(0, offset - 8), offset);
      if (/(?:https?:|buzz:|nostr:|mailto:|@|\/\/)$/i.test(prefix)) continue;
      const firstSeg = token.split("/")[0]?.toLowerCase() || "";
      if (firstSeg === "localhost" || /\.(?:com|org|net|io|dev|app|ai|xyz|local|co|gov|edu)$/.test(firstSeg)) {
        continue;
      }
      const clean = stripLineAnchor(token).path;
      if (classifyPath(clean) === "unknown") continue;
      ranges.push({ start: offset, end: offset + token.length });
      if (ranges.length >= 24) break;
    }
  }

  // When a workspace repo index is loaded, also link bare filenames that exist in the repo.
  if (repoIndex && ranges.length < 24 && text.includes(".")) {
    INLINE_BARE_FILE_RE.lastIndex = 0;
    let match;
    while ((match = INLINE_BARE_FILE_RE.exec(text)) !== null) {
      const token = match[1];
      if (!token) continue;
      const offset = match.index + match[0].length - token.length;
      if (overlapsExisting(ranges, offset, offset + token.length)) continue;
      const prefix = text.slice(Math.max(0, offset - 8), offset);
      if (/(?:https?:|buzz:|nostr:|mailto:|@|\/)$/i.test(prefix)) continue;
      const clean = stripLineAnchor(token).path;
      if (NOT_BARE_FILES.has(clean.toLowerCase())) continue;
      if (classifyPath(clean) === "unknown" || !repoIndex.hasFile(clean)) continue;
      ranges.push({ start: offset, end: offset + token.length });
      if (ranges.length >= 24) break;
    }
  }

  // While the index is loading, the renderer keeps PR references as text until it has the remote.
  if ((!repoIndex || repoIndex.primaryGitHubRepo) && ranges.length < 24 && text.includes("#")) {
    INLINE_PR_RE.lastIndex = 0;
    let match;
    while ((match = INLINE_PR_RE.exec(text)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      if (overlapsExisting(ranges, start, end)) continue;
      ranges.push({ start, end });
      if (ranges.length >= 24) break;
    }
  }

  if (ranges.length > 1) ranges.sort((a, b) => a.start - b.start);
  return ranges;
}
