import { formatCommentBlock, openInSystemApp, writeClipboard } from "../composer-bridge.js";
import { discoverWorktrees, findFileInRepos, getWorkspaceFolders } from "../git.js";
import { createPdfViewer } from "../pdf-viewer.js";
import { highlightCodeLines, useColorMode } from "../pierre.js";
import { canonicalizeRoots, discoverWorkspaceRoots, readApprovedLocalFile } from "../safe-fs.js";
import {
  baseName,
  buildBrowserTarget,
  buildFileTarget,
  classifyPath,
  dirName,
  isAbsoluteLocalPath,
  isBrowsableWebUrl,
  isPathInsideRoot,
  mimeForPath,
  opaqueRepoId,
  resolveInsideRoot,
  stripUrlCredentials,
} from "../targets.js";
import { createApprovalCards } from "./ApprovalCard.js";
import { createCodeView } from "./CodeView.js";
import { commentedLines, createCommentKit, lineRangeLabel, useComments } from "./comments.js";
import { createIcons } from "./icons.js";
import { createCsvView, createJsonViewer, parseJsonContent } from "./StructuredViews.js";

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const HTML_CSP_META =
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:;">';

function formatBytes(size) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(2)} MB`;
}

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

/** Posts comments to the conversation's composer (or clipboard); true when delivered. */
async function sendComments(comments, { composerBridge, conversation, host, title, url, filePath, lines }) {
  const text = comments
    .map((comment) =>
      formatCommentBlock({
        kind: "file",
        title,
        url,
        filePath,
        lineRange: comment.kind === "lines" ? lineRangeLabel(comment.lines) : "",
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

const MAX_REPOSITORY_FOLDERS = 64;
const REPOSITORY_LIST_TIMEOUT_MS = 3000;

/** The folders in Buzz's repositories folder for this community, or none. */
async function repositoryFolderPaths(host, scope) {
  if (!host?.repositoryFolders || !scope) return [];
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REPOSITORY_LIST_TIMEOUT_MS);
  try {
    const folders = await host.repositoryFolders({ scope, viewer: "", incarnation: "" }, controller.signal);
    return folders.map((folder) => folder.path);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

export function createFilePanel(React, deps) {
  const h = React.createElement;
  const icons = createIcons(React);
  const PdfViewer = createPdfViewer(React);
  const CodeView = createCodeView(React);
  const { CommentSurface, CommentSummary } = createCommentKit(React);
  const JsonViewer = createJsonViewer(React);
  const CsvView = createCsvView(React);
  const { ApprovalCard, UnresolvedRefCard } = createApprovalCards(React);

  return function FilePanel({ parsed, conversation, host, git, open }) {
    const { ctx, settingsStore, composerBridge, repoRegistry } = deps;
    const settings = React.useSyncExternalStore(
      settingsStore.subscribe,
      settingsStore.snapshot,
      settingsStore.snapshot,
    );
    const themeType = useColorMode(React);
    const fileKind = parsed.fileKind || classifyPath(parsed.path);
    const isAbs = isAbsoluteLocalPath(parsed.path);
    const explicitRef = parsed.ref || "";

    // Snapshot initial registry lookup once so remembering a newly matched ref doesn't re-run discovery.
    const initialRootRef = React.useRef(null);
    if (initialRootRef.current === null) {
      initialRootRef.current = (explicitRef && repoRegistry.lookup(explicitRef)) || parsed.root || "";
    }
    const initialRoot = initialRootRef.current;

    const [roots, setRoots] = React.useState([]);
    const [rootsLoaded, setRootsLoaded] = React.useState(false);
    const [selectedRoot, setSelectedRoot] = React.useState(initialRoot);
    const userPickedRootRef = React.useRef(false);
    const [unresolvedRef, setUnresolvedRef] = React.useState(false);
    const [resolvedPath, setResolvedPath] = React.useState("");
    const [matchedFile, setMatchedFile] = React.useState(null);
    const [pendingApproval, setPendingApproval] = React.useState(null);
    const [bytes, setBytes] = React.useState(null);
    const [blobUrl, setBlobUrl] = React.useState("");
    const [tokens, setTokens] = React.useState(null);
    const [rawMode, setRawMode] = React.useState(false);
    const [loading, setLoading] = React.useState(true);
    const [error, setError] = React.useState(null);
    const [systemOpenError, setSystemOpenError] = React.useState("");
    const [copiedPath, setCopiedPath] = React.useState(false);
    const copiedTimerRef = React.useRef(null);
    const mountedRef = React.useRef(true);

    React.useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      };
    }, []);

    // Discover workspace roots:
    // - For absolute paths: canonicalize configured workspace folders once (no git worktree waterfall)
    //   so approval prompts once for the configured workspace instead of once per subdirectory.
    // - For relative paths: also discover worktrees inside approved folders and resolve explicit wt_ refs.
    React.useEffect(() => {
      let cancelled = false;
      setRootsLoaded(false);
      (async () => {
        const folders = await getWorkspaceFolders(ctx, conversation.channelId, settings.extraRoots);
        if (isAbs) {
          const canonical = await canonicalizeRoots(host, folders);
          if (cancelled) return;
          setRoots(canonical.map((dir) => ({ dir, label: baseName(dir) })));
          setRootsLoaded(true);
          return;
        }
        const result = await discoverWorkspaceRoots({
          host,
          git,
          folders,
          approvedRoots: settings.approvedRoots,
          extraRoots: settings.extraRoots,
          initialRoot,
          requestedRef: explicitRef,
          discoverWorktrees,
          repoRegistry,
        });
        if (cancelled) return;
        setRoots(result.roots);
        if (explicitRef) {
          if (result.matchedRefDir) {
            setSelectedRoot(result.matchedRefDir);
            setUnresolvedRef(false);
          } else if (!initialRoot && !userPickedRootRef.current) {
            setSelectedRoot("");
            setUnresolvedRef(true);
          }
        } else {
          setUnresolvedRef(false);
          if (result.roots.length > 0) {
            setSelectedRoot((prev) => prev || result.roots[0].dir);
          }
        }
        setRootsLoaded(true);
      })().catch(() => {
        if (!cancelled) setRootsLoaded(true);
      });

      return () => {
        cancelled = true;
      };
    }, [
      isAbs,
      conversation.channelId,
      explicitRef,
      initialRoot,
      host,
      git,
      settings.approvedRoots,
      settings.extraRoots,
    ]);

    // Remember canonical root in registry only after selection (never inside useMemo).
    React.useEffect(() => {
      if (!isAbs && selectedRoot && resolvedPath) {
        repoRegistry.refFor(selectedRoot);
      }
    }, [isAbs, selectedRoot, resolvedPath, repoRegistry]);

    // Read file bytes via the single safe-fs boundary (containment + approval + non-symlink check).
    React.useEffect(() => {
      if (!rootsLoaded) return;
      if (!isAbs && unresolvedRef && !selectedRoot) {
        setLoading(false);
        setPendingApproval(null);
        setError(null);
        setBytes(null);
        return;
      }

      let cancelled = false;
      setLoading(true);
      setError(null);
      setSystemOpenError("");
      setResolvedPath("");
      setMatchedFile(null);
      setPendingApproval(null);
      setBytes(null);

      const read = (rawPath, activeRoot, readRoots) =>
        readApprovedLocalFile({
          host,
          git,
          rawPath,
          activeRoot,
          roots: readRoots,
          approvedRoots: settings.approvedRoots,
          extraRoots: settings.extraRoots,
        });
      read(parsed.path, selectedRoot, roots)
        .then((res) => ({ res, found: null }))
        .catch(async (err) => {
          // A bare relative path from chat, such as `CommentStrip.js`, may live in another
          // repository the viewer already knows. Skip fallback for explicit wt_ refs or security blocks.
          const msg = err instanceof Error ? err.message : String(err);
          const canSearchRepos =
            !isAbs &&
            !explicitRef &&
            !/^Blocked\b/i.test(msg);
          if (!canSearchRepos) throw err;
          // Search the repositories this chat and the viewer already know first, then
          // every repository in Buzz's repositories folder.
          const found =
            (await findFileInRepos(
              git,
              [
                selectedRoot,
                ...roots.map((r) => r.dir),
                ...repoRegistry.dirs(),
                ...settings.extraRoots,
                ...settings.approvedRoots,
              ],
              parsed.path,
            )) ||
            (await findFileInRepos(git, await repositoryFolderPaths(host, conversation.scope), parsed.path, {
              maxRepos: MAX_REPOSITORY_FOLDERS,
            }));
          if (cancelled) throw err;
          if (!found) {
            throw /^No workspace folder/.test(msg)
              ? new Error(`Couldn't find ${parsed.path} in this chat's workspace or in your repositories folder.`)
              : err;
          }
          const res = await read(found.path, found.dir, [{ dir: found.dir }]);
          return { res, found };
        })
        .then(({ res, found }) => {
          if (cancelled) return;
          if (res.status === "needs-approval") {
            // Opening a link approves its folder; the settings change reloads the file.
            if (settingsStore.autoApprove(res.approvalRoot)) return;
            setPendingApproval({ root: res.approvalRoot, path: res.path });
            setLoading(false);
            return;
          }
          if (found) setMatchedFile(found);
          setResolvedPath(res.path);
          setBytes(res.bytes);
          setLoading(false);
        })
        .catch((err) => {
          if (!cancelled) {
            setError(err instanceof Error ? err.message : String(err));
            setLoading(false);
          }
        });

      return () => {
        cancelled = true;
      };
    }, [
      parsed.path,
      isAbs,
      unresolvedRef,
      selectedRoot,
      roots,
      rootsLoaded,
      host,
      git,
      settings.approvedRoots,
      settings.extraRoots,
    ]);

    // Manage Blob URL lifecycle for image/video/audio previews.
    React.useEffect(() => {
      if (!bytes || (fileKind !== "image" && fileKind !== "video" && fileKind !== "audio")) {
        setBlobUrl("");
        return;
      }
      const url = URL.createObjectURL(new Blob([bytes], { type: mimeForPath(parsed.path) }));
      setBlobUrl(url);
      return () => URL.revokeObjectURL(url);
    }, [bytes, fileKind, parsed.path]);

    const text = React.useMemo(() => {
      if (!bytes) return "";
      if (
        fileKind === "pdf" ||
        fileKind === "image" ||
        fileKind === "video" ||
        fileKind === "audio" ||
        fileKind === "unknown"
      ) {
        return "";
      }
      return UTF8_DECODER.decode(bytes);
    }, [bytes, fileKind]);

    const lines = React.useMemo(() => (text ? text.replace(/\r\n/g, "\n").split("\n") : []), [text]);

    const parsedJson = React.useMemo(() => {
      if (!text || fileKind !== "json") return { ok: false, format: "json", data: null, truncated: false };
      return parseJsonContent(text, parsed.path);
    }, [text, fileKind, parsed.path]);

    const sanitizedHtml = React.useMemo(() => {
      if (!text || fileKind !== "html" || rawMode) return "";
      const stripped = text.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/gi, "");
      return `${HTML_CSP_META}\n${stripped}`;
    }, [text, fileKind, rawMode]);

    // Syntax-highlight code files in frame-yielding chunks using Pierre's shared Shiki-JS engine.
    React.useEffect(() => {
      const needsCodeHighlight =
        Boolean(text) && (fileKind === "code" || rawMode || (fileKind === "json" && !parsedJson.ok));
      if (!needsCodeHighlight) {
        setTokens(null);
        return;
      }
      let cancelled = false;
      setTokens(null);
      highlightCodeLines(text, parsed.path, themeType, {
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
    }, [text, fileKind, rawMode, parsedJson.ok, parsed.path, themeType]);

    const activeRepoRoot = matchedFile?.dir || selectedRoot;
    const activeRelPath = matchedFile?.path || parsed.path;

    const openDocumentLink = React.useCallback(
      (href) => {
        if (!open || !href) return false;
        const trimmed = String(href).trim();
        if (!trimmed || trimmed.startsWith("#")) return false;
        if (isBrowsableWebUrl(trimmed)) return open(buildBrowserTarget(trimmed));
        if (isAbsoluteLocalPath(trimmed)) return open(buildFileTarget({ path: trimmed }));
        const baseDir = dirName(resolvedPath || activeRelPath);
        const root = activeRepoRoot || baseDir;
        const safePath = baseDir ? resolveInsideRoot(root, `${baseDir}/${trimmed}`) : resolveInsideRoot(root, trimmed);
        if (!safePath) return false;
        if (activeRepoRoot && isPathInsideRoot(safePath, activeRepoRoot)) {
          const prefix = activeRepoRoot.endsWith("/") ? activeRepoRoot : `${activeRepoRoot}/`;
          const relPath = safePath.startsWith(prefix) ? safePath.slice(prefix.length) : safePath;
          const ref = repoRegistry.refFor(activeRepoRoot);
          return open(buildFileTarget({ path: relPath, ref }));
        }
        return open(buildFileTarget({ path: safePath }));
      },
      [open, resolvedPath, activeRelPath, activeRepoRoot, repoRegistry],
    );

    const commentKey = `file:${activeRepoRoot}|${activeRelPath}`;
    const { store: commentStore, comments, activeId } = useComments(React, commentKey);
    const handleSelectCodeLines = React.useCallback(
      (start, end) => commentStore.add({ kind: "lines", lines: [start, end] }),
      [commentStore],
    );


    const renderCodeView = () =>
      h(CodeView, {
        lines,
        tokens,
        anchorLine: parsed.line,
        anchorEndLine: parsed.endLine,
        onSelectLines: handleSelectCodeLines,
        commented: commentedLines(comments, activeId),
      });

    const renderContent = () => {
      if (loading) return h("div", { className: "bwv-empty" }, `Reading ${baseName(parsed.path)}…`);
      if (!isAbs && unresolvedRef && !selectedRoot) {
        return h(UnresolvedRefCard, {
          refId: explicitRef,
          targetPath: parsed.path,
          roots,
          onSelectRoot: (dir) => {
            userPickedRootRef.current = true;
            setSelectedRoot(dir);
            setUnresolvedRef(false);
          },
        });
      }
      if (pendingApproval) {
        return h(ApprovalCard, {
          title: "Approve folder before reading",
          message: "Chat links never grant disk access automatically. Approve this folder once to view files inside it:",
          root: pendingApproval.root,
          detailLabel: "Requested file",
          detail: pendingApproval.path,
          actionLabel: "Approve folder & open",
          onApprove: () => settingsStore.approveRoot(pendingApproval.root),
        });
      }
      if (error) return h("div", { className: "bwv-error", role: "alert" }, error);
      if (!bytes) return h("div", { className: "bwv-empty" }, "Empty file.");

      if (rawMode && text) return renderCodeView();

      if (fileKind === "markdown") {
        const HostMarkdown = ctx.conversation?.ui?.Markdown;
        return h(
          "div",
          { className: "bwv-scroll" },
          HostMarkdown
            ? h(HostMarkdown, { content: text, scale: "document", openLink: openDocumentLink })
            : h("pre", { className: "bwv-raw-diff" }, text),
        );
      }

      if (fileKind === "pdf") {
        return h(PdfViewer, {
          bytes,
          fileName: baseName(parsed.path),
        });
      }

      if (fileKind === "html") {
        return h("iframe", {
          className: "bwv-iframe",
          sandbox: "",
          srcDoc: sanitizedHtml,
          title: baseName(parsed.path),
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
        const delimiter = parsed.path.toLowerCase().endsWith(".tsv") ? "\t" : ",";
        return h(CsvView, { text, delimiter });
      }

      if (fileKind === "image") {
        return h("div", { className: "bwv-media-stage" }, h("img", { src: blobUrl, alt: baseName(parsed.path) }));
      }
      if (fileKind === "video") {
        return h("div", { className: "bwv-media-stage" }, h("video", { src: blobUrl, controls: true }));
      }
      if (fileKind === "audio") {
        return h("div", { className: "bwv-media-stage" }, h("audio", { src: blobUrl, controls: true }));
      }
      if (fileKind === "code") {
        return renderCodeView();
      }

      return h(
        "div",
        { className: "bwv-scroll" },
        h(
          "div",
          { className: "bwv-card" },
          h("div", { className: "bwv-title" }, baseName(parsed.path)),
          h("div", { className: "bwv-muted" }, `Type: ${mimeForPath(parsed.path)}`),
          h("div", { className: "bwv-muted" }, `Size: ${formatBytes(bytes.length)}`),
          h("div", { className: "bwv-muted", style: { wordBreak: "break-all" } }, resolvedPath || parsed.path),
          h(
            "div",
            { className: "bwv-row", style: { marginTop: "6px" } },
            h(
              "button",
              {
                type: "button",
                className: "bwv-btn",
                onClick: () => void writeClipboard(host, resolvedPath || parsed.path),
              },
              "Copy path",
            ),
          ),
        ),
      );
    };

    const canToggleRaw =
      fileKind === "markdown" ||
      fileKind === "html" ||
      fileKind === "csv" ||
      (fileKind === "json" && parsedJson.ok);

    const commentTargetUrl = React.useMemo(() => {
      if (isAbs) return "";
      const ref = activeRepoRoot ? opaqueRepoId(activeRepoRoot) : undefined;
      return buildFileTarget({
        path: activeRelPath,
        ref,
        line: parsed.line,
        endLine: parsed.endLine,
      });
    }, [isAbs, activeRepoRoot, activeRelPath, parsed.line, parsed.endLine]);

    const handleOpenInSystemApp = React.useCallback(async () => {
      if (!resolvedPath) return;
      setSystemOpenError("");
      const res = await openInSystemApp(host, resolvedPath, { git });
      if (!res.ok) setSystemOpenError(res.error || "Could not open file in system app.");
    }, [host, git, resolvedPath]);

    const canOpenInSystem = Boolean(resolvedPath && bytes && !pendingApproval && !error && host?.spawn);

    // Text views take selection comments; the code view takes line comments.
    const contentReady = !loading && bytes && !error && !pendingApproval && !(unresolvedRef && !selectedRoot && !isAbs);
    const showsCode = Boolean(text) && (rawMode || fileKind === "code" || (fileKind === "json" && !parsedJson.ok));
    const commentMode = !contentReady
      ? null
      : showsCode
        ? "lines"
        : ["markdown", "json", "csv", "pdf"].includes(fileKind)
          ? "text"
          : null;
    const sendFileComments = (list) =>
      sendComments(list, {
        composerBridge,
        conversation,
        host,
        title: baseName(activeRelPath),
        url: commentTargetUrl,
        filePath: isAbs ? baseName(parsed.path) : activeRelPath,
        lines,
      });

    const handleCopyPath = React.useCallback(async () => {
      const ok = await writeClipboard(host, resolvedPath || parsed.path);
      if (!ok || !mountedRef.current) return;
      setCopiedPath(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = null;
        if (mountedRef.current) setCopiedPath(false);
      }, 1500);
    }, [host, resolvedPath, parsed.path]);

    const fileKindLabel =
      fileKind === "json" && parsedJson.format === "jsonl" ? "JSONL" : fileKind.toUpperCase();
    const fileMeta = bytes ? `${fileKindLabel} · ${formatBytes(bytes.length)}` : fileKindLabel;

    return h(
      "div",
      { className: "bwv-panel" },
      h(
        "div",
        { className: "bwv-header" },
        h(
          "div",
          { className: "bwv-header-title" },
          h("span", { className: "bwv-title", title: resolvedPath || parsed.path }, baseName(parsed.path)),
          h("span", { className: "bwv-meta" }, fileMeta),
        ),
        h(
          "div",
          { className: "bwv-header-actions" },
          !isAbs && roots.length > 1
            ? h(
                "select",
                {
                  className: "bwv-select",
                  "aria-label": "Workspace root",
                  value: selectedRoot,
                  onChange: (e) => {
                    userPickedRootRef.current = true;
                    setSelectedRoot(e.target.value);
                    setUnresolvedRef(false);
                  },
                },
                !selectedRoot ? h("option", { value: "" }, "Select checkout…") : null,
                roots.map((r) => h("option", { key: r.dir, value: r.dir }, r.label)),
              )
            : null,
          canToggleRaw
            ? h(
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
                    onClick: () => setRawMode(false),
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
                    onClick: () => setRawMode(true),
                  },
                  "Source",
                ),
              )
            : null,
          canToggleRaw ? h("span", { className: "bwv-sep", "aria-hidden": "true" }) : null,
          h(
            "button",
            {
              type: "button",
              className: `bwv-btn bwv-btn-icon ${copiedPath ? "bwv-btn-success" : ""}`,
              title: copiedPath ? "Copied path" : "Copy path",
              "aria-label": copiedPath ? "Copied path" : "Copy path",
              onClick: () => void handleCopyPath(),
            },
            copiedPath ? icons.check() : icons.copy(),
          ),
          canOpenInSystem
            ? h(
                "button",
                {
                  type: "button",
                  className: "bwv-btn bwv-btn-ghost",
                  title: "Open in macOS default app",
                  onClick: () => void handleOpenInSystemApp(),
                },
                icons.external(),
                "Open",
              )
            : null,
        ),
      ),
      systemOpenError ? h("div", { className: "bwv-error", role: "alert" }, systemOpenError) : null,
      h(
        "div",
        { className: "bwv-body" },
        commentMode
          ? h(CommentSurface, { fileKey: commentKey, mode: commentMode, lineCount: lines.length, send: sendFileComments }, renderContent())
          : renderContent(),
      ),
      h(CommentSummary, { fileKey: commentKey, send: sendFileComments }),
    );
  };
}

/** Views attached JSON / JSONL files opened from Buzz message cards via registerAttachment. */
export function createAttachmentPanel(React, deps) {
  const h = React.createElement;
  const icons = createIcons(React);
  const CodeView = createCodeView(React);
  const { CommentSurface, CommentSummary } = createCommentKit(React);
  const JsonViewer = createJsonViewer(React);

  return function AttachmentPanel({ parsed, conversation, host }) {
    const { attachmentStore, composerBridge } = deps;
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
    const [tokens, setTokens] = React.useState(null);

    React.useEffect(() => {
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

    React.useEffect(() => {
      if (!bytes) {
        setBlobUrl("");
        return;
      }
      const url = URL.createObjectURL(new Blob([bytes], { type: entry?.mime || "application/json" }));
      setBlobUrl(url);
      return () => URL.revokeObjectURL(url);
    }, [bytes, entry?.mime]);

    const fileName = entry?.name || "attachment.json";
    const byteLength = bytes ? bytes.byteLength : entry?.size || 0;
    const text = React.useMemo(() => (bytes ? UTF8_DECODER.decode(bytes) : ""), [bytes]);
    const lines = React.useMemo(() => (text ? text.replace(/\r\n/g, "\n").split("\n") : []), [text]);
    const parsedJson = React.useMemo(() => {
      if (!text) return { ok: false, format: "json", data: null, truncated: false, error: "" };
      return parseJsonContent(text, fileName);
    }, [text, fileName]);

    React.useEffect(() => {
      if (!text || (!rawMode && parsedJson.ok)) {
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
    }, [text, rawMode, parsedJson.ok, fileName, themeType]);

    const commentKey = `attachment:${parsed.id}`;
    const { store: commentStore, comments, activeId } = useComments(React, commentKey);
    const handleSelectCodeLines = React.useCallback(
      (start, end) => commentStore.add({ kind: "lines", lines: [start, end] }),
      [commentStore],
    );

    const externalHref = entry?.url && isBrowsableWebUrl(entry.url) ? stripUrlCredentials(entry.url) : "";
    const attachmentCommentMode = entry && !loading && !error && text ? (!rawMode && parsedJson.ok ? "text" : "lines") : null;
    const sendAttachmentComments = (list) =>
      sendComments(list, { composerBridge, conversation, host, title: fileName, url: externalHref, filePath: fileName, lines });

    const renderBody = () => {
      if (!entry) {
        return h("div", { className: "bwv-empty" }, "This attachment is no longer in memory. Click it in chat again to view.");
      }
      if (loading) return h("div", { className: "bwv-empty" }, `Loading ${fileName}…`);
      if (error) return h("div", { className: "bwv-error", role: "alert" }, error);
      if (!text) return h("div", { className: "bwv-empty" }, "Empty JSON attachment.");
      if (!rawMode && parsedJson.ok) {
        return h(JsonViewer, {
          data: parsedJson.data,
          format: parsedJson.format,
          truncated: Boolean(parsedJson.truncated),
          host,
        });
      }
      return h(CodeView, {
        lines,
        tokens,
        onSelectLines: handleSelectCodeLines,
        commented: commentedLines(comments, activeId),
      });
    };

    const formatLabel = parsedJson.format === "jsonl" ? "JSONL" : "JSON";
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
          parsedJson.ok
            ? h(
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
                    onClick: () => setRawMode(false),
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
                    onClick: () => setRawMode(true),
                  },
                  "Source",
                ),
              )
            : null,
          parsedJson.ok && (blobUrl || externalHref)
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
          ? h(CommentSurface, { fileKey: commentKey, mode: attachmentCommentMode, lineCount: lines.length, send: sendAttachmentComments }, renderBody())
          : renderBody(),
      ),
      h(CommentSummary, { fileKey: commentKey, send: sendAttachmentComments }),
    );
  };
}
