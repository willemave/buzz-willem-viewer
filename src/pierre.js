import {
  disposeHighlighter,
  FileDiff,
  getFiletypeFromFileName,
  getSharedHighlighter,
  parsePatchFiles,
  preloadHighlighter,
} from "@pierre/diffs";
import { ensureGitHeader } from "./targets.js";

export { disposeHighlighter };

const PIERRE_THEME = Object.freeze({
  light: "pierre-light",
  dark: "pierre-dark",
});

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
  jsonc: "json",
  jsonl: "json",
  ndjson: "json",
  geojson: "json",
  css: "css",
  scss: "css",
  less: "css",
  html: "html",
  htm: "html",
  xml: "html",
  svg: "html",
  python: "python",
  py: "python",
  rust: "rust",
  rs: "rust",
  go: "go",
  shellscript: "shellscript",
  shell: "shellscript",
  sh: "shellscript",
  bash: "shellscript",
  zsh: "shellscript",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  sql: "sql",
  diff: "diff",
  patch: "diff",
  swift: "swift",
});

export function resolveSupportedLang(filePath) {
  const ext = String(filePath || "")
    .split(".")
    .pop()
    ?.toLowerCase();
  if (ext && CANONICAL_LANG[ext]) return CANONICAL_LANG[ext];
  try {
    const detected = getFiletypeFromFileName(filePath || "file.txt");
    if (detected && CANONICAL_LANG[detected]) return CANONICAL_LANG[detected];
  } catch {
    // Fall back to plain text.
  }
  return "text";
}

export function detectColorMode() {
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

const yieldFrame = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Highlights standalone code lines via Pierre's shared Shiki-JS highlighter.
 * Large files are tokenized in chunks while carrying `grammarState` across chunks
 * so first paint and scrolling stay responsive without breaking multiline tokens.
 */
export async function highlightCodeLines(code, filePath, themeType, { onProgress, isCancelled } = {}) {
  const lang = resolveSupportedLang(filePath);
  if (lang === "text" || code.length > 120_000) return null;
  try {
    const highlighter = await getSharedHighlighter({
      themes: [PIERRE_THEME.light, PIERRE_THEME.dark],
      langs: [lang],
      preferredHighlighter: "shiki-js",
    });
    if (isCancelled?.()) return null;
    const themeName = themeType === "light" ? PIERRE_THEME.light : PIERRE_THEME.dark;
    const normalized = code.replace(/\r\n/g, "\n");
    const allLines = normalized.split("\n");
    if (allLines.length <= HIGHLIGHT_CHUNK_LINES) {
      const result = highlighter.codeToTokens(normalized, { lang, theme: themeName });
      return result.tokens;
    }

    const out = [];
    let grammarState;
    for (let start = 0; start < allLines.length; start += HIGHLIGHT_CHUNK_LINES) {
      if (isCancelled?.()) return null;
      const slice = allLines.slice(start, start + HIGHLIGHT_CHUNK_LINES).join("\n");
      const opts = grammarState ? { lang, theme: themeName, grammarState } : { lang, theme: themeName };
      const res = highlighter.codeToTokens(slice, opts);
      for (const lineTokens of res.tokens) out.push(lineTokens);
      grammarState = res.grammarState;
      if (start + HIGHLIGHT_CHUNK_LINES < allLines.length) {
        onProgress?.(out.slice());
        await yieldFrame();
      }
    }
    return isCancelled?.() ? null : out;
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

/** React component wrapping @pierre/diffs core FileDiff without bundling React. */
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
    const [failed, setFailed] = React.useState(false);

    const parsedFiles = React.useMemo(() => {
      if (!patch || !patch.trim()) return [];
      try {
        const normalized = ensureGitHeader(patch, filePath || "diff.txt");
        const parsed = parsePatchFiles(normalized).flatMap((entry) => entry.files || []);
        return parsed.map((file) => ({
          ...file,
          lang: resolveSupportedLang(file.name || filePath),
        }));
      } catch {
        return null;
      }
    }, [patch, filePath]);

    React.useEffect(() => {
      setFailed(false);
      const container = containerRef.current;
      if (!container || !parsedFiles || parsedFiles.length === 0) return;

      let disposed = false;
      const instances = [];
      container.innerHTML = "";

      const langs = [...new Set(parsedFiles.map((f) => f.lang || "text"))];
      preloadHighlighter({
        themes: [PIERRE_THEME.light, PIERRE_THEME.dark],
        langs,
        preferredHighlighter: "shiki-js",
      })
        .catch(() => {})
        .then(() => {
          if (disposed || !containerRef.current) return;
          try {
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

              const instance = new FileDiff({
                theme: PIERRE_THEME,
                themeType,
                diffStyle,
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
          } catch {
            if (!disposed) setFailed(true);
          }
        });

      instancesRef.current = instances;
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
    }, [parsedFiles, diffStyle, themeType, filePath, hasSelectHandler]);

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
    if (parsedFiles === null || failed) {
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
