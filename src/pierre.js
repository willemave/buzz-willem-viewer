import { baseName, ensureGitHeader } from "./targets.js";

const PIERRE_THEME = Object.freeze({
  light: "pierre-light",
  dark: "pierre-dark",
});

let pierreMod = null;
let pierreModPromise = null;
const preloadedDiffLangs = new Set();
let preloadedDiffThemes = false;

const MAX_TOKEN_CACHE_ENTRIES = 8;
const MAX_TOKEN_CACHE_CHARS = 300_000;
const MAX_TOKEN_CACHE_TOKENS = 40_000;
const tokenCache = new Map(); // cacheKey -> { code, tokens, chars, tokenCount }
let tokenCacheChars = 0;
let tokenCacheTokens = 0;

function countTokens(lines) {
  let total = 0;
  for (let i = 0; i < lines.length; i++) total += lines[i].length;
  return total;
}

function tokenCacheKey(lang, themeName, code) {
  return `${lang}\0${themeName}\0${code.length}\0${code.slice(0, 64)}\0${code.slice(-64)}`;
}

function getCachedTokensInternal(lang, themeName, code) {
  const key = tokenCacheKey(lang, themeName, code);
  const hit = tokenCache.get(key);
  if (!hit || hit.code !== code) return null;
  // Refresh LRU recency.
  tokenCache.delete(key);
  tokenCache.set(key, hit);
  return hit.tokens;
}

function putCachedTokens(lang, themeName, code, tokens) {
  const chars = code.length;
  const tokenCount = countTokens(tokens);
  if (chars > MAX_TOKEN_CACHE_CHARS || tokenCount > MAX_TOKEN_CACHE_TOKENS) return;
  const key = tokenCacheKey(lang, themeName, code);
  const existing = tokenCache.get(key);
  if (existing) {
    tokenCacheChars -= existing.chars;
    tokenCacheTokens -= existing.tokenCount;
    tokenCache.delete(key);
  }
  tokenCache.set(key, { code, tokens, chars, tokenCount });
  tokenCacheChars += chars;
  tokenCacheTokens += tokenCount;
  while (
    tokenCache.size > MAX_TOKEN_CACHE_ENTRIES ||
    tokenCacheChars > MAX_TOKEN_CACHE_CHARS ||
    tokenCacheTokens > MAX_TOKEN_CACHE_TOKENS
  ) {
    const oldestKey = tokenCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = tokenCache.get(oldestKey);
    tokenCache.delete(oldestKey);
    tokenCacheChars -= oldest?.chars || 0;
    tokenCacheTokens -= oldest?.tokenCount || 0;
  }
}

/** Lazy-loads @pierre/diffs on first diff/code highlight so Buzz startup skips ~320 KiB of eager module eval. */
async function loadPierre() {
  if (pierreMod) return pierreMod;
  if (!pierreModPromise) {
    pierreModPromise = import("./pierre-entry.js").then((mod) => {
      pierreMod = mod;
      return mod;
    });
  }
  return pierreModPromise;
}

export function disposeHighlighter() {
  tokenCache.clear();
  tokenCacheChars = 0;
  tokenCacheTokens = 0;
  preloadedDiffLangs.clear();
  preloadedDiffThemes = false;
  try {
    pierreMod?.disposeHighlighter?.();
  } catch {
    // Ignore disposal errors when highlighter was never initialized.
  }
}

/**
 * Maps every supported filetype / extension to the exact canonical Shiki grammar ID
 * registered by build.mjs so bundled grammars always match their internal grammar name.
 */
const CANONICAL_LANG = Object.freeze({
  tsx: "tsx",
  typescript: "tsx",
  ts: "tsx",
  mts: "tsx",
  cts: "tsx",
  javascript: "tsx",
  js: "tsx",
  jsx: "tsx",
  mjs: "tsx",
  cjs: "tsx",
  json: "json",
  jsonc: "jsonc",
  json5: "jsonc",
  jsonl: "json",
  ndjson: "json",
  geojson: "json",
  har: "json",
  sarif: "json",
  webmanifest: "json",
  css: "css",
  scss: "css",
  less: "css",
  html: "html",
  htm: "html",
  xhtml: "html",
  svelte: "html",
  vue: "html",
  astro: "html",
  xml: "xml",
  svg: "xml",
  plist: "xml",
  xsl: "xml",
  xslt: "xml",
  csproj: "xml",
  xcscheme: "xml",
  storyboard: "xml",
  xib: "xml",
  xaml: "xml",
  python: "python",
  py: "python",
  pyi: "python",
  pyw: "python",
  bzl: "python",
  star: "python",
  bazel: "python",
  rust: "rust",
  rs: "rust",
  go: "go",
  shellscript: "shellscript",
  shell: "shellscript",
  sh: "shellscript",
  bash: "shellscript",
  zsh: "shellscript",
  fish: "shellscript",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  lock: "toml",
  sql: "sql",
  ddl: "sql",
  dml: "sql",
  psql: "sql",
  diff: "diff",
  patch: "diff",
  swift: "swift",
  dockerfile: "docker",
  docker: "docker",
  mk: "make",
  mak: "make",
  make: "make",
  makefile: "make",
  ini: "ini",
  cfg: "ini",
  conf: "ini",
  properties: "ini",
  xcconfig: "ini",
  env: "dotenv",
  dotenv: "dotenv",
  log: "log",
  proto: "proto",
  prisma: "prisma",
  kt: "kotlin",
  kts: "kotlin",
  kotlin: "kotlin",
  tf: "hcl",
  tfvars: "hcl",
  hcl: "hcl",
  graphql: "graphql",
  gql: "graphql",
  java: "java",
  gradle: "java",
});

const BASENAME_LANG = Object.freeze({
  dockerfile: "docker",
  containerfile: "docker",
  makefile: "make",
  gnumakefile: "make",
  justfile: "make",
  ".env": "dotenv",
  ".bashrc": "shellscript",
  ".zshrc": "shellscript",
  ".bash_profile": "shellscript",
  ".zprofile": "shellscript",
  ".gitconfig": "ini",
  ".editorconfig": "ini",
  "cargo.lock": "toml",
  "uv.lock": "toml",
  "poetry.lock": "toml",
  "tsconfig.json": "jsonc",
  "jsconfig.json": "jsonc",
});

export function resolveSupportedLang(filePath) {
  const raw = String(filePath || "");
  const name = baseName(raw).toLowerCase();
  if (BASENAME_LANG[name]) return BASENAME_LANG[name];
  if (name.startsWith("dockerfile.") || name.startsWith("containerfile.")) return "docker";
  if (name.startsWith(".env.")) return "dotenv";
  const dot = name.lastIndexOf(".");
  if (dot > 0) {
    const ext = name.slice(dot + 1);
    if (CANONICAL_LANG[ext]) return CANONICAL_LANG[ext];
  }
  if (pierreMod?.getFiletypeFromFileName) {
    try {
      const detected = pierreMod.getFiletypeFromFileName(raw || "file.txt");
      if (detected && CANONICAL_LANG[detected]) return CANONICAL_LANG[detected];
    } catch {
      // Fall back to plain text.
    }
  }
  return "text";
}

function detectColorMode() {
  if (typeof document === "undefined") return "dark";
  return document.documentElement.dataset.colorMode === "light" ? "light" : "dark";
}

// One shared MutationObserver across all mounted viewer panels.
const colorModeListeners = new Set();
let colorModeObserver = null;
let cachedColorMode = detectColorMode();

function subscribeColorMode(listener) {
  colorModeListeners.add(listener);
  if (!colorModeObserver && typeof document !== "undefined" && typeof MutationObserver !== "undefined") {
    cachedColorMode = detectColorMode();
    colorModeObserver = new MutationObserver(() => {
      const next = detectColorMode();
      if (next !== cachedColorMode) {
        cachedColorMode = next;
        for (const fn of colorModeListeners) fn();
      }
    });
    colorModeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-color-mode"],
    });
  }
  return () => {
    colorModeListeners.delete(listener);
    if (colorModeListeners.size === 0 && colorModeObserver) {
      colorModeObserver.disconnect();
      colorModeObserver = null;
    }
  };
}

function getColorModeSnapshot() {
  if (!colorModeObserver) return detectColorMode();
  return cachedColorMode;
}

export function useColorMode(React) {
  return React.useSyncExternalStore(subscribeColorMode, getColorModeSnapshot, () => "dark");
}

const HIGHLIGHT_CHUNK_LINES = 120;
const HIGHLIGHT_PROGRESS_LINES = 600;
const HIGHLIGHT_PROGRESS_MS = 80;
const MAX_HIGHLIGHT_CHARS = 300_000;

const yieldFrame = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Synchronous LRU lookup so recently viewed files paint highlighted on frame 1 without flashing. */
export function getCachedCodeTokens(code, filePath, themeType) {
  if (!code || code.length > MAX_HIGHLIGHT_CHARS) return null;
  const lang = resolveSupportedLang(filePath);
  if (lang === "text") return null;
  const themeName = themeType === "light" ? PIERRE_THEME.light : PIERRE_THEME.dark;
  return getCachedTokensInternal(lang, themeName, code);
}

/**
 * Highlights standalone code lines via Pierre's shared Shiki-JS highlighter.
 * Uses a bounded LRU cache for instant reopens and yields across chunks while
 * carrying `grammarState`, emitting throttled progress updates to avoid render storms.
 */
export async function highlightCodeLines(code, filePath, themeType, { onProgress, isCancelled } = {}) {
  const lang = resolveSupportedLang(filePath);
  if (lang === "text" || !code || code.length > MAX_HIGHLIGHT_CHARS) return null;
  const themeName = themeType === "light" ? PIERRE_THEME.light : PIERRE_THEME.dark;
  const cached = getCachedTokensInternal(lang, themeName, code);
  if (cached) return cached;
  try {
    const { getSharedHighlighter } = await loadPierre();
    if (isCancelled?.()) return null;
    const highlighter = await getSharedHighlighter({
      themes: [themeName],
      langs: [lang],
      preferredHighlighter: "shiki-js",
    });
    if (isCancelled?.()) return null;
    const normalized = code.replace(/\r\n/g, "\n");
    const allLines = normalized.split("\n");
    if (allLines.length <= HIGHLIGHT_CHUNK_LINES) {
      const result = highlighter.codeToTokens(normalized, { lang, theme: themeName });
      putCachedTokens(lang, themeName, code, result.tokens);
      return result.tokens;
    }

    const out = [];
    let grammarState;
    let lastEmitLines = 0;
    let lastEmitAt = typeof performance !== "undefined" ? performance.now() : Date.now();
    for (let start = 0; start < allLines.length; start += HIGHLIGHT_CHUNK_LINES) {
      if (isCancelled?.()) return null;
      const slice = allLines.slice(start, start + HIGHLIGHT_CHUNK_LINES).join("\n");
      const opts = grammarState ? { lang, theme: themeName, grammarState } : { lang, theme: themeName };
      const res = highlighter.codeToTokens(slice, opts);
      for (const lineTokens of res.tokens) out.push(lineTokens);
      grammarState = res.grammarState;
      const hasMore = start + HIGHLIGHT_CHUNK_LINES < allLines.length;
      if (hasMore) {
        const now = typeof performance !== "undefined" ? performance.now() : Date.now();
        if (start === 0 || out.length - lastEmitLines >= HIGHLIGHT_PROGRESS_LINES || now - lastEmitAt >= HIGHLIGHT_PROGRESS_MS) {
          onProgress?.(out.slice());
          lastEmitLines = out.length;
          lastEmitAt = now;
        }
        await yieldFrame();
      }
    }
    if (isCancelled?.()) return null;
    putCachedTokens(lang, themeName, code, out);
    return out;
  } catch {
    return null;
  }
}

/** Extracts selected lines from a FileDiffMetadata for comment context quoting. */
function extractPatchLineText(fileDiff, range) {
  if (!fileDiff || !range) return "";
  const start = Math.min(range.start, range.end ?? range.start);
  const end = Math.max(range.start, range.end ?? range.start);
  const side = range.side || "additions";
  const collected = [];

  for (const hunk of fileDiff.hunks || []) {
    let oldLine = hunk.deletionStart ?? 1;
    let newLine = hunk.additionStart ?? 1;
    for (const content of hunk.hunkContent || []) {
      if (content.type === "context") {
        const count = content.lines ?? 0;
        const lines =
          side === "deletions"
            ? fileDiff.deletionLines || fileDiff.additionLines || []
            : fileDiff.additionLines || fileDiff.deletionLines || [];
        for (let i = 0; i < count; i++) {
          const cur = side === "deletions" ? oldLine : newLine;
          if (cur >= start && cur <= end) {
            const idx = (side === "deletions" ? content.deletionLineIndex : content.additionLineIndex) + i;
            if (lines[idx] !== undefined) collected.push(lines[idx]);
          }
          oldLine++;
          newLine++;
        }
      } else if (content.type === "change") {
        const delCount = content.deletions ?? 0;
        const addCount = content.additions ?? 0;
        for (let i = 0; i < delCount; i++) {
          if (side === "deletions" && oldLine >= start && oldLine <= end) {
            const line = fileDiff.deletionLines?.[content.deletionLineIndex + i];
            if (line !== undefined) collected.push(`- ${line}`);
          }
          oldLine++;
        }
        for (let i = 0; i < addCount; i++) {
          if (side !== "deletions" && newLine >= start && newLine <= end) {
            const line = fileDiff.additionLines?.[content.additionLineIndex + i];
            if (line !== undefined) collected.push(`+ ${line}`);
          }
          newLine++;
        }
      }
    }
  }
  return collected.slice(0, 18).join("\n");
}

function annotationsForFile(list, fileName, multiFile) {
  if (!Array.isArray(list) || list.length === 0) return [];
  if (!multiFile) return list;
  return list.filter((ann) => !ann?.metadata?.filePath || ann.metadata.filePath === fileName);
}

/** React component wrapping @pierre/diffs core FileDiff without bundling React or eagerly loading Pierre on startup. */
export function createPierreDiffView(React) {
  const h = React.createElement;

  function PierreDiffViewInner({ patch, filePath, diffStyle = "unified", onSelectLines, annotations, renderAnnotation }) {
    const containerRef = React.useRef(null);
    const instancesRef = React.useRef([]);
    const annotationsRef = React.useRef(annotations);
    annotationsRef.current = annotations;
    const renderAnnotationRef = React.useRef(renderAnnotation);
    renderAnnotationRef.current = renderAnnotation;
    const onSelectRef = React.useRef(onSelectLines);
    onSelectRef.current = onSelectLines;
    const hasSelectHandler = Boolean(onSelectLines);
    const themeType = useColorMode(React);
    const themeTypeRef = React.useRef(themeType);
    themeTypeRef.current = themeType;
    const diffStyleRef = React.useRef(diffStyle);
    diffStyleRef.current = diffStyle;
    const [failed, setFailed] = React.useState(false);

    React.useEffect(() => {
      setFailed(false);
      const container = containerRef.current;
      if (!container || !patch || !patch.trim()) return undefined;

      let disposed = false;
      const instances = [];
      container.innerHTML = "";

      loadPierre()
        .then(async (mod) => {
          if (disposed || !containerRef.current) return;
          const normalized = ensureGitHeader(patch, filePath || "diff.txt");
          const parsedFiles = mod
            .parsePatchFiles(normalized)
            .flatMap((entry) => entry.files || [])
            .map((file) => ({
              ...file,
              lang: resolveSupportedLang(file.name || filePath),
            }));
          if (parsedFiles.length === 0) return;

          const langs = [...new Set(parsedFiles.map((f) => f.lang || "text"))];
          const missingLangs = langs.filter((l) => !preloadedDiffLangs.has(l));
          if (!preloadedDiffThemes || missingLangs.length > 0) {
            await mod
              .preloadHighlighter({
                themes: [PIERRE_THEME.light, PIERRE_THEME.dark],
                langs: missingLangs.length > 0 ? missingLangs : langs,
                preferredHighlighter: "shiki-js",
              })
              .then(() => {
                preloadedDiffThemes = true;
                for (const l of langs) preloadedDiffLangs.add(l);
              })
              .catch(() => {});
            if (disposed || !containerRef.current) return;
          }

          for (const fileDiff of parsedFiles) {
            const slot = document.createElement("div");
            slot.className = "bwv-pierre-slot";
            container.appendChild(slot);

            const handleSelect = (range) => {
              const callback = onSelectRef.current;
              if (!range || !callback) return;
              const start = Math.min(range.start, range.end ?? range.start);
              const end = Math.max(range.start, range.end ?? range.start);
              const lineRange = end > start ? `L${start}-L${end}` : `L${start}`;
              const quote = extractPatchLineText(fileDiff, range);
              callback({
                filePath: fileDiff.name || filePath || "",
                lineRange,
                start,
                end,
                side: range.side || "additions",
                quote,
              });
            };

            const instance = new mod.FileDiff({
              theme: PIERRE_THEME,
              themeType: themeTypeRef.current,
              diffStyle: diffStyleRef.current,
              overflow: "scroll",
              disableFileHeader: parsedFiles.length === 1,
              enableLineSelection: hasSelectHandler,
              enableGutterUtility: hasSelectHandler,
              onGutterUtilityClick: handleSelect,
              renderAnnotation: (annotation) => renderAnnotationRef.current?.(annotation),
              onLineNumberClick: (info) => {
                if (!onSelectRef.current || !info?.lineNumber) return;
                handleSelect({
                  start: info.lineNumber,
                  end: info.lineNumber,
                  side: info.annotationSide || "additions",
                });
              },
            });
            const targetName = fileDiff.name || filePath || "";
            instance.render({
              fileDiff,
              containerWrapper: slot,
              lineAnnotations: annotationsForFile(annotationsRef.current, targetName, parsedFiles.length > 1),
            });
            instances.push({ instance, fileName: targetName });
          }
          instancesRef.current = instances;
        })
        .catch(() => {
          if (!disposed) setFailed(true);
        });

      return () => {
        disposed = true;
        instancesRef.current = [];
        for (const { instance } of instances) {
          try {
            instance.cleanUp?.();
          } catch {
            // Ignore cleanup errors on unmount.
          }
        }
        if (container) container.innerHTML = "";
      };
    }, [patch, filePath, hasSelectHandler]);

    // Switch unified/split layout in place without re-parsing patches or discarding highlighted ASTs.
    React.useEffect(() => {
      for (const { instance } of instancesRef.current) {
        try {
          if (instance.options?.diffStyle === diffStyle) continue;
          instance.setOptions?.({ ...instance.options, diffStyle });
          instance.rerender?.();
        } catch {
          // Ignore layout updates on disposed diff instances.
        }
      }
    }, [diffStyle]);

    // Switch light/dark theme in place without tearing down or re-highlighting mounted diffs.
    React.useEffect(() => {
      for (const { instance } of instancesRef.current) {
        try {
          instance.setThemeType?.(themeType);
        } catch {
          // Ignore theme updates on disposed diff instances.
        }
      }
    }, [themeType]);

    // Comment annotations follow the comments without re-rendering the diff.
    React.useEffect(() => {
      const multiFile = instancesRef.current.length > 1;
      for (const { instance, fileName } of instancesRef.current) {
        try {
          instance.setLineAnnotations?.(annotationsForFile(annotations, fileName, multiFile));
          instance.rerender?.();
        } catch {
          // Ignore annotation rerender errors on disposed diff instances.
        }
      }
    }, [annotations]);

    if (!patch || !patch.trim()) {
      return h("div", { className: "bwv-empty" }, "No changes to display.");
    }
    if (failed) {
      return h(
        "pre",
        { className: "bwv-raw-diff", tabIndex: 0, role: "region", "aria-label": "Raw diff" },
        patch,
      );
    }
    return h("div", { ref: containerRef, className: "bwv-pierre-host" });
  }

  return React.memo ? React.memo(PierreDiffViewInner) : PierreDiffViewInner;
}
