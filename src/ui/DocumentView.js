import { formatCommentBlock } from "../composer-bridge.js";
import { createPdfViewer } from "../pdf-viewer.js";
import { createPierreDiffView, getCachedCodeTokens, highlightCodeLines, useColorMode } from "../pierre.js";
import { usePersistentScroll } from "../scroll-store.js";
import { mimeForPath } from "../targets.js";
import { createCodeView } from "./CodeView.js";
import { useCopyFeedback } from "./hooks.js";
import {
  commentedLines,
  conversationCommentKey,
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
const NOOP_SUBSCRIBE = () => () => {};

const BINARY_KINDS = new Set(["pdf", "image", "video", "audio", "archive", "docx", "xlsx", "unknown"]);
const HTML_CSP_CONTENT = "default-src 'none'; style-src 'unsafe-inline'; img-src data:;";
const HTML_CSP_META =
  `<meta http-equiv="Content-Security-Policy" content="${HTML_CSP_CONTENT}">`;
const FAST_HTML_SANITIZE_MIN_CHARS = 64 * 1024;
const FAST_HTML_HEAD_SCAN_LIMIT = 256 * 1024;
const LARGE_HTML_DEFER_CHARS = 256 * 1024;
const HEAD_OPEN_RE = /<head(?:\s[^>]*)?>/i;
const HEAD_CLOSE_RE = /<\/head\s*>/i;
const BODY_DANGEROUS_TAG_RE = /<(?:meta|base)\b/i;
const DOCTYPE_AT_RE = /<!doctype\b[^>]*>/iy;
const HTML_OPEN_AT_RE = /<html(?:\s[^>]*)?>/iy;

function isCleanHtmlHeadPrefix(prefix) {
  let offset = 0;
  let seenDoctype = false;
  let seenHtml = false;
  while (offset < prefix.length) {
    const ch = prefix[offset];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f") {
      offset += 1;
      continue;
    }
    if (prefix.startsWith("<!--", offset)) {
      const end = prefix.indexOf("-->", offset + 4);
      if (end === -1) return false;
      offset = end + 3;
      continue;
    }
    if (!seenDoctype && !seenHtml) {
      DOCTYPE_AT_RE.lastIndex = offset;
      const match = DOCTYPE_AT_RE.exec(prefix);
      if (match) {
        seenDoctype = true;
        offset = DOCTYPE_AT_RE.lastIndex;
        continue;
      }
    }
    if (!seenHtml) {
      HTML_OPEN_AT_RE.lastIndex = offset;
      const match = HTML_OPEN_AT_RE.exec(prefix);
      if (match) {
        seenHtml = true;
        offset = HTML_OPEN_AT_RE.lastIndex;
        continue;
      }
    }
    return false;
  }
  return true;
}

export function formatBytes(size) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(2)} MB`;
}

function sanitizeParsedHead(doc, root) {
  for (const meta of Array.from(root.querySelectorAll("meta[http-equiv]"))) {
    if ((meta.getAttribute("http-equiv") || "").trim().toLowerCase() === "refresh") {
      meta.remove();
    }
  }
  for (const base of Array.from(root.querySelectorAll("base"))) {
    base.remove();
  }
  const head = doc.head || doc.documentElement.insertBefore(doc.createElement("head"), doc.documentElement.firstChild);
  const csp = doc.createElement("meta");
  csp.setAttribute("http-equiv", "Content-Security-Policy");
  csp.setAttribute("content", HTML_CSP_CONTENT);
  head.insertBefore(csp, head.firstChild);
  return head;
}

/**
 * Fast path for large HTML documents: parses only the leading `<head>` with DOMParser
 * after verifying the prefix has no unclosed constructs, the HTML5 tokenizer returns cleanly
 * to the Data State at `</head>`, and the body contains no `<meta>` or `<base>` tags.
 * Returns empty string on any uncertainty so the caller falls back to full DOMParser.
 */
function trySanitizeLargeHtmlHeadOnly(raw) {
  if (raw.length <= FAST_HTML_SANITIZE_MIN_CHARS) return "";
  const leading = raw.slice(0, FAST_HTML_HEAD_SCAN_LIMIT);
  const openMatch = HEAD_OPEN_RE.exec(leading);
  if (!openMatch) return "";
  const headStart = openMatch.index;
  const closeMatch = HEAD_CLOSE_RE.exec(leading.slice(headStart));
  if (!closeMatch) return "";
  const headEnd = headStart + closeMatch.index + closeMatch[0].length;
  const prefix = raw.slice(0, headStart);
  if (!isCleanHtmlHeadPrefix(prefix)) return "";

  const afterHead = raw.slice(headEnd);
  if (BODY_DANGEROUS_TAG_RE.test(afterHead)) return "";

  const headSlice = raw.slice(headStart, headEnd);
  const sentinelDoc = new DOMParser().parseFromString(
    `${prefix}${headSlice}<body id="__bwv_sentinel"></body>`,
    "text/html",
  );
  if (!sentinelDoc.head || sentinelDoc.body?.id !== "__bwv_sentinel" || sentinelDoc.body.childNodes.length !== 0) {
    return "";
  }
  const head = sanitizeParsedHead(sentinelDoc, sentinelDoc.head);
  const htmlShell = sentinelDoc.documentElement.cloneNode(false).outerHTML;
  const htmlOpen = htmlShell.slice(0, htmlShell.lastIndexOf("</"));
  return `<!DOCTYPE html>\n${htmlOpen}${head.outerHTML}${afterHead}`;
}

export function sanitizeHtmlForSandbox(text) {
  const raw = String(text || "");
  if (typeof DOMParser !== "undefined") {
    try {
      const fast = trySanitizeLargeHtmlHeadOnly(raw);
      if (fast) return fast;
      const doc = new DOMParser().parseFromString(raw, "text/html");
      sanitizeParsedHead(doc, doc);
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
    explicitThread: Boolean(conversation.explicitThread),
    text,
    host,
  });
  return Boolean(result.ok);
}

/** Shared decoding, structured parsing, HTML CSP sanitization, and cached/chunked Shiki highlighting. */
export function useDocumentContent(
  React,
  { bytes, fileKind, fileName, rawMode, includeHtmlPreview = !rawMode, themeType },
) {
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
    if (!text || fileKind !== "html" || !includeHtmlPreview) return "";
    return sanitizeHtmlForSandbox(text);
  }, [text, fileKind, includeHtmlPreview]);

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

function createHtmlPreview(React) {
  const h = React.createElement;
  return React.memo(function HtmlPreview({ html, title, hidden = false }) {
    const [committedHtml, setCommittedHtml] = React.useState(() =>
      html && html.length <= LARGE_HTML_DEFER_CHARS ? html : "",
    );
    const [loadedHtml, setLoadedHtml] = React.useState("");

    React.useEffect(() => {
      if (!html) {
        setCommittedHtml("");
        return undefined;
      }
      if (html.length <= LARGE_HTML_DEFER_CHARS) {
        setCommittedHtml(html);
        return undefined;
      }
      setCommittedHtml("");
      // Paint the file header and rendering indicator before committing a large srcDoc payload.
      let rafId = 0;
      let timerId = 0;
      const commit = () => setCommittedHtml(html);
      if (typeof requestAnimationFrame === "function") {
        rafId = requestAnimationFrame(commit);
      } else {
        timerId = setTimeout(commit, 0);
      }
      return () => {
        if (rafId && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
        if (timerId) clearTimeout(timerId);
      };
    }, [html]);

    const showLoading = Boolean(html) && loadedHtml !== html;
    return h(
      "div",
      { className: "bwv-iframe-wrap", style: hidden ? { display: "none" } : undefined },
      committedHtml
        ? h("iframe", {
            className: "bwv-iframe",
            sandbox: "",
            srcDoc: committedHtml,
            title,
            onLoad: () => setLoadedHtml(committedHtml),
          })
        : null,
      showLoading ? h("div", { className: "bwv-iframe-loading" }, `Rendering ${title}…`) : null,
    );
  });
}

/**
 * Unified document presentation stage shared by FilePanel (local files) and AttachmentPanel (chat attachments).
 * Owns format dispatch across all 15 supported file kinds, Preview/Source toggle, and inline comments.
 */
export function createDocumentStage(React, deps) {
  const h = React.createElement;
  const icons = deps.icons || createIcons(React);
  const PdfViewer = createPdfViewer(React);
  const HtmlPreview = createHtmlPreview(React);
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
    const { ctx, composerBridge, settingsStore } = deps;
    const themeType = useColorMode(React);
    const savedWrapDiffLines = React.useSyncExternalStore(
      settingsStore ? settingsStore.subscribe : NOOP_SUBSCRIBE,
      () => Boolean(settingsStore?.snapshot().wrapDiffLines),
      () => Boolean(settingsStore?.snapshot().wrapDiffLines),
    );
    const [localWrapDiff, setLocalWrapDiff] = React.useState(false);
    const wrapDiffLines = settingsStore ? savedWrapDiffLines : localWrapDiff;
    const toggleWrapDiff = () => {
      const next = !wrapDiffLines;
      if (settingsStore) settingsStore.update({ wrapDiffLines: next });
      else setLocalWrapDiff(next);
    };
    const hasLineAnchor = Number.isFinite(Number(anchorLine)) && Number(anchorLine) > 0;
    const [rawMode, setRawMode] = React.useState(hasLineAnchor);
    const [findOpen, setFindOpen] = React.useState(false);
    const [copiedText, copyText, resetCopy] = useCopyFeedback(React, 1600);
    const [mediaBlobUrl, setMediaBlobUrl] = React.useState("");
    const scopedCommentKey = conversationCommentKey(conversation, commentKey);

    React.useEffect(() => {
      setRawMode(hasLineAnchor);
      setFindOpen(false);
      resetCopy();
    }, [scopedCommentKey, resetCopy]);

    React.useEffect(() => {
      if (hasLineAnchor) setRawMode(true);
    }, [scopedCommentKey, anchorLine, anchorEndLine, hasLineAnchor]);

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

    const [htmlPreviewMounted, setHtmlPreviewMounted] = React.useState(false);

    React.useEffect(() => {
      setHtmlPreviewMounted(false);
    }, [scopedCommentKey, bytes]);

    React.useEffect(() => {
      if (fileKind === "html" && !rawMode && bytes && bytes.byteLength > 0) {
        setHtmlPreviewMounted(true);
      }
    }, [fileKind, rawMode, bytes]);

    const keepHtmlPreview = fileKind === "html" && (!rawMode || htmlPreviewMounted);

    const { text, lines, parsedJson, parsedXml, sanitizedHtml, showsCode, canToggleRaw, tokens } =
      useDocumentContent(React, {
        bytes,
        fileKind,
        fileName,
        rawMode,
        includeHtmlPreview: keepHtmlPreview,
        themeType,
      });

    const { store: commentStore, comments, activeId } = useComments(React, scopedCommentKey);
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

    const handleCopyText = React.useCallback(() => copyText(host, text), [copyText, host, text]);

    const bodyRef = React.useRef(null);
    const codeScrollKey = `doc:${scopedCommentKey}:code:${rawMode ? "raw" : "view"}`;
    const bodyScrollKey = `doc:${scopedCommentKey}:${fileKind}:${rawMode ? "raw" : "view"}`;

    usePersistentScroll(React, {
      containerRef: bodyRef,
      selector: ".bwv-scroll, .bwv-pdf-canvas-host, .bwv-media-stage",
      scrollKey: bodyScrollKey,
      enabled: Boolean(contentReady && !showsCode),
    });

    const commentedMap = React.useMemo(() => commentedLines(comments, activeId), [comments, activeId]);

    const renderCodeView = () =>
      h(CodeView, {
        lines,
        tokens,
        anchorLine,
        anchorEndLine,
        onSelectLines: handleSelectCodeLines,
        commented: commentedMap,
        scrollKey: codeScrollKey,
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
      if (fileKind === "html") return null;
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
            overflow: wrapDiffLines ? "wrap" : "scroll",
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
    const metaLabel = byteLength > 0 ? formatBytes(byteLength) : "";

    return h(
      "div",
      { className: "bwv-panel" },
      h(
        "div",
        { className: "bwv-header bwv-header-wrap" },
        h(
          "div",
          { className: "bwv-header-title" },
          h("span", { className: "bwv-title", title: titleTooltip || title }, title),
          metaLabel ? h("span", { className: "bwv-meta" }, metaLabel) : null,
          subtitle ? h("span", { className: "bwv-path", title: subtitleTooltip || subtitle }, subtitle) : null,
        ),
        h(
          "div",
          { className: "bwv-header-actions bwv-document-actions" },
          headerLeadingActions,
          contentReady && fileKind === "diff"
            ? h(
                "button",
                {
                  type: "button",
                  className: `bwv-btn ${wrapDiffLines ? "bwv-btn-active" : "bwv-btn-ghost"}`,
                  "aria-pressed": wrapDiffLines,
                  title: wrapDiffLines ? "Disable line wrapping" : "Wrap long lines",
                  onClick: toggleWrapDiff,
                },
                "Wrap",
              )
            : null,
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
        { ref: bodyRef, className: "bwv-body" },
        contentReady && keepHtmlPreview
          ? h(HtmlPreview, { html: sanitizedHtml, title: fileName, hidden: rawMode })
          : null,
        !contentReady || !keepHtmlPreview || rawMode
          ? commentMode
            ? h(
                CommentSurface,
                { fileKey: scopedCommentKey, mode: commentMode, lineCount: lines.length, send: sendComments },
                renderBody(),
              )
            : renderBody()
          : null,
      ),
      h(CommentSummary, { fileKey: scopedCommentKey, send: sendComments }),
    );
  };
}
