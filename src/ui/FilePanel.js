import { writeClipboard } from "../composer-bridge.js";
import { discoverWorktrees, getWorkspaceFolders } from "../git.js";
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
} from "../targets.js";
import { createApprovalCards } from "./ApprovalCard.js";
import { createCodeView } from "./CodeView.js";
import { createCsvView, createJsonTree } from "./StructuredViews.js";

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });
const HTML_CSP_META =
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:;">';

function formatBytes(size) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(2)} MB`;
}

export function createFilePanel(React, deps) {
  const h = React.createElement;
  const PdfViewer = createPdfViewer(React);
  const CodeView = createCodeView(React);
  const JsonNode = createJsonTree(React);
  const CsvView = createCsvView(React);
  const { ApprovalCard, UnresolvedRefCard } = createApprovalCards(React);
  const { CommentStrip } = deps;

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
    const [pendingApproval, setPendingApproval] = React.useState(null);
    const [bytes, setBytes] = React.useState(null);
    const [blobUrl, setBlobUrl] = React.useState("");
    const [tokens, setTokens] = React.useState(null);
    const [rawMode, setRawMode] = React.useState(false);
    const [loading, setLoading] = React.useState(true);
    const [error, setError] = React.useState(null);
    const [commentCtx, setCommentCtx] = React.useState(() => ({
      lineRange: parsed.line ? (parsed.endLine ? `L${parsed.line}-L${parsed.endLine}` : `L${parsed.line}`) : "",
      quote: "",
      signal: 0,
    }));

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
      setPendingApproval(null);
      setBytes(null);

      readApprovedLocalFile({
        host,
        git,
        rawPath: parsed.path,
        activeRoot: selectedRoot,
        roots,
        approvedRoots: settings.approvedRoots,
        extraRoots: settings.extraRoots,
      })
        .then((res) => {
          if (cancelled) return;
          if (res.status === "needs-approval") {
            setPendingApproval({ root: res.approvalRoot, path: res.path });
            setLoading(false);
            return;
          }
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
      if (!text || fileKind !== "json" || rawMode) return { ok: false, data: null };
      try {
        return { ok: true, data: JSON.parse(text) };
      } catch {
        return { ok: false, data: null };
      }
    }, [text, fileKind, rawMode]);

    const sanitizedHtml = React.useMemo(() => {
      if (!text || fileKind !== "html" || rawMode) return "";
      const stripped = text.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/gi, "");
      return `${HTML_CSP_META}\n${stripped}`;
    }, [text, fileKind, rawMode]);

    // Syntax-highlight code files using Pierre's shared Shiki-JS engine.
    React.useEffect(() => {
      const needsCodeHighlight =
        Boolean(text) && (fileKind === "code" || rawMode || (fileKind === "json" && !parsedJson.ok));
      if (!needsCodeHighlight) {
        setTokens(null);
        return;
      }
      let cancelled = false;
      highlightCodeLines(text, parsed.path, themeType).then((res) => {
        if (!cancelled) setTokens(res);
      });
      return () => {
        cancelled = true;
      };
    }, [text, fileKind, rawMode, parsedJson.ok, parsed.path, themeType]);

    const openDocumentLink = React.useCallback(
      (href) => {
        if (!open || !href) return false;
        const trimmed = String(href).trim();
        if (!trimmed || trimmed.startsWith("#")) return false;
        if (isBrowsableWebUrl(trimmed)) return open(buildBrowserTarget(trimmed));
        if (isAbsoluteLocalPath(trimmed)) return open(buildFileTarget({ path: trimmed }));
        const baseDir = dirName(resolvedPath || parsed.path);
        const root = selectedRoot || baseDir;
        const safePath = baseDir ? resolveInsideRoot(root, `${baseDir}/${trimmed}`) : resolveInsideRoot(root, trimmed);
        if (!safePath) return false;
        if (selectedRoot && isPathInsideRoot(safePath, selectedRoot)) {
          const prefix = selectedRoot.endsWith("/") ? selectedRoot : `${selectedRoot}/`;
          const relPath = safePath.startsWith(prefix) ? safePath.slice(prefix.length) : safePath;
          const ref = repoRegistry.refFor(selectedRoot);
          return open(buildFileTarget({ path: relPath, ref }));
        }
        return open(buildFileTarget({ path: safePath }));
      },
      [open, resolvedPath, parsed.path, selectedRoot, repoRegistry],
    );

    const handleSelectCodeLine = React.useCallback((lineNo, lineText) => {
      setCommentCtx((prev) => ({
        lineRange: `L${lineNo}`,
        quote: lineText,
        signal: prev.signal + 1,
      }));
    }, []);

    const handleSelectPdfQuote = React.useCallback(({ lineRange, quote }) => {
      setCommentCtx((prev) => ({ lineRange, quote, signal: prev.signal + 1 }));
    }, []);

    const renderCodeView = () =>
      h(CodeView, {
        lines,
        tokens,
        anchorLine: parsed.line,
        anchorEndLine: parsed.endLine,
        onSelectLine: handleSelectCodeLine,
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
          onSelectQuote: handleSelectPdfQuote,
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
          ? h("div", { className: "bwv-scroll bwv-json-tree" }, h(JsonNode, { value: parsedJson.data, depth: 0 }))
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
      fileKind === "markdown" || fileKind === "html" || fileKind === "json" || fileKind === "csv";

    const commentTargetUrl = React.useMemo(() => {
      if (isAbs) return "";
      const ref = selectedRoot ? opaqueRepoId(selectedRoot) : undefined;
      return buildFileTarget({
        path: parsed.path,
        ref,
        line: parsed.line,
        endLine: parsed.endLine,
      });
    }, [isAbs, selectedRoot, parsed.path, parsed.line, parsed.endLine]);

    return h(
      "div",
      { className: "bwv-panel" },
      h(
        "div",
        { className: "bwv-header" },
        h("span", { className: "bwv-title bwv-grow", title: resolvedPath || parsed.path }, baseName(parsed.path)),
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
        h("span", { className: "bwv-chip" }, fileKind.toUpperCase()),
        canToggleRaw
          ? h(
              "button",
              {
                type: "button",
                className: `bwv-btn ${rawMode ? "bwv-btn-active" : ""}`,
                onClick: () => setRawMode((v) => !v),
              },
              rawMode ? "Preview" : "Source",
            )
          : null,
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
      h("div", { className: "bwv-body" }, renderContent()),
      h(CommentStrip, {
        kind: "file",
        title: baseName(parsed.path),
        url: commentTargetUrl,
        filePath: isAbs ? baseName(parsed.path) : parsed.path,
        lineRange: commentCtx.lineRange,
        initialQuote: commentCtx.quote,
        openSignal: commentCtx.signal,
        scope: conversation.scope,
        channelId: conversation.channelId,
        threadRootId: conversation.threadRootId,
        composerBridge,
        host,
      }),
    );
  };
}
