export {
  countPatchFiles,
  ensureGitHeader,
  extractChatDiffs,
  splitPatchByFile,
  summarizePatchFiles,
} from "./patch.js";
export {
  clearLocalBranches,
  commitShaTarget,
  findInlinePathRanges,
  githubCommitShorthandUrl,
  githubRepoUrl,
  isCommitShaCandidate,
  parseTrailingLineRef,
  rememberLocalBranch,
  resolveBacktickTarget,
} from "./inline-links.js";

export const DIFF_PREFIX = "viewer://diff";
export const COMMIT_PREFIX = "viewer://commit";
export const CHAT_DIFF_PREFIX = "viewer://chat-diff";
export const ATTACHMENT_PREFIX = "viewer://attachment";
export const FILE_PREFIX = "viewer://file";
export const BROWSER_PREFIX = "viewer://browser";

const EXT_MAP = Object.freeze({
  diff: "diff",
  patch: "diff",
  md: "markdown",
  mdx: "markdown",
  markdown: "markdown",
  pdf: "pdf",
  html: "html",
  htm: "html",
  xhtml: "html",
  json: "json",
  jsonc: "json",
  json5: "json",
  jsonl: "json",
  ndjson: "json",
  geojson: "json",
  har: "json",
  sarif: "json",
  webmanifest: "json",
  ipynb: "notebook",
  csv: "csv",
  tsv: "csv",
  svg: "svg",
  log: "log",
  xml: "xml",
  plist: "xml",
  xsl: "xml",
  xslt: "xml",
  csproj: "xml",
  xcscheme: "xml",
  storyboard: "xml",
  xib: "xml",
  xaml: "xml",
  env: "kv",
  ini: "kv",
  cfg: "kv",
  conf: "kv",
  properties: "kv",
  xcconfig: "kv",
  zip: "archive",
  tar: "archive",
  tgz: "archive",
  docx: "docx",
  xlsx: "xlsx",
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  avif: "image",
  bmp: "image",
  ico: "image",
  mp4: "video",
  webm: "video",
  mov: "video",
  m4v: "video",
  mp3: "audio",
  wav: "audio",
  m4a: "audio",
  ogg: "audio",
  flac: "audio",
  ts: "code",
  tsx: "code",
  mts: "code",
  cts: "code",
  js: "code",
  jsx: "code",
  mjs: "code",
  cjs: "code",
  py: "code",
  pyi: "code",
  pyw: "code",
  bzl: "code",
  star: "code",
  bazel: "code",
  rs: "code",
  go: "code",
  rb: "code",
  java: "code",
  gradle: "code",
  kt: "code",
  kts: "code",
  swift: "code",
  c: "code",
  h: "code",
  cc: "code",
  cpp: "code",
  cxx: "code",
  hpp: "code",
  hxx: "code",
  m: "code",
  mm: "code",
  cs: "code",
  php: "code",
  sh: "code",
  bash: "code",
  zsh: "code",
  fish: "code",
  ps1: "code",
  css: "code",
  scss: "code",
  less: "code",
  yaml: "code",
  yml: "code",
  toml: "code",
  lock: "code",
  sql: "code",
  ddl: "code",
  dml: "code",
  psql: "code",
  graphql: "code",
  gql: "code",
  proto: "code",
  prisma: "code",
  tf: "code",
  tfvars: "code",
  hcl: "code",
  dockerfile: "code",
  mk: "code",
  mak: "code",
  cmake: "code",
  nix: "code",
  vue: "code",
  svelte: "code",
  astro: "code",
  zig: "code",
  lua: "code",
  ex: "code",
  exs: "code",
  erl: "code",
  scala: "code",
  dart: "code",
  pl: "code",
  groovy: "code",
  clj: "code",
  cljs: "code",
  hs: "code",
  ml: "code",
  jl: "code",
  r: "code",
  tex: "code",
  bib: "code",
  rst: "code",
  adoc: "code",
  srt: "code",
  vtt: "code",
  mmd: "code",
  mermaid: "code",
  dot: "code",
  gv: "code",
  http: "code",
  pbxproj: "code",
  txt: "code",
});

const KNOWN_BASENAMES = new Set([
  "dockerfile",
  "containerfile",
  "makefile",
  "gnumakefile",
  "justfile",
  "rakefile",
  "gemfile",
  "podfile",
  "fastfile",
  "vagrantfile",
  "jenkinsfile",
  "caddyfile",
  "tiltfile",
  "earthfile",
  "procfile",
  "brewfile",
  "build",
  "build.bazel",
  "workspace",
  "codeowners",
  "license",
  "readme",
  "changelog",
  "contributing",
  ".gitignore",
  ".dockerignore",
  ".eslintignore",
  ".prettierignore",
  ".gitattributes",
  ".gitmodules",
  ".gitconfig",
  ".editorconfig",
  ".env",
  ".env.example",
  ".env.local",
  ".bashrc",
  ".zshrc",
  ".bash_profile",
  ".zprofile",
  ".npmrc",
  ".nvmrc",
  ".tool-versions",
]);

const MIME_BY_EXT = Object.freeze({
  md: "text/markdown; charset=utf-8",
  markdown: "text/markdown; charset=utf-8",
  pdf: "application/pdf",
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  json: "application/json; charset=utf-8",
  jsonc: "application/json; charset=utf-8",
  jsonl: "application/x-ndjson; charset=utf-8",
  ndjson: "application/x-ndjson; charset=utf-8",
  geojson: "application/geo+json; charset=utf-8",
  ipynb: "application/x-ipynb+json; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  tsv: "text/tab-separated-values; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  plist: "application/xml; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  m4v: "video/x-m4v",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  flac: "audio/flac",
  zip: "application/zip",
  tar: "application/x-tar",
  tgz: "application/gzip",
  gz: "application/gzip",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  txt: "text/plain; charset=utf-8",
  log: "text/plain; charset=utf-8",
});

export function isKnownBasename(name) {
  const lower = String(name || "").toLowerCase();
  if (!lower) return false;
  if (KNOWN_BASENAMES.has(lower)) return true;
  if (lower.startsWith("dockerfile.") || lower.startsWith("containerfile.") || lower.startsWith(".env.")) {
    return true;
  }
  return false;
}

export function fileExtension(filePath) {
  const name = baseName(stripLineAnchor(filePath).path);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export function classifyPath(filePath) {
  const clean = stripLineAnchor(filePath).path;
  const name = baseName(clean).toLowerCase();
  if (!name || clean.endsWith("/")) return "unknown";
  if (name.endsWith(".tar.gz")) return "archive";
  if (name === ".env" || name.startsWith(".env.")) return "kv";
  if (name.startsWith("dockerfile.") || name.startsWith("containerfile.")) return "code";
  if (KNOWN_BASENAMES.has(name)) return "code";
  const dot = name.lastIndexOf(".");
  if (dot > 0) {
    const ext = name.slice(dot + 1);
    if (EXT_MAP[ext]) return EXT_MAP[ext];
  }
  return "unknown";
}

export function mimeForPath(filePath) {
  const ext = fileExtension(filePath);
  return MIME_BY_EXT[ext] || "application/octet-stream";
}

export function baseName(filePath) {
  const clean = String(filePath || "").replace(/[\\/]+$/, "");
  const idx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

export function dirName(filePath) {
  const clean = String(filePath || "").replace(/[\\/]+$/, "");
  const idx = clean.lastIndexOf("/");
  if (idx < 0) return "";
  return idx === 0 ? "/" : clean.slice(0, idx);
}

/**
 * Splits `#L10-L25`, `#L10C5-L25C10`, `:L10-L25`, `:10-25`, `:10:4`, `:10:4-15:2`,
 * en-dash ranges, or ` (line 10)` / ` (lines 10-25)` from a file path.
 */
export function stripLineAnchor(raw) {
  const value = String(raw || "").trim();
  if (!value) return { path: "", line: undefined, endLine: undefined };

  // Trailing prose `(line 42)` / `(lines 42-55)` inside the token.
  const parenMatch = /^(.*?)\s*\(\s*lines?\s+(\d+)(?:\s*[-–—]\s*(\d+))?\s*\)$/i.exec(value);
  if (parenMatch && parenMatch[1]) {
    const line = Number(parenMatch[2]);
    const endLine = parenMatch[3] ? Number(parenMatch[3]) : undefined;
    return { path: parenMatch[1].trim(), line, endLine };
  }

  const hashMatch = /^(.*)#L(\d+)(?:C\d+)?(?:[-–—]L?(\d+)(?:C\d+)?)?$/i.exec(value);
  if (hashMatch) {
    const line = Number(hashMatch[2]);
    const endLine = hashMatch[3] ? Number(hashMatch[3]) : undefined;
    return { path: hashMatch[1], line, endLine };
  }

  // `:L10-L25`, `:10-25`, `:10:4`, `:10:4-15:2` (avoid matching `viewer://` or `file://` scheme colons).
  const colonMatch = /^(.*?[^:/]):L?(\d+)(?::\d+)?(?:[-–—]L?(\d+)(?::\d+)?)?$/i.exec(value);
  if (colonMatch) {
    const line = Number(colonMatch[2]);
    const endLine = colonMatch[3] ? Number(colonMatch[3]) : undefined;
    return { path: colonMatch[1], line, endLine };
  }
  return { path: value, line: undefined, endLine: undefined };
}

export function isAbsoluteLocalPath(raw) {
  return /^(?:\/(?!\/)|~\/)/.test(String(raw || "").trim());
}

const MIME_PREFIX_RE = /^(?:application|text|image|audio|video|font|multipart|model|message)\//i;

export function isRelativeLocalPath(raw) {
  const value = String(raw || "").trim();
  if (!value) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return false;
  if (value.startsWith("//") || value.startsWith("#")) return false;
  const clean = stripLineAnchor(value).path;
  if (!clean || /\s/.test(clean) || clean === "." || clean === "..") return false;
  if (MIME_PREFIX_RE.test(clean) && classifyPath(clean) === "unknown") return false;
  if (/^(?:\.\/|\.\.\/)/.test(clean)) return true;
  if (clean.includes("/") && /^[A-Za-z0-9._@/+[\]()$-]+$/.test(clean)) {
    const first = clean.split("/")[0].toLowerCase();
    if (/\.(?:com|org|net|io|dev|app|ai|xyz|co|gov|edu)$/.test(first)) return false;
    return true;
  }
  if (/^[A-Za-z0-9._[\]()$-]+$/.test(clean)) {
    return classifyPath(clean) !== "unknown";
  }
  return false;
}

export function isLocalFileTarget(raw) {
  const value = String(raw || "").trim();
  if (!value) return false;
  if (/^file:\/\//i.test(value)) return true;
  if (isAbsoluteLocalPath(value)) return true;
  return isRelativeLocalPath(value);
}

/** Chooses a browser only for navigable web URLs. A wildcard matches subdomains of its suffix. */
export function browserDestination(raw, systemBrowserHosts = []) {
  const text = String(raw || "").trim();
  if (!text.includes(":")) return null;
  try {
    const parsed = new URL(text);
    const host = parsed.hostname.replace(/\.$/, "");
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password || host.endsWith(".invalid")) return null;
    const loopback = host === "localhost" || host === "[::1]" || /^127(?:\.\d+){3}$/.test(host);
    if (parsed.protocol === "http:" && !loopback) return "system";
    // The side browser has a private session without your GitHub login, so private repos 404 there.
    // Buzz's GitHub panel handles the GitHub links it can show; the rest go to the system browser.
    const github = host === "github.com" || host.endsWith(".github.com");
    const external = github || systemBrowserHosts.some((pattern) =>
      pattern.startsWith("*.") ? host.endsWith(pattern.slice(1)) : host === pattern,
    );
    return external ? "system" : "viewer";
  } catch {
    return null;
  }
}

export function isBrowsableWebUrl(raw) {
  return browserDestination(raw) !== null;
}

/** Removes embedded userinfo (user:pass@) before rendering or sharing a web URL. */
export function stripUrlCredentials(raw) {
  try {
    const parsed = new URL(String(raw || "").trim());
    parsed.username = "";
    parsed.password = "";
    return parsed.toString();
  } catch {
    return String(raw || "");
  }
}

/** Normalizes POSIX path segments without touching leading `/` or `~/`. */
export function normalizePosixPath(input) {
  const raw = String(input || "").replace(/\\/g, "/");
  const isHome = raw.startsWith("~/");
  const isAbs = raw.startsWith("/");
  const body = isHome ? raw.slice(2) : isAbs ? raw.slice(1) : raw;
  const stack = [];
  for (const part of body.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack.at(-1) !== "..") stack.pop();
      else if (!isAbs && !isHome) stack.push("..");
    } else {
      stack.push(part);
    }
  }
  const joined = stack.join("/");
  if (isHome) return joined ? `~/${joined}` : "~";
  if (isAbs) return `/${joined}`;
  return joined || ".";
}

function trimTrailingSlash(p) {
  const norm = normalizePosixPath(p);
  if (norm === "/") return "/";
  return norm.replace(/\/+$/, "");
}

/** Deterministic non-cryptographic opaque workspace ref ID (`wt_...`) so chat links never leak local checkout paths. */
export function opaqueRepoId(canonicalDir) {
  const str = trimTrailingSlash(canonicalDir);
  let h1 = 0xdeadbeef ^ str.length;
  let h2 = 0x41c6ce57 ^ str.length;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const hex = (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
  return `wt_${hex.slice(0, 12)}`;
}

/** Joins a resolved absolute root directory and a relative path, rejecting escapes. */
export function resolveInsideRoot(rootDir, relativePath) {
  const cleanRoot = trimTrailingSlash(rootDir);
  const cleanRel = normalizePosixPath(relativePath);
  if (!cleanRoot || cleanRel === ".." || cleanRel.startsWith("../")) return null;
  if (cleanRel.startsWith("/") || cleanRel.startsWith("~/")) {
    return isPathInsideRoot(cleanRel, cleanRoot) ? cleanRel : null;
  }
  const joined = normalizePosixPath(cleanRoot === "/" ? `/${cleanRel}` : `${cleanRoot}/${cleanRel}`);
  return isPathInsideRoot(joined, cleanRoot) ? joined : null;
}

export function isPathInsideRoot(candidatePath, rootDir) {
  const cand = trimTrailingSlash(candidatePath);
  const root = trimTrailingSlash(rootDir);
  if (!cand || !root) return false;
  if (root === "/") return cand.startsWith("/");
  return cand === root || cand.startsWith(`${root}/`);
}

export function fileUrlToPath(fileUrl) {
  try {
    const parsed = new URL(fileUrl);
    if (parsed.protocol !== "file:" || parsed.hostname) return null;
    const decoded = decodeURIComponent(parsed.pathname);
    const hash = parsed.hash || "";
    return `${decoded}${hash}`;
  } catch {
    return null;
  }
}

const GITHUB_OWNER_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const GITHUB_REPO_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;
const GITHUB_FULL_REPO_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

/** Parses `https://github.com/<owner>/<repo>/commit/<sha>` and `/pull/<n>/commits/<sha>` URLs. */
export function parseGitHubCommitUrl(rawUrl) {
  const value = String(rawUrl || "").trim();
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (
      parsed.protocol !== "https:" ||
      parsed.hostname.toLowerCase() !== "github.com" ||
      parsed.port ||
      parsed.username ||
      parsed.password ||
      /^#commitcomment-/i.test(parsed.hash)
    ) {
      return null;
    }
    const parts = parsed.pathname.split("/").filter(Boolean);
    const [owner, rawRepo, surface, fourth, fifth, sixth] = parts;
    if (!owner || !rawRepo || !GITHUB_OWNER_RE.test(owner) || !GITHUB_REPO_NAME_RE.test(rawRepo)) return null;
    const repoName = rawRepo.replace(/\.git$/i, "");
    if (!repoName || repoName === "." || repoName === "..") return null;
    const repo = `${owner}/${repoName}`;

    if (surface === "commit" && parts.length === 4 && COMMIT_SHA_RE.test(fourth || "")) {
      const sha = fourth.toLowerCase();
      return {
        kind: "commit",
        owner,
        repoName,
        repo,
        sha,
        url: `https://github.com/${repo}/commit/${sha}`,
        raw: value,
      };
    }
    if (
      surface === "pull" &&
      parts.length === 6 &&
      /^[1-9]\d*$/.test(fourth || "") &&
      Number(fourth) <= 0x7fffffff &&
      fifth === "commits" &&
      COMMIT_SHA_RE.test(sixth || "")
    ) {
      const prNumber = Number(fourth);
      const sha = sixth.toLowerCase();
      return {
        kind: "commit",
        owner,
        repoName,
        repo,
        sha,
        prNumber,
        url: `https://github.com/${repo}/pull/${prNumber}/commits/${sha}`,
        raw: value,
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function buildCommitTarget({ sha, repo, ref, file } = {}) {
  const params = new URLSearchParams();
  const cleanSha = String(sha || "").trim().toLowerCase();
  if (cleanSha) params.set("sha", cleanSha);
  if (repo) params.set("repo", String(repo).trim());
  if (ref) params.set("ref", String(ref).trim());
  if (file) params.set("file", String(file).trim());
  const qs = params.toString();
  return qs ? `${COMMIT_PREFIX}?${qs}` : COMMIT_PREFIX;
}

export function buildDiffTarget({ ref, repo, mode, base, head, files, file, line, side } = {}) {
  const params = new URLSearchParams();
  if (ref) params.set("ref", ref);
  else if (repo) params.set("repo", repo);
  if (mode) params.set("mode", mode);
  if (base) params.set("base", base);
  if (head) params.set("head", head);
  if (Array.isArray(files) && files.length > 0) params.set("files", files.join(","));
  if (file) params.set("file", file);
  if (line && Number.isFinite(Number(line)) && Number(line) > 0) {
    params.set("line", String(line));
    if (side === "deletions") params.set("side", "deletions");
  }
  const qs = params.toString();
  return qs ? `${DIFF_PREFIX}?${qs}` : DIFF_PREFIX;
}

export function buildChatDiffTarget(id) {
  return `${CHAT_DIFF_PREFIX}/${encodeURIComponent(String(id || ""))}`;
}

export function buildAttachmentTarget(id) {
  return `${ATTACHMENT_PREFIX}/${encodeURIComponent(String(id || ""))}`;
}

const OPAQUE_REF_RE = /^wt_[0-9a-f]{12}$/;

export function buildFileTarget({ path, ref, hintRef, line, endLine } = {}) {
  const params = new URLSearchParams();
  if (path) params.set("path", path);
  if (ref) params.set("ref", ref);
  if (hintRef && OPAQUE_REF_RE.test(String(hintRef))) params.set("hintRef", String(hintRef));
  if (line && Number.isFinite(Number(line)) && Number(line) > 0) params.set("line", String(line));
  if (endLine && Number.isFinite(Number(endLine)) && Number(endLine) > 0) {
    params.set("endLine", String(endLine));
  }
  return `${FILE_PREFIX}?${params.toString()}`;
}

export function buildBrowserTarget(url) {
  const trimmed = String(url || "").trim();
  if (!trimmed) return BROWSER_PREFIX;
  return `${BROWSER_PREFIX}?url=${encodeURIComponent(trimmed)}`;
}

/** Parses any supported panel target URL into a structured discriminated union. */
export function parseViewerTarget(rawUrl, { allowWeb = true, allowLocal = true, literalPath = false } = {}) {
  const value = String(rawUrl || "").trim();
  if (!value) return null;

  if (value === DIFF_PREFIX || value.startsWith(`${DIFF_PREFIX}?`)) {
    try {
      const parsed = new URL(value);
      const q = parsed.searchParams;
      const filesRaw = q.get("files") || "";
      const files = filesRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const lineParam = Number(q.get("line"));
      const rawSide = q.get("side");
      const side = rawSide === "deletions" || rawSide === "additions" ? rawSide : undefined;
      return {
        kind: "diff",
        ref: q.get("ref") || undefined,
        repo: q.get("repo") || undefined,
        mode: q.get("mode") || (q.get("base") ? "branch" : "working"),
        base: q.get("base") || undefined,
        head: q.get("head") || undefined,
        files,
        file: q.get("file") || undefined,
        line: Number.isFinite(lineParam) && lineParam > 0 ? lineParam : undefined,
        side,
        raw: value,
      };
    } catch {
      return null;
    }
  }

  if (value.startsWith(`${COMMIT_PREFIX}?`)) {
    try {
      const parsed = new URL(value);
      const q = parsed.searchParams;
      const sha = (q.get("sha") || "").trim().toLowerCase();
      if (!COMMIT_SHA_RE.test(sha)) return null;
      const rawRepo = (q.get("repo") || "").trim().replace(/\.git$/i, "");
      const repo =
        rawRepo && GITHUB_FULL_REPO_RE.test(rawRepo) && !rawRepo.endsWith("/.") && !rawRepo.endsWith("/..")
          ? rawRepo
          : undefined;
      const [owner, repoName] = repo ? repo.split("/") : [undefined, undefined];
      return {
        kind: "commit",
        sha,
        owner,
        repoName,
        repo,
        ref: q.get("ref") || undefined,
        file: q.get("file") || undefined,
        url: repo ? `https://github.com/${repo}/commit/${sha}` : "",
        raw: value,
      };
    } catch {
      return null;
    }
  }

  if (value.startsWith(`${CHAT_DIFF_PREFIX}/`)) {
    try {
      const id = decodeURIComponent(value.slice(CHAT_DIFF_PREFIX.length + 1));
      return id ? { kind: "chat-diff", id, raw: value } : null;
    } catch {
      return null;
    }
  }

  if (value.startsWith(`${ATTACHMENT_PREFIX}/`)) {
    try {
      const id = decodeURIComponent(value.slice(ATTACHMENT_PREFIX.length + 1));
      return id ? { kind: "attachment", id, raw: value } : null;
    } catch {
      return null;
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
      const rawHintRef = q.get("hintRef") || "";
      const hintRef = OPAQUE_REF_RE.test(rawHintRef) ? rawHintRef : undefined;
      return {
        kind: fileKind === "diff" ? "diff-file" : "file",
        path: anchor.path,
        ref: q.get("ref") || undefined,
        hintRef,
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

  // Markdown destinations encode spaces and Unicode. Query-backed viewer and file URLs
  // have their own decoders. Inline code can contain an actual percent-encoded filename.
  const fileUrl = /^file:\/\//i.test(value);
  const encoded = !literalPath && !fileUrl && value.includes("%");
  if (allowLocal && isLocalFileTarget(encoded ? value.replace(/%[\da-f]{2}/gi, "x") : value)) {
    const unwrapped = fileUrl ? fileUrlToPath(value) : value;
    if (!unwrapped) return null;
    const anchor = stripLineAnchor(unwrapped);
    if (encoded) {
      try { anchor.path = decodeURI(anchor.path); } catch { /* Literal percent in a local filename. */ }
    }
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

  if (allowWeb) {
    const commit = parseGitHubCommitUrl(value);
    if (commit) return commit;
    if (isBrowsableWebUrl(value)) return { kind: "browser", url: value, raw: value };
  }

  return null;
}

const JSON_MIME_RE = /^(?:application\/(?:json|ld\+json|geo\+json|x-ndjson|jsonl|problem\+json)|text\/json)(?:\s*;|$)/i;

const VIEWABLE_ATTACHMENT_KINDS = new Set([
  "markdown",
  "pdf",
  "html",
  "json",
  "csv",
  "diff",
  "code",
  "svg",
  "notebook",
  "log",
  "xml",
  "kv",
  "archive",
  "docx",
  "xlsx",
]);

const MIME_TO_KIND = [
  [JSON_MIME_RE, "json"],
  [/^application\/x-ipynb\+json(?:\s*;|$)/i, "notebook"],
  [/^text\/(?:markdown|x-markdown)(?:\s*;|$)/i, "markdown"],
  [/^application\/pdf(?:\s*;|$)/i, "pdf"],
  [/^text\/html(?:\s*;|$)/i, "html"],
  [/^image\/svg\+xml(?:\s*;|$)/i, "svg"],
  [/^text\/(?:csv|tsv|tab-separated-values)(?:\s*;|$)/i, "csv"],
  [/^text\/(?:x-diff|x-patch)(?:\s*;|$)/i, "diff"],
  [/^(?:application|text)\/xml(?:\s*;|$)/i, "xml"],
  [/^application\/(?:zip|x-zip-compressed|gzip|x-gzip|x-tar)(?:\s*;|$)/i, "archive"],
  [/^application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document(?:\s*;|$)/i, "docx"],
  [/^application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet(?:\s*;|$)/i, "xlsx"],
  [/^(?:text\/(?:plain|css|javascript|yaml|x-[a-z0-9.+_-]+)|application\/(?:javascript|typescript|x-yaml|yaml|toml|sql|graphql|x-sh))(?:\s*;|$)/i, "code"],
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
