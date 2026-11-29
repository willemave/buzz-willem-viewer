import { createPdfViewer } from "../pdf-viewer.js";
import { createPierreDiffView, useColorMode } from "../pierre.js";
import {
  buildBrowserTarget,
  buildFileTarget,
  classifyAttachment,
  isAbsoluteLocalPath,
  isBrowsableWebUrl,
  stripUrlCredentials,
} from "../targets.js";
import { createCodeView } from "./CodeView.js";
import {
  commentedLines,
  createCommentKit,
  diffAnnotations,
  renderDiffAnnotation,
  useComments,
} from "./comments.js";
import {
  createViewModeToggle,
  formatBytes,
  formatDocumentLabel,
  sendDocumentComments,
  useDocumentContent,
} from "./DocumentView.js";
import { createIcons } from "./icons.js";
import { createCsvView, createJsonViewer } from "./StructuredViews.js";

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

function isSafeAttachmentSource(raw) {
  if (typeof raw !== "string") return false;
  const value = raw.trim();
  if (!value) return false;
  if (value.startsWith("/") && !value.startsWith("//")) return true;
  try {
    const parsed = new URL(value);
    if (parsed.username || parsed.password) return false;
    if (parsed.protocol === "buzz-media:" || parsed.protocol === "blob:") return true;
    if (parsed.protocol === "https:") return true;
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "buzz-media.localhost" ||
        parsed.hostname === "localhost" ||
        parsed.hostname === "127.0.0.1")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function readBoundedResponseBytes(response, maxBytes = MAX_ATTACHMENT_BYTES, signal) {
  if (signal?.aborted) {
    await response.body?.cancel?.();
    throw new DOMException("Aborted", "AbortError");
  }
  const declared = Number(response.headers?.get?.("content-length") || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel?.();
    throw new Error(`Attachment exceeds the ${formatBytes(maxBytes)} preview limit.`);
  }
  const reader = response.body?.getReader?.();
  if (!reader) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    if (buf.byteLength > maxBytes) {
      throw new Error(`Attachment exceeds the ${formatBytes(maxBytes)} preview limit.`);
    }
    return buf;
  }
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener?.("abort", onAbort, { once: true });
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        throw new DOMException("Aborted", "AbortError");
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`Attachment exceeds the ${formatBytes(maxBytes)} preview limit.`);
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener?.("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // Ignore already-released reader locks.
    }
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

/** Views attached files (Markdown, PDF, HTML, JSON, CSV, diff, code/text) opened from Buzz message cards. */
export function createAttachmentPanel(React, deps) {
  const h = React.createElement;
  const icons = createIcons(React);
  const PdfViewer = createPdfViewer(React);
  const CodeView = createCodeView(React);
  const { CommentSurface, CommentSummary } = createCommentKit(React);
  const JsonViewer = createJsonViewer(React);
  const CsvView = createCsvView(React);
  const PierreDiffView = createPierreDiffView(React);
  const ViewModeToggle = createViewModeToggle(React);

  return function AttachmentPanel({ parsed, conversation, host, open }) {
    const { ctx, attachmentStore, composerBridge } = deps;
    // Snapshot metadata once per attachment id so LRU eviction never wipes an open viewer tab.
    const [entry, setEntry] = React.useState(() => attachmentStore.get(parsed.id) || null);
    React.useEffect(() => {
      setEntry(attachmentStore.get(parsed.id) || null);
    }, [attachmentStore, parsed.id]);

    const themeType = useColorMode(React);
    const [bytes, setBytes] = React.useState(null);
    const [blobUrl, setBlobUrl] = React.useState("");
    const [loading, setLoading] = React.useState(Boolean(entry?.source));
    const [error, setError] = React.useState("");
    const [rawMode, setRawMode] = React.useState(false);

    const fileName = entry?.name || "attachment";
    const fileKind =
      entry?.fileKind ||
      classifyAttachment({ kind: "file", name: fileName, mime: entry?.mime, url: entry?.url }) ||
      "code";

    React.useEffect(() => {
      setRawMode(false);
      if (!entry) {
        setLoading(false);
        setBytes(null);
        setError("");
        return;
      }
      if (!entry.source) {
        setLoading(false);
        setBytes(null);
        setError("Attachment source URL is unavailable.");
        return;
      }
      if (!isSafeAttachmentSource(entry.source)) {
        setLoading(false);
        setBytes(null);
        setError("Blocked unsupported attachment source URL.");
        return;
      }
      const controller = new AbortController();
      setLoading(true);
      setError("");
      setBytes(null);
      fetch(entry.source, { signal: controller.signal })
        .then((response) => {
          if (!response.ok) throw new Error(`Failed to fetch attachment (HTTP ${response.status}).`);
          return readBoundedResponseBytes(response, MAX_ATTACHMENT_BYTES, controller.signal);
        })
        .then((loaded) => {
          if (controller.signal.aborted) return;
          setBytes(loaded);
          setLoading(false);
        })
        .catch((err) => {
          if (controller.signal.aborted || err?.name === "AbortError") return;
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        });
      return () => controller.abort();
    }, [entry]);

    // Download-only Blob always uses application/octet-stream so untrusted HTML never executes in host origin.
    React.useEffect(() => {
      if (!bytes) {
        setBlobUrl("");
        return;
      }
      const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
      setBlobUrl(url);
      return () => URL.revokeObjectURL(url);
    }, [bytes]);

    const { text, lines, parsedJson, sanitizedHtml, showsCode, canToggleRaw, tokens } = useDocumentContent(React, {
      bytes,
      fileKind,
      fileName,
      rawMode,
      themeType,
    });

    const openAttachmentLink = React.useCallback(
      (href) => {
        if (!open || !href) return false;
        const trimmed = String(href).trim();
        if (!trimmed || trimmed.startsWith("#")) return false;
        if (isBrowsableWebUrl(trimmed)) return open(buildBrowserTarget(trimmed));
        if (isAbsoluteLocalPath(trimmed)) return open(buildFileTarget({ path: trimmed }));
        return false;
      },
      [open],
    );

    const commentKey = `attachment:${parsed.id}`;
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

    const externalHref = entry?.url && isBrowsableWebUrl(entry.url) ? stripUrlCredentials(entry.url) : "";
    const hasBytes = Boolean(bytes && bytes.byteLength > 0);
    const contentReady = Boolean(entry && !loading && !error && hasBytes && (fileKind === "pdf" || text));
    const attachmentCommentMode = !contentReady
      ? null
      : showsCode
        ? "lines"
        : fileKind === "diff"
          ? "diff"
          : fileKind === "markdown" || fileKind === "json" || fileKind === "csv" || fileKind === "pdf"
            ? "text"
            : null;

    const sendAttachmentComments = (list) =>
      sendDocumentComments(list, {
        composerBridge,
        conversation,
        host,
        title: fileName,
        url: externalHref,
        filePath: fileName,
        lines,
      });

    const renderCodeView = () =>
      h(CodeView, {
        lines,
        tokens,
        onSelectLines: handleSelectCodeLines,
        commented: commentedLines(comments, activeId),
      });

    const renderBody = () => {
      if (!entry) {
        return h("div", { className: "bwv-empty" }, "This attachment is no longer in memory. Click it in chat again to view.");
      }
      if (loading) return h("div", { className: "bwv-empty" }, `Loading ${fileName}…`);
      if (error) return h("div", { className: "bwv-error", role: "alert" }, error);
      if (!hasBytes || (fileKind !== "pdf" && !text)) {
        return h("div", { className: "bwv-empty" }, "Empty attachment.");
      }
      if (rawMode && text) return renderCodeView();

      if (fileKind === "markdown") {
        const HostMarkdown = ctx.conversation?.ui?.Markdown;
        return h(
          "div",
          { className: "bwv-scroll" },
          HostMarkdown
            ? h(HostMarkdown, { content: text, scale: "document", openLink: openAttachmentLink })
            : h("pre", { className: "bwv-raw-diff" }, text),
        );
      }

      if (fileKind === "pdf") {
        return h(PdfViewer, { bytes, fileName });
      }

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

      if (fileKind === "csv") {
        const delimiter = fileName.toLowerCase().endsWith(".tsv") ? "\t" : ",";
        return h(CsvView, { text, delimiter });
      }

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

      return renderCodeView();
    };

    const byteLength = bytes ? bytes.byteLength : entry?.size || 0;
    const formatLabel = formatDocumentLabel(fileKind, fileName, parsedJson);
    const attachmentMeta = byteLength > 0 ? `${formatLabel} · ${formatBytes(byteLength)}` : formatLabel;

    return h(
      "div",
      { className: "bwv-panel" },
      h(
        "div",
        { className: "bwv-header" },
        h(
          "div",
          { className: "bwv-header-title" },
          h("span", { className: "bwv-title", title: fileName }, fileName),
          h("span", { className: "bwv-meta" }, attachmentMeta),
        ),
        h(
          "div",
          { className: "bwv-header-actions" },
          canToggleRaw ? h(ViewModeToggle, { rawMode, onChange: setRawMode }) : null,
          canToggleRaw && (blobUrl || externalHref)
            ? h("span", { className: "bwv-sep", "aria-hidden": "true" })
            : null,
          blobUrl
            ? h(
                "a",
                {
                  href: blobUrl,
                  download: fileName,
                  className: "bwv-btn bwv-btn-icon",
                  title: `Download ${fileName}`,
                  "aria-label": `Download ${fileName}`,
                },
                icons.download(),
              )
            : null,
          externalHref
            ? h(
                "a",
                {
                  href: externalHref,
                  target: "_blank",
                  rel: "noopener noreferrer",
                  className: "bwv-btn bwv-btn-ghost",
                  title: "Open in system browser",
                },
                icons.external(),
                "Open",
              )
            : null,
        ),
      ),
      h(
        "div",
        { className: "bwv-body" },
        attachmentCommentMode
          ? h(
              CommentSurface,
              {
                fileKey: commentKey,
                mode: attachmentCommentMode,
                lineCount: lines.length,
                send: sendAttachmentComments,
              },
              renderBody(),
            )
          : renderBody(),
      ),
      h(CommentSummary, { fileKey: commentKey, send: sendAttachmentComments }),
    );
  };
}
