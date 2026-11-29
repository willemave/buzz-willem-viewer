export const DIFF_PREFIX = "viewer://diff";
export const CHAT_DIFF_PREFIX = "viewer://chat-diff/";
export const ATTACHMENT_PREFIX = "viewer://attachment/";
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
  geojson: "json",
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
  jsonl: "application/x-ndjson",
  ndjson: "application/x-ndjson",
  geojson: "application/geo+json",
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

export function buildAttachmentTarget(id) {
  return `${ATTACHMENT_PREFIX}${encodeURIComponent(id)}`;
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

  if (value.startsWith(ATTACHMENT_PREFIX)) {
    try {
      const id = decodeURIComponent(value.slice(ATTACHMENT_PREFIX.length));
      return id ? { kind: "attachment", id, raw: value } : null;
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

const BUZZ_MEDIA_PATH_RE = /\/media\/[0-9a-f]{64}\.[a-z0-9]+$/i;
const JSON_MIME_RE = /^(?:application\/(?:json|ld\+json|geo\+json|x-ndjson|jsonl|problem\+json)|text\/json)(?:\s*;|$)/i;

function cleanInlineCandidate(raw) {
  let value = String(raw || "").trim().replace(/^<|>$/g, "");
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

const VIEWABLE_ATTACHMENT_KINDS = new Set(["markdown", "pdf", "html", "json", "csv", "diff", "code"]);
const MIME_TO_KIND = [
  [JSON_MIME_RE, "json"],
  [/^text\/(?:markdown|x-markdown)(?:\s*;|$)/i, "markdown"],
  [/^application\/pdf(?:\s*;|$)/i, "pdf"],
  [/^text\/html(?:\s*;|$)/i, "html"],
  [/^text\/(?:csv|tab-separated-values)(?:\s*;|$)/i, "csv"],
  [/^text\/(?:x-diff|x-patch)(?:\s*;|$)/i, "diff"],
  [/^(?:text\/(?:plain|css|javascript|xml|yaml|x-[a-z0-9.+_-]+)|application\/(?:xml|javascript|typescript|x-yaml|yaml|toml))(?:\s*;|$)/i, "code"],
];

/** Classifies a Buzz file attachment into a supported viewer fileKind, or "" if not viewable inline. */
export function classifyAttachment(attachment) {
  if (!attachment || attachment.kind !== "file") return "";
  if (typeof attachment.name === "string" && attachment.name.trim()) {
    const byName = classifyPath(attachment.name.trim());
    if (VIEWABLE_ATTACHMENT_KINDS.has(byName)) return byName;
  }
  if (typeof attachment.mime === "string" && attachment.mime.trim()) {
    const mime = attachment.mime.trim();
    for (const [re, kind] of MIME_TO_KIND) {
      if (re.test(mime)) return kind;
    }
  }
  if (typeof attachment.url === "string") {
    try {
      const byUrl = classifyPath(new URL(attachment.url).pathname);
      if (VIEWABLE_ATTACHMENT_KINDS.has(byUrl)) return byUrl;
    } catch {
      // Ignore malformed attachment URLs.
    }
  }
  return "";
}

/** Returns true when a Buzz file attachment can be opened directly in Willem Viewer. */
export function isViewableAttachment(attachment) {
  return Boolean(classifyAttachment(attachment));
}

/** Returns true when a Buzz file attachment is a JSON / JSONL / NDJSON / GeoJSON file. */
export function isJsonAttachment(attachment) {
  return classifyAttachment(attachment) === "json";
}

const OS_ABS_PATH_PREFIX_RE = /^\/(?:Users|home|tmp|var|opt|etc|Volumes|private)\//;

// Local Git branch names discovered from worktrees on this machine, so they are never mislinked as GitHub repos.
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

// `owner/repo` (or `owner/repo#123`) in backticks links to GitHub, except where the first segment is a
// common folder, branch prefix, agent name, MIME type, known local branch, or surrounded by branch prose.
const GITHUB_REPO_RE = /^([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})(?:#(\d+))?$/;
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

const EXPLICIT_BRANCH_BEFORE_RE =
  /(?:\b(?:branch|branches|worktree|worktrees|checkout|rebased?(?:\s+onto)?|merged?(?:\s+(?:into|from))?|pushed(?:\s+to)?|pulled(?:\s+from)?|switched(?:\s+to)?)\s*[(["']?\s*|\b[0-9a-f]{7,40}\s*[(,:–—-]\s*)$/i;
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

/** The GitHub URL for a backticked `owner/repo` (or `owner/repo#123`), or null. */
export function githubRepoUrl(candidate, { beforeText = "", afterText = "" } = {}) {
  const match = GITHUB_REPO_RE.exec(candidate);
  if (!match) return null;
  const [, owner, rawRepo, issueNum] = match;
  const repo = rawRepo.replace(/\.git$/i, "");
  if (!repo || repo === "." || repo === "..") return null;
  // A repo segment with a known file extension reads as a path (`docs/README.md`).
  if (classifyPath(rawRepo) !== "unknown") return null;
  // Explicit `owner/repo#123` shorthand always resolves to GitHub.
  if (issueNum) return `https://github.com/${owner}/${repo}/issues/${issueNum}`;
  if (NOT_GITHUB_OWNERS.has(owner.toLowerCase())) return null;
  if (knownLocalBranches.has(`${owner}/${repo}`.toLowerCase())) return null;
  if (looksLikeBranchContext(beforeText, afterText)) return null;
  return `https://github.com/${owner}/${repo}`;
}

export function resolveBacktickTarget(rawText, { allowLocal = true, beforeText = "", afterText = "" } = {}) {
  if (typeof rawText !== "string") return null;
  if (rawText.includes("\n") || rawText.includes("\r")) return null;
  const candidate = cleanInlineCandidate(rawText);
  if (!candidate || candidate.length < 3 || candidate.length > 1024) return null;

  if (isBrowsableWebUrl(candidate) && !isMediaEmbedUrl(candidate)) {
    const cleanUrl = stripUrlCredentials(candidate);
    return {
      kind: "browser",
      target: buildBrowserTarget(cleanUrl),
      title: cleanUrl,
    };
  }

  // Resolve backticked `owner/repo` to GitHub regardless of allowLocal since it opens a web URL.
  const github = githubRepoUrl(candidate, { beforeText, afterText });
  if (github) {
    return { kind: "browser", target: buildBrowserTarget(github), title: github };
  }

  const parsed = parseViewerTarget(candidate, { allowWeb: false, allowLocal });
  if (!parsed) return null;

  if (parsed.kind === "file") {
    // Reject regex literals (`/^[a-z]+$/i`), comments (`// ...`), slash commands (`/help`),
    // and API routes (`/api/v1/users`) that are not real local filesystem paths.
    if (candidate.startsWith("/")) {
      if (candidate.startsWith("//") || /^\/[\^*[(\s]/.test(candidate)) return null;
      if (parsed.fileKind === "unknown" && !OS_ABS_PATH_PREFIX_RE.test(candidate)) return null;
    } else if (
      parsed.fileKind === "unknown" &&
      !/^(?:~\/|\.\/|\.\.\/|file:\/\/|viewer:\/\/)/i.test(candidate)
    ) {
      return null;
    }
  }
  return {
    kind: parsed.kind,
    target: candidate,
    title: candidate,
    parsed,
  };
}
