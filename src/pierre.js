import {
  FileDiff,
  getFiletypeFromFileName,
  getSharedHighlighter,
  parsePatchFiles,
  preloadHighlighter,
} from "@pierre/diffs";
import { ensureGitHeader } from "./targets.js";

const PIERRE_THEME = Object.freeze({
  light: "pierre-light",
  dark: "pierre-dark",
});

const SUPPORTED_LANGS = new Set([
  "tsx",
  "typescript",
  "ts",
  "javascript",
  "js",
  "jsx",
  "json",
  "jsonl",
  "css",
  "scss",
  "html",
  "xml",
  "python",
  "py",
  "rust",
  "rs",
  "go",
  "zsh",
  "bash",
  "sh",
  "shellscript",
  "yaml",
  "yml",
  "toml",
  "sql",
  "diff",
  "patch",
  "swift",
]);

export function resolveSupportedLang(filePath) {
  try {
    const detected = getFiletypeFromFileName(filePath || "file.txt");
    if (detected && SUPPORTED_LANGS.has(detected)) return detected;
  } catch {
    // Fall back to extension check.
  }
  const ext = String(filePath || "")
    .split(".")
    .pop()
    ?.toLowerCase();
  if (ext && SUPPORTED_LANGS.has(ext)) return ext;
  return "text";
}

export function detectColorMode() {
  if (typeof document === "undefined") return "dark";
  return document.documentElement.dataset.colorMode === "light" ? "light" : "dark";
}

export function useColorMode(React) {
  const [mode, setMode] = React.useState(detectColorMode);
  React.useEffect(() => {
    if (typeof document === "undefined") return;
    const root = document.documentElement;
    const obs = new MutationObserver(() => setMode(detectColorMode()));
    obs.observe(root, { attributes: true, attributeFilter: ["data-color-mode"] });
    return () => obs.disconnect();
  }, []);
  return mode;
}

/** Highlights standalone code lines via Pierre's shared Shiki-JS highlighter. */
export async function highlightCodeLines(code, filePath, themeType) {
  const lang = resolveSupportedLang(filePath);
  if (lang === "text" || code.length > 120_000) return null;
  try {
    const highlighter = await getSharedHighlighter({
      themes: [PIERRE_THEME.light, PIERRE_THEME.dark],
      langs: [lang],
      preferredHighlighter: "shiki-js",
    });
    const themeName = themeType === "light" ? PIERRE_THEME.light : PIERRE_THEME.dark;
    const result = highlighter.codeToTokens(code, { lang, theme: themeName });
    return result.tokens;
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

/** React component wrapping @pierre/diffs core FileDiff without bundling React. */
export function createPierreDiffView(React) {
  const h = React.createElement;

  return function PierreDiffView({ patch, filePath, diffStyle = "unified", onSelectLines }) {
    const containerRef = React.useRef(null);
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
                if (!range || !onSelectLines) return;
                const start = Math.min(range.start, range.end ?? range.start);
                const end = Math.max(range.start, range.end ?? range.start);
                const lineRange = end > start ? `L${start}-L${end}` : `L${start}`;
                const quote = extractPatchLineText(fileDiff, range);
                onSelectLines({
                  filePath: fileDiff.name || filePath || "",
                  lineRange,
                  quote,
                });
              };

              const instance = new FileDiff({
                theme: PIERRE_THEME,
                themeType,
                diffStyle,
                overflow: "scroll",
                disableFileHeader: parsedFiles.length === 1,
                enableLineSelection: Boolean(onSelectLines),
                enableGutterUtility: Boolean(onSelectLines),
                onGutterUtilityClick: handleSelect,
                onLineNumberClick: (info) => {
                  if (!onSelectLines || !info?.lineNumber) return;
                  handleSelect({
                    start: info.lineNumber,
                    end: info.lineNumber,
                    side: info.annotationSide || "additions",
                  });
                },
              });
              instance.render({ fileDiff, containerWrapper: slot });
              instances.push(instance);
            }
          } catch {
            if (!disposed) setFailed(true);
          }
        });

      return () => {
        disposed = true;
        for (const inst of instances) {
          try {
            inst.cleanUp?.();
          } catch {
            // Ignore cleanup errors on unmount.
          }
        }
        if (container) container.innerHTML = "";
      };
    }, [parsedFiles, diffStyle, themeType, filePath, onSelectLines]);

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
  };
}
