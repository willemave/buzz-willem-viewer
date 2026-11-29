import { writeClipboard } from "../composer-bridge.js";
import { formatCommentBlock } from "../composer-bridge.js";
import { createPierreDiffView } from "../pierre.js";
import { createCommentKit, diffAnnotations, lineRangeLabel, renderDiffAnnotation, useComments } from "./comments.js";

const SPLIT_BREAKPOINT_PX = 760;
const RAIL_BREAKPOINT_PX = 880;

const STATUS_LETTER = Object.freeze({
  added: "A",
  deleted: "D",
  renamed: "R",
  copied: "C",
  modified: "M",
});

/**
 * Pure responsive diff workspace shared by GitDiffPanel and StaticDiffPanel.
 * Uses breakpoint buckets (0 / 1 / 2) on ResizeObserver to avoid 60 fps re-renders during drag resize.
 */
export function createDiffWorkspace(React, deps) {
  const h = React.createElement;
  const PierreDiffView = createPierreDiffView(React);
  const { CommentSurface, CommentSummary } = createCommentKit(React);
  const { CommentStrip } = deps;

  return function DiffWorkspace({
    headerControls,
    shareableLink,
    compareLabel,
    files,
    activeFile,
    onSelectFile,
    loadingFiles,
    bodyOverride,
    patchState,
    defaultDiffStyle,
    onOpenFile,
    onOpenSystem,
    actionError,
    conversation,
    composerBridge,
    host,
  }) {
    const panelRef = React.useRef(null);
    const copiedTimerRef = React.useRef(null);
    // 0: narrow (<760), 1: split (760..879), 2: split + docked rail (>=880)
    const [widthBucket, setWidthBucket] = React.useState(0);
    const [styleOverride, setStyleOverride] = React.useState(null);
    const [drawerOpen, setDrawerOpen] = React.useState(false);
    const [treeQuery, setTreeQuery] = React.useState("");
    const [copiedLink, setCopiedLink] = React.useState(false);
    const [commentCtx, setCommentCtx] = React.useState({
      filePath: "",
      lineRange: "",
      quote: "",
      signal: 0,
    });

    React.useEffect(() => {
      const el = panelRef.current;
      if (!el || typeof ResizeObserver === "undefined") return;
      const toBucket = (w) => (w >= RAIL_BREAKPOINT_PX ? 2 : w >= SPLIT_BREAKPOINT_PX ? 1 : 0);
      const ro = new ResizeObserver((entries) => {
        const width = entries[0]?.contentRect?.width || 520;
        setWidthBucket((prev) => {
          const next = toBucket(width);
          return prev === next ? prev : next;
        });
      });
      ro.observe(el);
      return () => ro.disconnect();
    }, []);

    React.useEffect(
      () => () => {
        if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      },
      [],
    );

    // Clear line-specific comment context when switching files.
    React.useEffect(() => {
      setCommentCtx((prev) =>
        prev.filePath || prev.lineRange || prev.quote
          ? { filePath: "", lineRange: "", quote: "", signal: prev.signal }
          : prev,
      );
    }, [activeFile]);

    const currentIndex = Math.max(
      0,
      files.findIndex((f) => f.path === activeFile),
    );
    const currentFile = files[currentIndex];

    const effectiveDiffStyle =
      styleOverride ||
      (defaultDiffStyle === "split" || defaultDiffStyle === "unified"
        ? defaultDiffStyle
        : widthBucket >= 1
          ? "split"
          : "unified");
    const dockRail = widthBucket >= 2 && files.length > 1;

    const totals = React.useMemo(() => {
      let add = 0;
      let del = 0;
      for (const f of files) {
        add += f.additions || 0;
        del += f.deletions || 0;
      }
      return { add, del };
    }, [files]);

    const filteredFiles = React.useMemo(() => {
      const q = treeQuery.trim().toLowerCase();
      if (!q) return files;
      return files.filter((f) => f.path.toLowerCase().includes(q));
    }, [files, treeQuery]);

    const handleCopyLink = async () => {
      if (!shareableLink) return;
      if (await writeClipboard(host, `[View diff](${shareableLink})`)) {
        setCopiedLink(true);
        if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = setTimeout(() => {
          copiedTimerRef.current = null;
          setCopiedLink(false);
        }, 1800);
      }
    };

    const commentKey = `diff:${compareLabel}|${currentFile?.path || ""}`;
    const { store: commentStore, comments, activeId } = useComments(React, commentKey);
    const handleSelectLines = React.useCallback(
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
    const annotations = React.useMemo(() => diffAnnotations(comments, activeId), [comments, activeId]);
    const renderAnnotation = React.useCallback(
      (annotation) => renderDiffAnnotation(annotation, (id) => commentStore.setActive(id)),
      [commentStore],
    );
    const sendDiffComments = async (list) => {
      const text = list
        .map((comment) =>
          formatCommentBlock({
            kind: "diff",
            title: compareLabel,
            url: shareableLink,
            filePath: comment.filePath,
            lineRange: lineRangeLabel(comment.lines),
            quote: comment.quote?.exact,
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
    };

    const renderFileTree = (className) =>
      h(
        "aside",
        { className },
        h(
          "div",
          { className: "bwv-tree-search" },
          h("input", {
            type: "search",
            className: "bwv-input",
            style: { width: "100%", boxSizing: "border-box" },
            placeholder: `Filter ${files.length} files…`,
            value: treeQuery,
            onChange: (e) => setTreeQuery(e.target.value),
          }),
        ),
        h(
          "div",
          { className: "bwv-tree-list" },
          filteredFiles.map((f) =>
            h(
              "button",
              {
                key: f.path,
                type: "button",
                className: "bwv-tree-item",
                "data-active": currentFile?.path === f.path ? "true" : "false",
                onClick: () => {
                  onSelectFile(f.path);
                  setDrawerOpen(false);
                },
                title: f.from ? `${f.from} → ${f.path}` : f.path,
              },
              h(
                "span",
                { className: `bwv-status-badge bwv-status-${f.status}` },
                STATUS_LETTER[f.status] || "M",
              ),
              h("span", { className: "bwv-tree-path" }, f.path),
              !f.binary && (f.additions > 0 || f.deletions > 0)
                ? h(
                    "span",
                    { className: "bwv-row", style: { gap: "3px", flexShrink: 0 } },
                    f.additions > 0 ? h("span", { className: "bwv-stat-add" }, `+${f.additions}`) : null,
                    f.deletions > 0 ? h("span", { className: "bwv-stat-del" }, `-${f.deletions}`) : null,
                  )
                : null,
            ),
          ),
        ),
      );

    const renderMainBody = () => {
      if (bodyOverride) return bodyOverride;
      if (loadingFiles) return h("div", { className: "bwv-empty" }, "Loading diff…");
      if (!currentFile) {
        return h("div", { className: "bwv-empty" }, `No changed files in ${compareLabel || "this comparison"}.`);
      }
      if (patchState.kind === "binary") {
        return h("div", { className: "bwv-empty" }, `Binary file (${currentFile.path}): no text diff.`);
      }
      if (patchState.kind === "truncated") {
        return h(
          "div",
          { className: "bwv-scroll" },
          h(
            "div",
            { className: "bwv-muted", style: { marginBottom: "8px" } },
            `${currentFile.path} exceeded the diff size limit — showing truncated preview:`,
          ),
          h("pre", { className: "bwv-raw-diff" }, patchState.patch),
        );
      }
      if (patchState.kind === "error") {
        return h("div", { className: "bwv-error", role: "alert" }, patchState.error);
      }
      if (patchState.kind === "loading") {
        return h("div", { className: "bwv-empty" }, `Loading patch for ${currentFile.path}…`);
      }
      return h(PierreDiffView, {
        patch: patchState.patch || "",
        filePath: currentFile.path,
        diffStyle: effectiveDiffStyle,
        onSelectLines: handleSelectLines,
        annotations,
        renderAnnotation,
      });
    };

    return h(
      "div",
      { ref: panelRef, className: "bwv-panel" },
      h(
        "div",
        { className: "bwv-header" },
        headerControls,
        shareableLink
          ? h(
              "button",
              {
                type: "button",
                className: "bwv-btn",
                onClick: () => void handleCopyLink(),
                title: "Copy clickable Markdown diff link",
              },
              copiedLink ? "Copied" : "Copy link",
            )
          : null,
      ),
      h(
        "div",
        { className: "bwv-subbar" },
        h(
          "div",
          { className: "bwv-row bwv-grow" },
          !dockRail && files.length > 0
            ? h(
                "button",
                {
                  type: "button",
                  className: `bwv-btn ${drawerOpen ? "bwv-btn-active" : ""}`,
                  onClick: () => setDrawerOpen((v) => !v),
                },
                `Files (${files.length})`,
              )
            : null,
          files.length > 0
            ? h(
                "select",
                {
                  className: "bwv-select bwv-grow",
                  "aria-label": "Changed file",
                  value: currentFile?.path || "",
                  onChange: (e) => onSelectFile(e.target.value),
                },
                files.map((f) =>
                  h("option", { key: f.path, value: f.path }, `${f.path} (+${f.additions} -${f.deletions})`),
                ),
              )
            : h("span", { className: "bwv-muted" }, loadingFiles ? "Scanning changes…" : "Clean — 0 changed files"),
          files.length > 1
            ? h(
                React.Fragment,
                null,
                h(
                  "button",
                  {
                    type: "button",
                    className: "bwv-btn",
                    disabled: currentIndex <= 0,
                    onClick: () => onSelectFile(files[currentIndex - 1].path),
                    "aria-label": "Previous file",
                  },
                  "‹",
                ),
                h(
                  "button",
                  {
                    type: "button",
                    className: "bwv-btn",
                    disabled: currentIndex >= files.length - 1,
                    onClick: () => onSelectFile(files[currentIndex + 1].path),
                    "aria-label": "Next file",
                  },
                  "›",
                ),
              )
            : null,
        ),
        h(
          "div",
          { className: "bwv-row" },
          files.length > 0
            ? h(
                "span",
                { className: "bwv-row", style: { gap: "4px" } },
                h("span", { className: "bwv-stat-add" }, `+${totals.add}`),
                h("span", { className: "bwv-stat-del" }, `-${totals.del}`),
              )
            : null,
          h(
            "button",
            {
              type: "button",
              className: `bwv-btn ${effectiveDiffStyle === "unified" ? "bwv-btn-active" : ""}`,
              onClick: () => setStyleOverride("unified"),
            },
            "Unified",
          ),
          h(
            "button",
            {
              type: "button",
              className: `bwv-btn ${effectiveDiffStyle === "split" ? "bwv-btn-active" : ""}`,
              onClick: () => setStyleOverride("split"),
            },
            "Split",
          ),
          onOpenFile && currentFile && currentFile.status !== "deleted"
            ? h(
                "button",
                { type: "button", className: "bwv-btn", onClick: () => onOpenFile(currentFile) },
                "Open file",
              )
            : null,
          onOpenSystem && currentFile && currentFile.status !== "deleted"
            ? h(
                "button",
                {
                  type: "button",
                  className: "bwv-btn",
                  title: "Open in macOS default app",
                  onClick: () => void onOpenSystem(currentFile),
                },
                "Open in system app",
              )
            : null,
        ),
      ),
      actionError ? h("div", { className: "bwv-error", role: "alert" }, actionError) : null,
      h(
        "div",
        { className: "bwv-body" },
        dockRail ? renderFileTree("bwv-tree-rail") : null,
        !dockRail && drawerOpen && files.length > 0 ? renderFileTree("bwv-tree-drawer") : null,
        h(
          CommentSurface,
          { fileKey: commentKey, mode: "diff", send: sendDiffComments },
          h("div", { className: "bwv-scroll bwv-scroll-flush" }, renderMainBody()),
        ),
      ),
      h(CommentStrip, {
        extraActions: h(CommentSummary, { fileKey: commentKey, send: sendDiffComments }),
        kind: "diff",
        title: compareLabel,
        url: shareableLink,
        filePath: commentCtx.filePath || currentFile?.path || "",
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
