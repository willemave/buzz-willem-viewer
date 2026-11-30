import { formatCommentBlock, writeClipboard } from "../composer-bridge.js";
import { createPdfViewer } from "../pdf-viewer.js";
import { createPierreDiffView, getCachedCodeTokens, highlightCodeLines, useColorMode } from "../pierre.js";
import { mimeForPath } from "../targets.js";
import { createCodeView } from "./CodeView.js";
import {
  commentedLines,
  createCommentKit,
  diffAnnotations,
  lineRangeLabel,
  renderDiffAnnotation,
  useComments,
} from "./comments.js";
import { createIcons } from "./icons.js";
import {
  createArchiveView,
  createDocxView,
  createImageStage,
  createKvView,
  createLogView,
  createNotebookView,
  createXlsxView,
  parseXmlToTree,
} from "./RichViews.js";
import { createCsvView, createJsonViewer, parseJsonContent } from "./StructuredViews.js";

export const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });

const BINARY_KINDS = new Set(["pdf", "image", "video", "audio", "archive", "docx", "xlsx", "unknown"]);
const HTML_CSP_META =
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:;">';

export function formatBytes(size) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(2)} MB`;
}

export function sanitizeHtmlForSandbox(text) {
  const raw = String(text || "");
  if (typeof DOMParser !== "undefined") {
    try {
      const doc = new DOMParser().parseFromString(raw, "text/html");
      for (const meta of Array.from(doc.querySelectorAll("meta[http-equiv]"))) {
        if ((meta.getAttribute("http-equiv") || "").trim().toLowerCase() === "refresh") {
          meta.remove();
        }
      }
      for (const base of Array.from(doc.querySelectorAll("base"))) {
        base.remove();
      }
      const head = doc.head || doc.documentElement.insertBefore(doc.createElement("head"), doc.documentElement.firstChild);
      const csp = doc.createElement("meta");
      csp.setAttribute("http-equiv", "Content-Security-Policy");
      csp.setAttribute("content", "default-src 'none'; style-src 'unsafe-inline'; img-src data:;");
      head.insertBefore(csp, head.firstChild);
      return `<!DOCTYPE html>\n${doc.documentElement.outerHTML}`;
    } catch {
      // Fall back to string sanitization below.
    }
  }
  const stripped = raw
    .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?[^"'>]*refresh[^"'>]*["']?[^>]*>/gi, "")
    .replace(/<base\b[^>]*>/gi, "");
  return `<!DOCTYPE html>\n${HTML_CSP_META}\n${stripped}`;
}

export function formatDocumentLabel(fileKind, fileName, parsedJson) {
  if (fileKind === "json" && parsedJson?.format === "jsonl") return "JSONL";
  if (fileKind === "csv" && String(fileName || "").toLowerCase().endsWith(".tsv")) return "TSV";
  if (fileKind === "kv") return /(?:^|\/)\.env(?:\.|$)|\.env$/i.test(fileName || "") ? "ENV" : "CONFIG";
  if (fileKind === "notebook") return "NOTEBOOK";
  return String(fileKind || "file").toUpperCase();
}

/** Posts comments to the conversation's composer (or clipboard); true when delivered. */
export async function sendDocumentComments(
  comments,
  { composerBridge, conversation, host, title, url, buildUrl, filePath, getLines },
) {
  const lines = typeof getLines === "function" ? getLines() : [];
  const text = comments
    .map((comment) => {
      const targetUrl = typeof buildUrl === "function" ? buildUrl(comment) : url;
      return formatCommentBlock({
        kind: comment.kind === "diff" ? "diff" : "file",
        title,
        url: targetUrl,
        filePath: comment.filePath || filePath,
        lineRange: comment.kind === "lines" || comment.kind === "diff" ? lineRangeLabel(comment.lines) : "",
        quote:
          comment.kind === "lines" && !comment.quote?.exact
            ? lines.slice(comment.lines[0] - 1, comment.lines[1]).join("\n")
            : comment.quote?.exact,
        note: comment.note,
      });
    })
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

/** Shared decoding, structured parsing, HTML CSP sanitization, and cached/chunked Shiki highlighting. */
export function useDocumentContent(React, { bytes, fileKind, fileName, rawMode, themeType }) {
  const [asyncTokens, setAsyncTokens] = React.useState(null);

  const text = React.useMemo(() => {
    if (!bytes || bytes.byteLength === 0 || BINARY_KINDS.has(fileKind)) return "";
    return UTF8_DECODER.decode(bytes);
  }, [bytes, fileKind]);

  const parsedJson = React.useMemo(() => {
    if (!text || fileKind !== "json") {
      return { ok: false, format: "json", data: null, truncated: false, error: "" };
    }
    return parseJsonContent(text, fileName);
  }, [text, fileKind, fileName]);

  const parsedXml = React.useMemo(() => {
    if (!text || fileKind !== "xml") return { ok: false, data: null };
    return parseXmlToTree(text);
  }, [text, fileKind]);

  const sanitizedHtml = React.useMemo(() => {
    if (!text || fileKind !== "html" || rawMode) return "";
    return sanitizeHtmlForSandbox(text);
  }, [text, fileKind, rawMode]);

  const showsCode =
    Boolean(text) &&
    (rawMode ||
      fileKind === "code" ||
      (fileKind === "json" && !parsedJson.ok) ||
      (fileKind === "xml" && !parsedXml.ok));

  // Only split lines when CodeView actually needs them (lazy for Markdown/JSON/CSV/HTML preview).
  const lines = React.useMemo(
    () => (showsCode && text ? text.replace(/\r\n/g, "\n").split("\n") : []),
    [showsCode, text],
  );

  const cachedTokens = React.useMemo(
    () => (showsCode ? getCachedCodeTokens(text, fileName, themeType) : null),
    [showsCode, text, fileName, themeType],
  );

  const canToggleRaw =
    Boolean(text) &&
    (fileKind === "markdown" ||
      fileKind === "html" ||
      fileKind === "csv" ||
      fileKind === "diff" ||
      fileKind === "svg" ||
      fileKind === "notebook" ||
      fileKind === "log" ||
      fileKind === "kv" ||
      (fileKind === "xml" && parsedXml.ok) ||
      (fileKind === "json" && parsedJson.ok));

  React.useEffect(() => {
    if (!showsCode || cachedTokens) {
      setAsyncTokens(null);
      return;
    }
    let cancelled = false;
    setAsyncTokens(null);
    highlightCodeLines(text, fileName, themeType, {
      isCancelled: () => cancelled,
      onProgress: (partial) => {
        if (!cancelled) setAsyncTokens(partial);
      },
    }).then((res) => {
      if (!cancelled) setAsyncTokens(res);
    });
    return () => {
      cancelled = true;
    };
  }, [showsCode, cachedTokens, text, fileName, themeType]);

  const tokens = cachedTokens || asyncTokens;

  return { text, lines, parsedJson, parsedXml, sanitizedHtml, showsCode, canToggleRaw, tokens };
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

/**
 * Unified document presentation stage shared by FilePanel (local files) and AttachmentPanel (chat attachments).
 * Owns format dispatch across all 15 supported file kinds, Preview/Source toggle, and inline comments.
 */
export function createDocumentStage(React, deps) {
  const h = React.createElement;
  const icons = deps.icons || createIcons(React);
  const PdfViewer = createPdfViewer(React);
  const CodeView = createCodeView(React, icons);
  const { CommentSurface, CommentSummary } = createCommentKit(React);
  const JsonViewer = createJsonViewer(React, icons);
  const CsvView = createCsvView(React, icons);
  const PierreDiffView = createPierreDiffView(React);
  const ViewModeToggle = createViewModeToggle(React);
  const ImageStage = createImageStage(React);
  const LogView = createLogView(React, icons);
  const KvView = createKvView(React, icons);
  const NotebookView = createNotebookView(React, { ctx: deps.ctx });
  const ArchiveView = createArchiveView(React, icons);
  const DocxView = createDocxView(React);
  const XlsxView = createXlsxView(React, { CsvView });

  return function DocumentStage({
    title,
    titleTooltip,
    subtitle,
    subtitleTooltip,
    fileName,
    fileKind,
    bytes,
    declaredSize = 0,
    loading = false,
    loadingLabel,
    error = "",
    emptyLabel = "Empty file.",
    overrideBody = null,
    headerLeadingActions = null,
    headerTrailingActions = null,
    bannerError = "",
    commentKey,
    commentTitle,
    commentFilePath,
    buildCommentUrl,
    anchorLine,
    anchorEndLine,
    openLink,
    unknownFallback = null,
    conversation,
    host,
  }) {
    const { ctx, composerBridge } = deps;
    const themeType = useColorMode(React);
    const [rawMode, setRawMode] = React.useState(false);
    const [findOpen, setFindOpen] = React.useState(false);
    const [copiedText, setCopiedText] = React.useState(false);
    const copyTimerRef = React.useRef(null);
    const [mediaBlobUrl, setMediaBlobUrl] = React.useState("");

    React.useEffect(() => {
      setRawMode(false);
      setFindOpen(false);
      setCopiedText(false);
    }, [commentKey]);

    React.useEffect(
      () => () => {
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      },
      [],
    );

    const needsMediaBlob =
      Boolean(bytes && bytes.byteLength > 0) &&
      (fileKind === "image" || fileKind === "svg" || fileKind === "video" || fileKind === "audio");

    React.useEffect(() => {
      if (!needsMediaBlob) {
        setMediaBlobUrl("");
        return undefined;
      }
      const url = URL.createObjectURL(new Blob([bytes], { type: mimeForPath(fileName) }));
      setMediaBlobUrl(url);
      return () => URL.revokeObjectURL(url);
    }, [bytes, fileName, needsMediaBlob]);

    const { text, lines, parsedJson, parsedXml, sanitizedHtml, showsCode, canToggleRaw, tokens } =
      useDocumentContent(React, {
        bytes,
        fileKind,
        fileName,
        rawMode,
        themeType,
      });

    const { store: commentStore, comments, activeId } = useComments(React, commentKey);
    const handleSelectCodeLines = React.useCallback(
      (start, end) => commentStore.add({ kind: "lines", lines: [start, end] }),
      [commentStore],
    );
    const handleSelectDiffRange = React.useCallback(
      (sel) =>
        commentStore.add({
          kind: "diff",
          filePath: sel.filePath,
          side: sel.side,
          lines: [sel.start, sel.end],
          quote: { exact: sel.quote },
        }),
      [commentStore],
    );
    const diffLineAnnotations = React.useMemo(
      () => (fileKind === "diff" ? diffAnnotations(comments, activeId) : undefined),
      [fileKind, comments, activeId],
    );
    const renderAttachmentDiffAnnotation = React.useCallback(
      (annotation) => renderDiffAnnotation(annotation, (id) => commentStore.setActive(id)),
      [commentStore],
    );

    const hasBytes = Boolean(bytes && bytes.byteLength > 0);
    const contentReady = !overrideBody && !loading && !error && hasBytes;
    const commentMode = !contentReady
      ? null
      : showsCode
        ? "lines"
        : fileKind === "diff"
          ? "diff"
          : ["markdown", "json", "csv", "pdf", "notebook", "log", "xml", "kv", "docx", "xlsx"].includes(fileKind)
            ? "text"
            : null;

    const sendComments = (list) =>
      sendDocumentComments(list, {
        composerBridge,
        conversation,
        host,
        title: commentTitle || title,
        buildUrl: buildCommentUrl,
        filePath: commentFilePath || fileName,
        getLines: () => (lines.length > 0 ? lines : text ? text.replace(/\r\n/g, "\n").split("\n") : []),
      });

    const handleCopyText = React.useCallback(async () => {
      if (!text) return;
      if (await writeClipboard(host, text)) {
        setCopiedText(true);
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => {
          copyTimerRef.current = null;
          setCopiedText(false);
        }, 1600);
      }
    }, [host, text]);

    const commentedMap = React.useMemo(() => commentedLines(comments, activeId), [comments, activeId]);

    const renderCodeView = () =>
      h(CodeView, {
        lines,
        tokens,
        anchorLine,
        anchorEndLine,
        onSelectLines: handleSelectCodeLines,
        commented: commentedMap,
        findOpen,
        onFindOpenChange: setFindOpen,
      });

    const renderBody = () => {
      if (overrideBody) return overrideBody;
      if (loading) return h("div", { className: "bwv-empty" }, loadingLabel || `Loading ${title}…`);
      if (error) return h("div", { className: "bwv-error", role: "alert" }, error);
      if (!hasBytes) return h("div", { className: "bwv-empty" }, emptyLabel);
      if (rawMode && text) return renderCodeView();

      if (fileKind === "markdown") {
        const HostMarkdown = ctx.conversation?.ui?.Markdown;
        return h(
          "div",
          { className: "bwv-scroll" },
          HostMarkdown
            ? h(HostMarkdown, { content: text, scale: "document", openLink })
            : h("pre", { className: "bwv-raw-diff" }, text),
        );
      }
      if (fileKind === "pdf") return h(PdfViewer, { bytes, fileName });
      if (fileKind === "html") {
        return h("iframe", {
          className: "bwv-iframe",
          sandbox: "",
          srcDoc: sanitizedHtml,
          title: fileName,
        });
      }
      if (fileKind === "json") {
        return parsedJson.ok
          ? h(JsonViewer, {
              data: parsedJson.data,
              format: parsedJson.format,
              truncated: Boolean(parsedJson.truncated),
              host,
            })
          : renderCodeView();
      }
      if (fileKind === "xml") {
        return parsedXml.ok
          ? h(JsonViewer, { data: parsedXml.data, format: "json", truncated: false, host })
          : renderCodeView();
      }
      if (fileKind === "csv") {
        const delimiter = fileName.toLowerCase().endsWith(".tsv") ? "\t" : ",";
        return h(CsvView, { text, delimiter });
      }
      if (fileKind === "svg" || fileKind === "image") {
        return h(ImageStage, { blobUrl: mediaBlobUrl, alt: fileName });
      }
      if (fileKind === "video") {
        return h("div", { className: "bwv-media-stage" }, h("video", { src: mediaBlobUrl, controls: true }));
      }
      if (fileKind === "audio") {
        return h("div", { className: "bwv-media-stage" }, h("audio", { src: mediaBlobUrl, controls: true }));
      }
      if (fileKind === "notebook") return h(NotebookView, { text, openLink });
      if (fileKind === "log") return h(LogView, { text });
      if (fileKind === "kv") return h(KvView, { text, fileName });
      if (fileKind === "archive") return h(ArchiveView, { bytes, fileName });
      if (fileKind === "docx") return h(DocxView, { bytes, fileName });
      if (fileKind === "xlsx") return h(XlsxView, { bytes, fileName });
      if (fileKind === "diff") {
        return h(
          "div",
          { className: "bwv-scroll bwv-scroll-flush" },
          h(PierreDiffView, {
            patch: text,
            filePath: fileName,
            diffStyle: "unified",
            onSelectLines: handleSelectDiffRange,
            annotations: diffLineAnnotations,
            renderAnnotation: renderAttachmentDiffAnnotation,
          }),
        );
      }
      if (fileKind === "code") return renderCodeView();
      if (unknownFallback) return unknownFallback;
      return renderCodeView();
    };

    const byteLength = bytes ? bytes.byteLength : declaredSize;
    const formatLabel = formatDocumentLabel(fileKind, fileName, parsedJson);
    const metaLabel = byteLength > 0 ? `${formatLabel} · ${formatBytes(byteLength)}` : formatLabel;

    return h(
      "div",
      { className: "bwv-panel" },
      h(
        "div",
        { className: "bwv-header" },
        h(
          "div",
          { className: "bwv-header-title" },
          h("span", { className: "bwv-title", title: titleTooltip || title }, title),
          h("span", { className: "bwv-meta" }, metaLabel),
          subtitle ? h("span", { className: "bwv-path", title: subtitleTooltip || subtitle }, subtitle) : null,
        ),
        h(
          "div",
          { className: "bwv-header-actions" },
          headerLeadingActions,
          contentReady && showsCode
            ? h(
                "button",
                {
                  type: "button",
                  className: `bwv-btn bwv-btn-icon ${findOpen ? "bwv-btn-active" : ""}`,
                  title: "Find in file (⌘F)",
                  "aria-label": "Find in file",
                  onClick: () => setFindOpen((v) => !v),
                },
                icons.search(),
              )
            : null,
          contentReady && text
            ? h(
                "button",
                {
                  type: "button",
                  className: `bwv-btn bwv-btn-icon ${copiedText ? "bwv-btn-success" : ""}`,
                  title: copiedText ? "Copied" : "Copy file contents",
                  "aria-label": "Copy file contents",
                  onClick: () => void handleCopyText(),
                },
                copiedText ? icons.check() : icons.copy(),
              )
            : null,
          canToggleRaw ? h(ViewModeToggle, { rawMode, onChange: setRawMode }) : null,
          (canToggleRaw || (contentReady && text)) && headerTrailingActions
            ? h("span", { className: "bwv-sep", "aria-hidden": "true" })
            : null,
          headerTrailingActions,
        ),
      ),
      bannerError ? h("div", { className: "bwv-error", role: "alert" }, bannerError) : null,
      h(
        "div",
        { className: "bwv-body" },
        commentMode
          ? h(
              CommentSurface,
              { fileKey: commentKey, mode: commentMode, lineCount: lines.length, send: sendComments },
              renderBody(),
            )
          : renderBody(),
      ),
      h(CommentSummary, { fileKey: commentKey, send: sendComments }),
    );
  };
}
