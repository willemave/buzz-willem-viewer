import { baseName, ensureGitHeader } from "./targets.js";

const PIERRE_THEME = Object.freeze({ light: "pierre-light", dark: "pierre-dark" });
const MAX_TOKEN_CACHE_ENTRIES = 8;
const MAX_TOKEN_CACHE_CHARS = 300_000;
const MAX_TOKEN_CACHE_TOKENS = 40_000;
const HIGHLIGHT_CHUNK_LINES = 120;
const HIGHLIGHT_PROGRESS_LINES = 600;
const HIGHLIGHT_PROGRESS_MS = 80;
const MAX_HIGHLIGHT_CHARS = 300_000;

let pierreMod = null;
let pierreModPromise = null;
const preloadedDiffLangs = new Set();
let preloadedDiffThemes = false;

const tokenCache = new Map(); // cacheKey -> { code, tokens, chars, tokenCount }
let tokenCacheChars = 0;
let tokenCacheTokens = 0;

function slimTokenLines(lines) {
  let tokenCount = 0;
  const slim = new Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const src = lines[i];
    const dst = new Array(src.length);
    for (let j = 0; j < src.length; j++) {
      const tok = src[j];
      dst[j] = tok.color ? { content: tok.content, color: tok.color } : { content: tok.content };
    }
    tokenCount += dst.length;
    slim[i] = dst;
  }
  return { slim, tokenCount };
}

function tokenCacheKey(lang, themeName, code) {
  return `${lang}\0${themeName}\0${code.length}\0${code.slice(0, 64)}\0${code.slice(-64)}`;
}

function getCachedTokensInternal(lang, themeName, code) {
  const key = tokenCacheKey(lang, themeName, code);
  const hit = tokenCache.get(key);
  if (!hit || hit.code !== code) return null;
  tokenCache.delete(key);
  tokenCache.set(key, hit);
  return hit.tokens;
}

function putCachedTokens(lang, themeName, code, tokens, tokenCount) {
  const chars = code.length;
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

/** Lazy-loads @pierre/diffs on first diff/code highlight so startup skips eager module eval. */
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

// Maps every supported filetype/extension to the exact canonical Shiki grammar ID registered by build.mjs.
const CANONICAL_LANG = Object.create(null);
for (const [lang, aliases] of [
  ["tsx", "tsx ts mts cts typescript javascript js jsx mjs cjs"],
  ["json", "json jsonl ndjson geojson har sarif webmanifest"],
  ["jsonc", "jsonc json5"],
  ["css", "css scss less"],
  ["html", "html htm xhtml svelte vue astro"],
  ["xml", "xml svg plist xsl xslt csproj xcscheme storyboard xib xaml"],
  ["python", "python py pyi pyw bzl star bazel"],
  ["rust", "rust rs"],
  ["go", "go"],
  ["shellscript", "shellscript shell sh bash zsh fish"],
  ["yaml", "yaml yml"],
  ["toml", "toml lock"],
  ["sql", "sql ddl dml psql"],
  ["diff", "diff patch"],
  ["swift", "swift"],
  ["docker", "docker dockerfile"],
  ["make", "make mk mak makefile"],
  ["ini", "ini cfg conf properties xcconfig"],
  ["dotenv", "dotenv env"],
  ["log", "log"],
  ["proto", "proto"],
  ["prisma", "prisma"],
  ["kotlin", "kotlin kt kts"],
  ["hcl", "hcl tf tfvars"],
  ["graphql", "graphql gql"],
  ["java", "java gradle"],
]) {
  for (const alias of aliases.split(" ")) CANONICAL_LANG[alias] = lang;
}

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
  return typeof document !== "undefined" && document.documentElement.dataset.colorMode === "light" ? "light" : "dark";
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
    colorModeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-color-mode"] });
  }
  return () => {
    colorModeListeners.delete(listener);
    if (colorModeListeners.size === 0 && colorModeObserver) {
      colorModeObserver.disconnect();
      colorModeObserver = null;
    }
  };
}

export function useColorMode(React) {
  return React.useSyncExternalStore(
    subscribeColorMode,
    () => (colorModeObserver ? cachedColorMode : detectColorMode()),
    () => "dark",
  );
}

const yieldFrame = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Synchronous LRU lookup so recently viewed files paint highlighted on frame 1 without flashing. */
export function getCachedCodeTokens(code, filePath, themeType) {
  if (!code || code.length > MAX_HIGHLIGHT_CHARS) return null;
  const lang = resolveSupportedLang(filePath);
  if (lang === "text") return null;
  return getCachedTokensInternal(lang, themeType === "light" ? PIERRE_THEME.light : PIERRE_THEME.dark, code);
}

/** Highlights standalone code lines via Pierre's shared Shiki-JS highlighter with bounded LRU caching. */
export async function highlightCodeLines(code, filePath, themeType, { onProgress, isCancelled } = {}) {
  const lang = resolveSupportedLang(filePath);
  if (lang === "text" || !code || code.length > MAX_HIGHLIGHT_CHARS) return null;
  const themeName = themeType === "light" ? PIERRE_THEME.light : PIERRE_THEME.dark;
  const cached = getCachedTokensInternal(lang, themeName, code);
  if (cached) return cached;
  try {
    const { getSharedHighlighter } = await loadPierre();
    if (isCancelled?.()) return null;
    const highlighter = await getSharedHighlighter({ themes: [themeName], langs: [lang], preferredHighlighter: "shiki-js" });
    if (isCancelled?.()) return null;
    const normalized = code.replace(/\r\n/g, "\n");
    const allLines = normalized.split("\n");
    if (allLines.length <= HIGHLIGHT_CHUNK_LINES) {
      const { slim, tokenCount } = slimTokenLines(highlighter.codeToTokens(normalized, { lang, theme: themeName }).tokens);
      putCachedTokens(lang, themeName, code, slim, tokenCount);
      return slim;
    }

    const out = [];
    let totalTokens = 0;
    let grammarState;
    let lastEmitLines = 0;
    let lastEmitAt = typeof performance !== "undefined" ? performance.now() : Date.now();
    for (let start = 0; start < allLines.length; start += HIGHLIGHT_CHUNK_LINES) {
      if (isCancelled?.()) return null;
      const slice = allLines.slice(start, start + HIGHLIGHT_CHUNK_LINES).join("\n");
      const res = highlighter.codeToTokens(slice, grammarState ? { lang, theme: themeName, grammarState } : { lang, theme: themeName });
      const { slim, tokenCount } = slimTokenLines(res.tokens);
      for (const lineTokens of slim) out.push(lineTokens);
      totalTokens += tokenCount;
      grammarState = res.grammarState;
      if (start + HIGHLIGHT_CHUNK_LINES < allLines.length) {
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
    putCachedTokens(lang, themeName, code, out, totalTokens);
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
  const isDel = (range.side || "additions") === "deletions";
  const collected = [];

  for (const hunk of fileDiff.hunks || []) {
    let oldLine = hunk.deletionStart ?? 1;
    let newLine = hunk.additionStart ?? 1;
    for (const c of hunk.hunkContent || []) {
      if (c.type === "context") {
        const count = c.lines ?? 0;
        const lines = isDel ? fileDiff.deletionLines || fileDiff.additionLines || [] : fileDiff.additionLines || fileDiff.deletionLines || [];
        for (let i = 0; i < count; i++, oldLine++, newLine++) {
          const cur = isDel ? oldLine : newLine;
          if (cur >= start && cur <= end) {
            const line = lines[(isDel ? c.deletionLineIndex : c.additionLineIndex) + i];
            if (line !== undefined) collected.push(line);
          }
        }
      } else if (c.type === "change") {
        for (let i = 0; i < (c.deletions ?? 0); i++, oldLine++) {
          if (isDel && oldLine >= start && oldLine <= end) {
            const line = fileDiff.deletionLines?.[c.deletionLineIndex + i];
            if (line !== undefined) collected.push(`- ${line}`);
          }
        }
        for (let i = 0; i < (c.additions ?? 0); i++, newLine++) {
          if (!isDel && newLine >= start && newLine <= end) {
            const line = fileDiff.additionLines?.[c.additionLineIndex + i];
            if (line !== undefined) collected.push(`+ ${line}`);
          }
        }
      }
    }
  }
  return collected.slice(0, 18).join("\n");
}

function annotationsForFile(list, fileName, multiFile) {
  if (!Array.isArray(list) || list.length === 0) return [];
  return multiFile ? list.filter((ann) => !ann?.metadata?.filePath || ann.metadata.filePath === fileName) : list;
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
          const parsedFiles = mod
            .parsePatchFiles(ensureGitHeader(patch, filePath || "diff.txt"))
            .flatMap((entry) => entry.files || [])
            .map((file) => ({ ...file, lang: resolveSupportedLang(file.name || filePath) }));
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
            const targetName = fileDiff.name || filePath || "";
            const handleSelect = (range) => {
              const callback = onSelectRef.current;
              if (!range || !callback) return;
              const start = Math.min(range.start, range.end ?? range.start);
              const end = Math.max(range.start, range.end ?? range.start);
              callback({
                filePath: targetName,
                lineRange: end > start ? `L${start}-L${end}` : `L${start}`,
                start,
                end,
                side: range.side || "additions",
                quote: extractPatchLineText(fileDiff, range),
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
                if (onSelectRef.current && info?.lineNumber) {
                  handleSelect({ start: info.lineNumber, end: info.lineNumber, side: info.annotationSide || "additions" });
                }
              },
            });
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
          } catch {}
        }
        if (container) container.innerHTML = "";
      };
    }, [patch, filePath, hasSelectHandler]);

    React.useEffect(() => {
      for (const { instance } of instancesRef.current) {
        try {
          if (instance.options?.diffStyle === diffStyle) continue;
          instance.setOptions?.({ ...instance.options, diffStyle });
          instance.rerender?.();
        } catch {}
      }
    }, [diffStyle]);

    React.useEffect(() => {
      for (const { instance } of instancesRef.current) {
        try {
          instance.setThemeType?.(themeType);
        } catch {}
      }
    }, [themeType]);

    React.useEffect(() => {
      const multiFile = instancesRef.current.length > 1;
      for (const { instance, fileName } of instancesRef.current) {
        try {
          instance.setLineAnnotations?.(annotationsForFile(annotations, fileName, multiFile));
          instance.rerender?.();
        } catch {}
      }
    }, [annotations]);

    if (!patch || !patch.trim()) return h("div", { className: "bwv-empty" }, "No changes to display.");
    if (failed) {
      return h("pre", { className: "bwv-raw-diff", tabIndex: 0, role: "region", "aria-label": "Raw diff" }, patch);
    }
    return h("div", { ref: containerRef, className: "bwv-pierre-host" });
  }

  return React.memo ? React.memo(PierreDiffViewInner) : PierreDiffViewInner;
}
