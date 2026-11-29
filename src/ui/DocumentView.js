import { formatCommentBlock } from "../composer-bridge.js";
import { highlightCodeLines } from "../pierre.js";
import { lineRangeLabel } from "./comments.js";
import { parseJsonContent } from "./StructuredViews.js";

export const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });

const BINARY_KINDS = new Set(["pdf", "image", "video", "audio", "unknown"]);
const HTML_CSP_META =
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:;">';

export function formatBytes(size) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(2)} MB`;
}

export function sanitizeHtmlForSandbox(text) {
  const stripped = text.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/gi, "");
  return `${HTML_CSP_META}\n${stripped}`;
}

export function formatDocumentLabel(fileKind, fileName, parsedJson) {
  if (fileKind === "json" && parsedJson?.format === "jsonl") return "JSONL";
  if (fileKind === "csv" && String(fileName || "").toLowerCase().endsWith(".tsv")) return "TSV";
  return String(fileKind || "file").toUpperCase();
}

/** Posts comments to the conversation's composer (or clipboard); true when delivered. */
export async function sendDocumentComments(
  comments,
  { composerBridge, conversation, host, title, url, filePath, lines },
) {
  const text = comments
    .map((comment) =>
      formatCommentBlock({
        kind: comment.kind === "diff" ? "diff" : "file",
        title,
        url,
        filePath: comment.filePath || filePath,
        lineRange: comment.kind === "lines" || comment.kind === "diff" ? lineRangeLabel(comment.lines) : "",
        quote:
          comment.kind === "lines" && !comment.quote?.exact
            ? lines.slice(comment.lines[0] - 1, comment.lines[1]).join("\n")
            : comment.quote?.exact,
        note: comment.note,
      }),
    )
    .join("\n\n");
  const result = await composerBridge.deliver({
    scope: conversation.scope,
    channelId: conversation.channelId,
    threadRootId: conversation.threadRootId,
    text,
    host,
  });
  return Boolean(result.ok);
}

/** Shared decoding, structured parsing, HTML CSP sanitization, and chunked Shiki highlighting for file & attachment panels. */
export function useDocumentContent(React, { bytes, fileKind, fileName, rawMode, themeType }) {
  const [tokens, setTokens] = React.useState(null);

  const text = React.useMemo(() => {
    if (!bytes || bytes.byteLength === 0 || BINARY_KINDS.has(fileKind)) return "";
    return UTF8_DECODER.decode(bytes);
  }, [bytes, fileKind]);

  const lines = React.useMemo(() => (text ? text.replace(/\r\n/g, "\n").split("\n") : []), [text]);

  const parsedJson = React.useMemo(() => {
    if (!text || fileKind !== "json") {
      return { ok: false, format: "json", data: null, truncated: false, error: "" };
    }
    return parseJsonContent(text, fileName);
  }, [text, fileKind, fileName]);

  const sanitizedHtml = React.useMemo(() => {
    if (!text || fileKind !== "html" || rawMode) return "";
    return sanitizeHtmlForSandbox(text);
  }, [text, fileKind, rawMode]);

  const showsCode = Boolean(text) && (rawMode || fileKind === "code" || (fileKind === "json" && !parsedJson.ok));

  const canToggleRaw =
    Boolean(text) &&
    (fileKind === "markdown" ||
      fileKind === "html" ||
      fileKind === "csv" ||
      fileKind === "diff" ||
      (fileKind === "json" && parsedJson.ok));

  React.useEffect(() => {
    if (!showsCode) {
      setTokens(null);
      return;
    }
    let cancelled = false;
    setTokens(null);
    highlightCodeLines(text, fileName, themeType, {
      isCancelled: () => cancelled,
      onProgress: (partial) => {
        if (!cancelled) setTokens(partial);
      },
    }).then((res) => {
      if (!cancelled) setTokens(res);
    });
    return () => {
      cancelled = true;
    };
  }, [showsCode, text, fileName, themeType]);

  return { text, lines, parsedJson, sanitizedHtml, showsCode, canToggleRaw, tokens };
}

/** Segmented [Preview | Source] control shared by FilePanel and AttachmentPanel. */
export function createViewModeToggle(React) {
  const h = React.createElement;
  return function ViewModeToggle({ rawMode, onChange }) {
    return h(
      "div",
      { className: "bwv-segmented", role: "tablist", "aria-label": "View mode" },
      h(
        "button",
        {
          type: "button",
          role: "tab",
          "aria-selected": !rawMode,
          "data-active": !rawMode ? "true" : "false",
          className: "bwv-seg-btn",
          onClick: () => onChange(false),
        },
        "Preview",
      ),
      h(
        "button",
        {
          type: "button",
          role: "tab",
          "aria-selected": rawMode,
          "data-active": rawMode ? "true" : "false",
          className: "bwv-seg-btn",
          onClick: () => onChange(true),
        },
        "Source",
      ),
    );
  };
}
