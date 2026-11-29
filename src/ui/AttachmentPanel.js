import {
  buildFileTarget,
  classifyAttachment,
  isAbsoluteLocalPath,
  isBrowsableWebUrl,
  stripUrlCredentials,
} from "../targets.js";
import { createDocumentStage, formatBytes } from "./DocumentView.js";
import { createIcons } from "./icons.js";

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

/** Views attached files opened from Buzz message cards via the shared DocumentStage. */
export function createAttachmentPanel(React, deps) {
  const h = React.createElement;
  const icons = deps.icons || createIcons(React);
  const DocumentStage = deps.DocumentStage || createDocumentStage(React, deps);

  return function AttachmentPanel({ parsed, conversation, host, open }) {
    const { attachmentStore } = deps;
    // Snapshot metadata once per attachment id so LRU eviction never wipes an open viewer tab.
    const [entry, setEntry] = React.useState(() => attachmentStore.get(parsed.id) || null);
    React.useEffect(() => {
      setEntry(attachmentStore.get(parsed.id) || null);
    }, [attachmentStore, parsed.id]);

    const [bytes, setBytes] = React.useState(null);
    const [loading, setLoading] = React.useState(Boolean(entry?.source));
    const [error, setError] = React.useState("");

    const fileName = entry?.name || "attachment";
    const fileKind =
      entry?.fileKind ||
      classifyAttachment({ kind: "file", name: fileName, mime: entry?.mime, url: entry?.url }) ||
      "code";

    React.useEffect(() => {
      if (!entry) {
        setLoading(false);
        setBytes(null);
        setError("");
        return undefined;
      }
      if (!entry.source) {
        setLoading(false);
        setBytes(null);
        setError("Attachment source URL is unavailable.");
        return undefined;
      }
      if (!isSafeAttachmentSource(entry.source)) {
        setLoading(false);
        setBytes(null);
        setError("Blocked unsupported attachment source URL.");
        return undefined;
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

    // Allocate download Blob lazily on click (with octet-stream MIME) to avoid keeping a duplicate copy in RAM.
    const handleDownload = React.useCallback(() => {
      if (!bytes || typeof document === "undefined") return;
      const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = fileName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }, [bytes, fileName]);

    const openAttachmentLink = React.useCallback(
      (href) => {
        if (!open || !href) return false;
        const trimmed = String(href).trim();
        if (!trimmed || trimmed.startsWith("#")) return false;
        if (isBrowsableWebUrl(trimmed)) return open(trimmed);
        if (isAbsoluteLocalPath(trimmed)) return open(buildFileTarget({ path: trimmed }));
        return false;
      },
      [open],
    );

    const externalHref = entry?.url && isBrowsableWebUrl(entry.url) ? stripUrlCredentials(entry.url) : "";
    const buildCommentUrl = React.useCallback(() => externalHref, [externalHref]);

    const overrideBody = !entry
      ? h("div", { className: "bwv-empty" }, "This attachment is no longer in memory. Click it in chat again to view.")
      : null;

    const headerTrailingActions =
      bytes || externalHref
        ? h(
            React.Fragment,
            null,
            bytes
              ? h(
                  "button",
                  {
                    type: "button",
                    className: "bwv-btn bwv-btn-icon",
                    title: `Download ${fileName}`,
                    "aria-label": `Download ${fileName}`,
                    onClick: handleDownload,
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
          )
        : null;

    return h(DocumentStage, {
      title: fileName,
      fileName,
      fileKind,
      bytes,
      declaredSize: entry?.size || 0,
      loading,
      loadingLabel: `Loading ${fileName}…`,
      error,
      emptyLabel: "Empty attachment.",
      overrideBody,
      headerTrailingActions,
      commentKey: `attachment:${parsed.id}`,
      commentTitle: fileName,
      commentFilePath: fileName,
      buildCommentUrl,
      openLink: openAttachmentLink,
      conversation,
      host,
    });
  };
}
