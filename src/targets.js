export const DIFF_PREFIX = "viewer://diff";
export const CHAT_DIFF_PREFIX = "viewer://chat-diff/";
export const FILE_PREFIX = "viewer://file";
export const BROWSER_PREFIX = "viewer://browser";

const RESERVED_HOSTS = /(?:^|\.)(?:buzz\.changesets\.invalid|invalid)$/i;

const EXT_MAP = Object.freeze({
  diff: "diff",
  patch: "diff",
  md: "markdown",
  mdx: "markdown",
  markdown: "markdown",
  pdf: "pdf",
  html: "html",
  htm: "html",
  json: "json",
  jsonl: "json",
  ndjson: "json",
  csv: "csv",
  tsv: "csv",
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  svg: "image",
  ico: "image",
  avif: "image",
  bmp: "image",
  mp4: "video",
  webm: "video",
  mov: "video",
  m4v: "video",
  mp3: "audio",
  wav: "audio",
  m4a: "audio",
  ogg: "audio",
  flac: "audio",
  aac: "audio",
  ts: "code",
  tsx: "code",
  js: "code",
  jsx: "code",
  mjs: "code",
  cjs: "code",
  mts: "code",
  cts: "code",
  rs: "code",
  py: "code",
  go: "code",
  java: "code",
  kt: "code",
  kts: "code",
  swift: "code",
  c: "code",
  cc: "code",
  cpp: "code",
  h: "code",
  hpp: "code",
  cs: "code",
  rb: "code",
  php: "code",
  sh: "code",
  zsh: "code",
  bash: "code",
  fish: "code",
  css: "code",
  scss: "code",
  less: "code",
  sql: "code",
  toml: "code",
  yaml: "code",
  yml: "code",
  xml: "code",
  ini: "code",
  conf: "code",
  cfg: "code",
  env: "code",
  dockerfile: "code",
  makefile: "code",
  txt: "code",
  log: "code",
  graphql: "code",
  gql: "code",
  prisma: "code",
  proto: "code",
  tf: "code",
  hcl: "code",
  zig: "code",
  lua: "code",
  r: "code",
  ex: "code",
  exs: "code",
  svelte: "code",
  vue: "code",
  astro: "code",
});

const KNOWN_BASENAMES = new Set([
  "dockerfile",
  "makefile",
  "gemfile",
  "rakefile",
  "procfile",
  "justfile",
  "brewfile",
  "cargo.lock",
  "package.json",
  ".gitignore",
  ".env",
  ".env.local",
  ".env.example",
  ".editorconfig",
  ".npmrc",
  ".prettierrc",
  "license",
  "readme",
]);

const MIME_MAP = Object.freeze({
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  avif: "image/avif",
  bmp: "image/bmp",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  m4v: "video/x-m4v",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  flac: "audio/flac",
  aac: "audio/aac",
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  json: "application/json",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
});

export function fileExtension(filePath) {
  const clean = stripLineAnchor(filePath).path;
  const base = baseName(clean).toLowerCase();
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot + 1);
}

export function mimeForPath(filePath) {
  return MIME_MAP[fileExtension(filePath)] || "application/octet-stream";
}

export function classifyPath(filePath) {
  const clean = stripLineAnchor(filePath).path;
  const base = baseName(clean).toLowerCase();
  const ext = fileExtension(clean);
  if (ext && EXT_MAP[ext]) return EXT_MAP[ext];
  if (KNOWN_BASENAMES.has(base)) return "code";
  return "unknown";
}

export function baseName(filePath) {
  const normalized = String(filePath || "").replace(/[\\/]+$/, "");
  const parts = normalized.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) || normalized || "";
}

export function dirName(filePath) {
  const normalized = String(filePath || "").replace(/[\\/]+$/, "");
  const idx = normalized.lastIndexOf("/");
  if (idx <= 0) return idx === 0 ? "/" : "";
  return normalized.slice(0, idx);
}

/** Extracts `#L10`, `#L10-L20`, `:10`, `:10-20`, or `:10:5` line anchors. */
export function stripLineAnchor(raw) {
  const value = String(raw || "").trim();
  const hashMatch = /^(.*?)#L(\d+)(?:-L?(\d+))?$/i.exec(value);
  if (hashMatch) {
    const start = Number(hashMatch[2]);
    const end = hashMatch[3] ? Number(hashMatch[3]) : undefined;
    return { path: hashMatch[1], line: start, endLine: end };
  }
  // Ignore scheme colons like C:\ or file:// when looking for :line suffixes.
  const colonMatch = /^(.*?):(\d+)(?:-(\d+)|:(\d+))?$/.exec(value);
  if (colonMatch && colonMatch[1] && !/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    const start = Number(colonMatch[2]);
    const end = colonMatch[3] ? Number(colonMatch[3]) : undefined;
    return { path: colonMatch[1], line: start, endLine: end };
  }
  return { path: value, line: undefined, endLine: undefined };
}

export function isAbsoluteLocalPath(value) {
  return /^(?:\/|~(?:\/|$))/.test(value);
}

export function isRelativeLocalPath(value) {
  if (!value || value.includes("\0")) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return false;
  if (value.startsWith("#") || value.startsWith("?")) return false;
  if (value.startsWith("./") || value.startsWith("../")) return true;
  // Bare repo-relative path with at least one slash or known file extension.
  if (/^[A-Za-z0-9._@-]+(?:\/[A-Za-z0-9._@+-]+)+(?::\d+(?:-\d+|:\d+)?)?(?:#L\d+(?:-L?\d+)?)?$/.test(value)) {
    return true;
  }
  const clean = stripLineAnchor(value).path;
  const ext = fileExtension(clean);
  if (ext && EXT_MAP[ext] && /^[A-Za-z0-9._-]+\.[A-Za-z0-9]+$/.test(clean)) {
    return true;
  }
  return false;
}

export function isLocalFileTarget(raw) {
  const value = String(raw || "").trim();
  if (!value || value.includes("\0") || value.length > 2048) return false;
  if (/^file:\/\//i.test(value)) return true;
  if (isAbsoluteLocalPath(value)) return true;
  return isRelativeLocalPath(value);
}

export function isBrowsableWebUrl(raw) {
  const value = String(raw || "").trim();
  if (!/^https?:\/\//i.test(value)) return false;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    if (RESERVED_HOSTS.test(parsed.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

export function stripUrlCredentials(raw) {
  try {
    const parsed = new URL(raw);
    parsed.username = "";
    parsed.password = "";
    return parsed.href;
  } catch {
    return String(raw || "");
  }
}

/** Normalizes POSIX path segments without touching disk. Rejects leading `..` when relative. */
export function normalizePosixPath(rawPath) {
  const value = String(rawPath || "").replace(/\\/g, "/");
  const isAbs = value.startsWith("/");
  const isHome = value === "~" || value.startsWith("~/");
  const parts = (isHome ? value.slice(1) : value).split("/");
  const out = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (out.length > 0 && out.at(-1) !== "..") out.pop();
      else if (!isAbs && !isHome) out.push("..");
      continue;
    }
    out.push(part);
  }
  if (isHome) return out.length ? `~/${out.join("/")}` : "~";
  return (isAbs ? "/" : "") + out.join("/");
}

/** Joins a resolved absolute root directory and a relative path, rejecting escapes. */
export function resolveInsideRoot(rootDir, relativePath) {
  const cleanRoot = normalizePosixPath(rootDir).replace(/\/+$/, "");
  const cleanRel = normalizePosixPath(relativePath);
  if (!cleanRoot || cleanRel === ".." || cleanRel.startsWith("../")) return null;
  if (cleanRel.startsWith("/") || cleanRel.startsWith("~/")) {
    return isPathInsideRoot(cleanRel, cleanRoot) ? cleanRel : null;
  }
  const joined = normalizePosixPath(`${cleanRoot}/${cleanRel}`);
  return isPathInsideRoot(joined, cleanRoot) ? joined : null;
}

export function isPathInsideRoot(candidatePath, rootDir) {
  const cand = normalizePosixPath(candidatePath).replace(/\/+$/, "");
  const root = normalizePosixPath(rootDir).replace(/\/+$/, "");
  if (!cand || !root) return false;
  return cand === root || cand.startsWith(`${root}/`);
}

export function fileUrlToPath(fileUrl) {
  try {
    const parsed = new URL(fileUrl);
    if (parsed.protocol !== "file:") return null;
    const decoded = decodeURIComponent(parsed.pathname);
    const hash = parsed.hash || "";
    return `${decoded}${hash}`;
  } catch {
    return null;
  }
}

export function buildDiffTarget({ ref, repo, mode, base, head, files, file, line } = {}) {
  const params = new URLSearchParams();
  if (ref) params.set("ref", ref);
  else if (repo) params.set("repo", repo);
  if (mode) params.set("mode", mode);
  if (base) params.set("base", base);
  if (head) params.set("head", head);
  if (Array.isArray(files) && files.length > 0) params.set("files", files.join(","));
  if (file) params.set("file", file);
  if (line) params.set("line", String(line));
  const query = params.toString();
  return query ? `${DIFF_PREFIX}?${query}` : DIFF_PREFIX;
}

/** Mints a deterministic, non-path opaque local ID for a checkout directory. */
export function opaqueRepoId(canonicalDir) {
  const input = normalizePosixPath(canonicalDir).replace(/\/+$/, "");
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const hex = `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
  return `wt_${hex.slice(0, 12)}`;
}

export function buildFileTarget({ path, ref, root, line, endLine } = {}) {
  const params = new URLSearchParams();
  if (path) params.set("path", path);
  if (ref) params.set("ref", ref);
  else if (root) params.set("root", root);
  if (line) params.set("line", String(line));
  if (endLine) params.set("endLine", String(endLine));
  return `${FILE_PREFIX}?${params.toString()}`;
}

export function buildBrowserTarget(url) {
  const params = new URLSearchParams();
  if (url) params.set("url", url);
  return `${BROWSER_PREFIX}?${params.toString()}`;
}

export function buildChatDiffTarget(id) {
  return `${CHAT_DIFF_PREFIX}${encodeURIComponent(id)}`;
}

/** Parses any target handled by buzz-willem-viewer into a normalized descriptor. */
export function parseViewerTarget(raw, { allowWeb = true, allowLocal = true } = {}) {
  const value = String(raw || "").trim();
  if (!value) return null;

  if (value.startsWith(CHAT_DIFF_PREFIX)) {
    try {
      const id = decodeURIComponent(value.slice(CHAT_DIFF_PREFIX.length));
      return id ? { kind: "chat-diff", id, raw: value } : null;
    } catch {
      return null;
    }
  }

  if (value === DIFF_PREFIX || value.startsWith(`${DIFF_PREFIX}?`)) {
    try {
      const parsed = new URL(value);
      const q = parsed.searchParams;
      const filesRaw = q.get("files") || "";
      const files = filesRaw
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean);
      const lineNum = Number(q.get("line"));
      return {
        kind: "diff",
        ref: q.get("ref") || undefined,
        repo: q.get("repo") || undefined,
        mode: q.get("mode") || undefined,
        base: q.get("base") || undefined,
        head: q.get("head") || undefined,
        files,
        file: q.get("file") || undefined,
        line: Number.isFinite(lineNum) && lineNum > 0 ? lineNum : undefined,
        raw: value,
      };
    } catch {
      return { kind: "diff", files: [], raw: value };
    }
  }

  if (value.startsWith(`${FILE_PREFIX}?`)) {
    try {
      const parsed = new URL(value);
      const q = parsed.searchParams;
      const pathRaw = q.get("path") || "";
      if (!pathRaw) return null;
      const anchor = stripLineAnchor(pathRaw);
      const lineParam = Number(q.get("line"));
      const endLineParam = Number(q.get("endLine"));
      const fileKind = classifyPath(anchor.path);
      return {
        kind: fileKind === "diff" ? "diff-file" : "file",
        path: anchor.path,
        ref: q.get("ref") || undefined,
        root: q.get("root") || undefined,
        fileKind,
        line: Number.isFinite(lineParam) && lineParam > 0 ? lineParam : anchor.line,
        endLine: Number.isFinite(endLineParam) && endLineParam > 0 ? endLineParam : anchor.endLine,
        raw: value,
      };
    } catch {
      return null;
    }
  }

  if (value === BROWSER_PREFIX || value.startsWith(`${BROWSER_PREFIX}?`)) {
    try {
      const parsed = new URL(value);
      const url = parsed.searchParams.get("url") || "";
      return { kind: "browser", url, raw: value };
    } catch {
      return { kind: "browser", url: "", raw: value };
    }
  }

  if (allowLocal && isLocalFileTarget(value)) {
    const unwrapped = /^file:\/\//i.test(value) ? fileUrlToPath(value) : value;
    if (!unwrapped) return null;
    const anchor = stripLineAnchor(unwrapped);
    const fileKind = classifyPath(anchor.path);
    return {
      kind: fileKind === "diff" ? "diff-file" : "file",
      path: anchor.path,
      fileKind,
      line: anchor.line,
      endLine: anchor.endLine,
      raw: value,
    };
  }

  if (allowWeb && isBrowsableWebUrl(value)) {
    return { kind: "browser", url: value, raw: value };
  }

  return null;
}

/** Finds clear bare local file path references in plain message prose for registerInline. */
const INLINE_PATH_RE =
  /(?:^|[\s([{"'`])((?:(?:~\/|\/(?:Users|home|tmp|var|opt|etc)\/|\.\/|\.\.\/)[A-Za-z0-9._@/-]+|[A-Za-z0-9._-]+\/[A-Za-z0-9._@/-]+)\.[A-Za-z0-9]{1,12}(?::\d+(?:-\d+|:\d+)?)?(?:#L\d+(?:-L?\d+)?)?)/g;

export function findInlinePathRanges(text) {
  if (!text || text.length > 16_000 || !text.includes("/") || !text.includes(".")) return [];
  const ranges = [];
  INLINE_PATH_RE.lastIndex = 0;
  let match;
  while ((match = INLINE_PATH_RE.exec(text)) !== null) {
    const token = match[1];
    if (!token) continue;
    const offset = match.index + match[0].length - token.length;
    // Skip URLs, emails, or bare domain-like prefixes (localhost/..., example.com/...).
    const prefix = text.slice(Math.max(0, offset - 8), offset);
    if (/(?:https?:|buzz:|nostr:|mailto:|@|\/\/)$/i.test(prefix)) continue;
    const firstSeg = token.split("/")[0]?.toLowerCase() || "";
    if (firstSeg === "localhost" || /\.(?:com|org|net|io|dev|app|ai|xyz|local|co|gov|edu)$/.test(firstSeg)) {
      continue;
    }
    const clean = stripLineAnchor(token).path;
    const ext = fileExtension(clean);
    if (!ext || !EXT_MAP[ext]) continue;
    ranges.push({ start: offset, end: offset + token.length });
    if (ranges.length >= 24) break;
  }
  return ranges;
}

/** Extracts ```diff / ```patch fenced code blocks from a chat message body. */
export function extractChatDiffs(content) {
  if (!content || typeof content !== "string" || !content.includes("```")) return [];
  const blocks = [];
  const fenceRe = /```(?:diff|patch)\r?\n([\s\S]*?)```/gi;
  let match;
  while ((match = fenceRe.exec(content)) !== null) {
    const patch = (match[1] || "").trim();
    if (!patch) continue;
    if (!/^(?:diff --git |--- |\+\+\+ |@@ )/m.test(patch)) continue;
    blocks.push(patch);
  }
  return blocks;
}

/** Fast zero-allocation file count for chat patch accessories. */
export function countPatchFiles(patchText) {
  if (!patchText || typeof patchText !== "string") return 0;
  let gitHeaders = 0;
  let plusHeaders = 0;
  let idx = 0;
  const len = patchText.length;
  while (idx < len) {
    let end = patchText.indexOf("\n", idx);
    if (end === -1) end = len;
    if (patchText.startsWith("diff --git ", idx)) gitHeaders++;
    else if (patchText.startsWith("+++ ", idx)) plusHeaders++;
    idx = end + 1;
  }
  return gitHeaders > 0 ? gitHeaders : plusHeaders;
}

/** Extracts file names mentioned in a unified patch for counts & navigation. */
export function summarizePatchFiles(patchText) {
  const files = [];
  const seen = new Set();
  const sections = splitPatchByFile(patchText);
  for (const section of sections) {
    if (!section.path || seen.has(section.path)) continue;
    seen.add(section.path);
    files.push({
      path: section.path,
      status: section.status,
      additions: section.additions,
      deletions: section.deletions,
      binary: section.binary,
      patch: section.patch,
    });
  }
  return files;
}

/** Splits a multi-file unified diff string into per-file sections with counts. */
export function splitPatchByFile(patchText) {
  const text = String(patchText || "").replace(/\r\n/g, "\n").trim();
  if (!text) return [];
  const lines = text.split("\n");
  const chunks = [];
  let current = [];
  let hasHunk = false;
  for (const line of lines) {
    if (line.startsWith("diff --git ") && current.length > 0) {
      chunks.push(current.join("\n"));
      current = [line];
      hasHunk = false;
    } else if (
      line.startsWith("--- ") &&
      current.length > 0 &&
      !current[0].startsWith("diff --git ") &&
      hasHunk
    ) {
      chunks.push(current.join("\n"));
      current = [line];
      hasHunk = false;
    } else {
      current.push(line);
      if (line.startsWith("@@ ")) hasHunk = true;
    }
  }
  if (current.length > 0) chunks.push(current.join("\n"));

  return chunks.map((chunk, idx) => {
    const chunkLines = chunk.split("\n");
    let oldPath = "";
    let newPath = "";
    let additions = 0;
    let deletions = 0;
    let binary = false;
    let status = "modified";
    let inHunk = false;

    for (const line of chunkLines) {
      if (line.startsWith("diff --git ")) {
        const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
        if (m) {
          oldPath = m[1];
          newPath = m[2];
        }
      } else if (line.startsWith("new file mode ")) {
        status = "added";
      } else if (line.startsWith("deleted file mode ")) {
        status = "deleted";
      } else if (line.startsWith("rename to ")) {
        status = "renamed";
        newPath = line.slice("rename to ".length).trim();
      } else if (line.startsWith("Binary files ")) {
        binary = true;
      } else if (!inHunk && line.startsWith("--- ")) {
        const p = line.slice(4).split("\t")[0].trim().replace(/^a\//, "");
        if (p === "/dev/null") status = "added";
        else if (!oldPath) oldPath = p;
      } else if (!inHunk && line.startsWith("+++ ")) {
        const p = line.slice(4).split("\t")[0].trim().replace(/^b\//, "");
        if (p === "/dev/null") status = "deleted";
        else newPath = p;
      } else if (line.startsWith("@@ ")) {
        inHunk = true;
      } else if (inHunk) {
        if (line.startsWith("+")) additions++;
        else if (line.startsWith("-")) deletions++;
      }
    }

    const path = newPath && newPath !== "/dev/null" ? newPath : oldPath || `patch-${idx + 1}.diff`;
    return { path, oldPath, status, additions, deletions, binary, patch: ensureGitHeader(chunk, path, status) };
  });
}

export function ensureGitHeader(patchChunk, fallbackPath = "file.txt", status = "modified") {
  const trimmed = String(patchChunk || "").trimStart();
  if (trimmed.startsWith("diff --git ")) return trimmed;
  const lines = trimmed.split("\n");
  if (lines[0]?.startsWith("--- ") && lines[1]?.startsWith("+++ ")) {
    const oldP = lines[0].slice(4).split("\t")[0].trim().replace(/^a\//, "");
    const newP = lines[1].slice(4).split("\t")[0].trim().replace(/^b\//, "");
    const p = newP && newP !== "/dev/null" ? newP : oldP || fallbackPath;
    return [
      `diff --git a/${p} b/${p}`,
      ...(oldP === "/dev/null" ? ["new file mode 100644"] : []),
      ...(newP === "/dev/null" ? ["deleted file mode 100644"] : []),
      oldP === "/dev/null" ? "--- /dev/null" : `--- a/${oldP || p}`,
      newP === "/dev/null" ? "+++ /dev/null" : `+++ b/${newP || p}`,
      ...lines.slice(2),
    ].join("\n");
  }
  return [
    `diff --git a/${fallbackPath} b/${fallbackPath}`,
    ...(status === "added" ? ["new file mode 100644", "--- /dev/null", `+++ b/${fallbackPath}`] : [`--- a/${fallbackPath}`, `+++ b/${fallbackPath}`]),
    trimmed,
  ].join("\n");
}

const MAX_MESSAGE_VIEWER_TARGETS = 4;
const BUZZ_MEDIA_PATH_RE = /\/media\/[0-9a-f]{64}\.[a-z0-9]+$/i;

function shortWebLabel(rawUrl, authoredLabel = "") {
  const cleanLabel = String(authoredLabel || "").trim();
  if (cleanLabel && !/^https?:\/\//i.test(cleanLabel) && cleanLabel.length <= 40) {
    return cleanLabel;
  }
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.replace(/^www\./i, "");
    const path = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname.replace(/\/+$/, "") : "";
    const combined = path && path.length <= 28 ? `${host}${path}` : host;
    return combined.length > 42 ? `${combined.slice(0, 39)}…` : combined;
  } catch {
    return rawUrl.slice(0, 40);
  }
}

function shortTargetLabel(parsed, raw) {
  if (parsed.kind === "diff") return parsed.file ? `Diff · ${baseName(parsed.file)}` : "Diff";
  if (parsed.kind === "chat-diff") return "Chat diff";
  if (parsed.kind === "browser") return shortWebLabel(parsed.url || raw);
  if (parsed.path) return `${baseName(parsed.path)}${parsed.line ? `:L${parsed.line}` : ""}`;
  return raw.slice(0, 40);
}

function cleanBareUrl(raw) {
  let value = String(raw || "").trim().replace(/^<|>$/g, "");
  while (/[.,;:!?'"`]$/.test(value)) value = value.slice(0, -1);
  // Balance trailing closing parens that wrap prose around a URL.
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

/**
 * Extracts clickable viewer targets from a chat message body for compact "Open in viewer" pills:
 * - normal web links (Markdown `[label](https://...)` and bare `https://...`), excluding image embeds
 * - optional inline backticked URLs, `viewer://` links, and local/relative file paths
 */
export function extractMessageViewerTargets(
  content,
  { includeWebLinks = true, includeBackticks = true, allowLocal = true } = {},
) {
  if (!content || typeof content !== "string" || content.length > 24_000) return [];
  if (!includeWebLinks && !includeBackticks) return [];
  if (!content.includes("http") && !content.includes("`") && !content.includes("viewer://")) return [];

  // Exclude fenced code blocks so large code samples never create link pills.
  const withoutFences = content.includes("```") ? content.replace(/```[\s\S]*?```/g, " ") : content;
  const results = [];
  const seenTargets = new Set();

  const pushTarget = (entry) => {
    if (!entry || !entry.target || seenTargets.has(entry.target)) return;
    seenTargets.add(entry.target);
    results.push(entry);
  };

  // 1. Regular Markdown & bare web links outside inline backticks.
  if (includeWebLinks && withoutFences.includes("http")) {
    const prose = withoutFences
      .replace(/`[^`\r\n]+`/g, " ")
      // Strip Markdown image embeds `![alt](url)` or `![alt](<url>)`.
      .replace(/!\[[^\]]*\]\((?:<[^>\r\n]+>|[^)\s]+)\)/g, " ");

    const mdLinkRe = /\[([^\]\r\n]+)\]\((?:<(https?:\/\/[^>\r\n]+)>|(https?:\/\/[^)\s]+))\)/gi;
    const proseWithoutMd = prose.replace(mdLinkRe, (_full, label, angled, plain) => {
      const url = cleanBareUrl(angled || plain);
      if (isBrowsableWebUrl(url) && !isMediaEmbedUrl(url)) {
        const cleanUrl = stripUrlCredentials(url);
        pushTarget({
          kind: "web",
          target: buildBrowserTarget(cleanUrl),
          label: shortWebLabel(cleanUrl, label),
          title: cleanUrl,
          fromBackticks: false,
        });
      }
      return " ";
    });

    const bareUrlRe = /https?:\/\/[^\s<>()[\]"'`]+/gi;
    let match;
    while ((match = bareUrlRe.exec(proseWithoutMd)) !== null) {
      if (results.length >= MAX_MESSAGE_VIEWER_TARGETS) break;
      const url = cleanBareUrl(match[0]);
      if (!isBrowsableWebUrl(url) || isMediaEmbedUrl(url)) continue;
      const cleanUrl = stripUrlCredentials(url);
      pushTarget({
        kind: "web",
        target: buildBrowserTarget(cleanUrl),
        label: shortWebLabel(cleanUrl),
        title: cleanUrl,
        fromBackticks: false,
      });
    }
  }

  // 2. Inline backticked URLs, viewer:// targets, and local/relative file paths.
  if (includeBackticks && results.length < MAX_MESSAGE_VIEWER_TARGETS && withoutFences.includes("`")) {
    const backtickRe = /`([^`\r\n]{3,1024})`/g;
    let match;
    while ((match = backtickRe.exec(withoutFences)) !== null) {
      if (results.length >= MAX_MESSAGE_VIEWER_TARGETS) break;
      const candidate = cleanBareUrl(match[1]);
      if (!candidate) continue;
      if (isBrowsableWebUrl(candidate) && !isMediaEmbedUrl(candidate)) {
        const cleanUrl = stripUrlCredentials(candidate);
        pushTarget({
          kind: "web",
          target: buildBrowserTarget(cleanUrl),
          label: shortWebLabel(cleanUrl),
          title: cleanUrl,
          fromBackticks: true,
        });
        continue;
      }
      const parsed = parseViewerTarget(candidate, { allowWeb: false, allowLocal });
      if (parsed) {
        pushTarget({
          kind: parsed.kind,
          target: candidate,
          label: shortTargetLabel(parsed, candidate),
          title: candidate,
          fromBackticks: true,
        });
      }
    }
  }

  return results.slice(0, MAX_MESSAGE_VIEWER_TARGETS);
}
