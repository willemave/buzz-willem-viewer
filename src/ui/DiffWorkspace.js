import { formatCommentBlock, writeClipboard } from "../composer-bridge.js";
import { createPierreDiffView } from "../pierre.js";
import { createCommentKit, diffAnnotations, lineRangeLabel, renderDiffAnnotation, useComments } from "./comments.js";
import { createIcons } from "./icons.js";
import { useDeferredFilter } from "./StructuredViews.js";

const SPLIT_BREAKPOINT_PX = 760;
const RAIL_BREAKPOINT_PX = 880;
const EAGER_DIFF_FILES = 6;
const EMPTY_ANNOTATIONS = Object.freeze([]);

const STATUS_LETTER = Object.freeze({
  added: "A",
  deleted: "D",
  renamed: "R",
  copied: "C",
  modified: "M",
});

/**
 * Pure responsive diff workspace shared by GitDiffPanel and StaticDiffPanel.
 * Shows all changed files stacked in the main view by default with per-file and bulk expand/collapse.
 */
export function createDiffWorkspace(React, sharedIcons) {
  const h = React.createElement;
  const icons = sharedIcons?.copy ? sharedIcons : createIcons(React);
  const PierreDiffView = createPierreDiffView(React);
  const { CommentSurface, CommentSummary } = createCommentKit(React);

  function DiffFileSectionInner({
    file,
    index,
    collapsed,
    patchState,
    diffStyle,
    annotations,
    renderAnnotation,
    onSelectLines,
    onToggle,
    onOpenFile,
    onOpenSystem,
    onRequestPatch,
    observeSection,
    registerSectionRef,
  }) {
    const sectionRef = React.useRef(null);
    const [showTruncatedPreview, setShowTruncatedPreview] = React.useState(false);

    const setRefs = React.useCallback(
      (node) => {
        sectionRef.current = node;
        registerSectionRef(file.path, node);
      },
      [file.path, registerSectionRef],
    );

    // Load expanded patches eagerly for the top files and lazily via one shared IntersectionObserver for lower files.
    React.useEffect(() => {
      if (collapsed || file.binary || !onRequestPatch || patchState) return undefined;
      if (index < EAGER_DIFF_FILES || typeof IntersectionObserver !== "function") {
        onRequestPatch(file);
        return undefined;
      }
      const el = sectionRef.current;
      if (!el || !observeSection) return undefined;
      return observeSection(el, file);
    }, [collapsed, file, index, observeSection, onRequestPatch, patchState]);

    const handleFileLines = React.useCallback(
      (sel) => onSelectLines({ ...sel, filePath: file.path }),
      [onSelectLines, file.path],
    );

    const displayPath = file.from ? `${file.from} → ${file.path}` : file.path;
    const estimatedPlaceholderHeight = Math.min(520, Math.max(48, ((file.additions || 0) + (file.deletions || 0)) * 20));

    const renderBody = () => {
      if (collapsed) return null;
      if (file.binary || patchState?.kind === "binary") {
        return h("div", { className: "bwv-diff-file-empty" }, "Binary file — no text diff.");
      }
      if (!patchState || patchState.kind === "idle" || patchState.kind === "loading") {
        return h(
          "div",
          { className: "bwv-diff-file-empty", style: { minHeight: `${estimatedPlaceholderHeight}px` } },
          `Loading diff for ${file.path}…`,
        );
      }
      if (patchState.kind === "error") {
        return h(
          "div",
          { className: "bwv-error bwv-row", role: "alert" },
          h("span", { className: "bwv-grow" }, patchState.error || "Failed to load diff."),
          onRequestPatch
            ? h(
                "button",
                {
                  type: "button",
                  className: "bwv-btn",
                  onClick: () => onRequestPatch(file, { force: true, priority: true }),
                },
                "Retry",
              )
            : null,
        );
      }
      if (patchState.kind === "truncated") {
        const limitLabel = patchState.full ? "16 MB" : "1 MB";
        return h(
          "div",
          { className: "bwv-diff-file-body" },
          h(
            "div",
            { className: "bwv-diff-file-empty bwv-row" },
            h(
              "span",
              { className: "bwv-grow" },
              patchState.full
                ? `Diff exceeds ${limitLabel} — too large to render in full.`
                : `Large diff (> ${limitLabel}) — skipped to keep scrolling smooth.`,
            ),
            !patchState.full && onRequestPatch
              ? h(
                  "button",
                  {
                    type: "button",
                    className: "bwv-btn",
                    onClick: () => onRequestPatch(file, { force: true, priority: true, full: true }),
                  },
                  "Load full diff",
                )
              : null,
            patchState.patch
              ? h(
                  "button",
                  {
                    type: "button",
                    className: "bwv-btn bwv-btn-ghost",
                    onClick: () => setShowTruncatedPreview((v) => !v),
                  },
                  showTruncatedPreview ? "Hide preview" : "Show preview",
                )
              : null,
          ),
          showTruncatedPreview && patchState.patch ? h("pre", { className: "bwv-raw-diff" }, patchState.patch) : null,
        );
      }
      return h(PierreDiffView, {
        patch: patchState.patch || "",
        filePath: file.path,
        diffStyle,
        onSelectLines: handleFileLines,
        annotations,
        renderAnnotation,
      });
    };

    return h(
      "section",
      {
        ref: setRefs,
        className: "bwv-diff-file",
        "data-file-path": file.path,
        "data-collapsed": collapsed ? "true" : "false",
      },
      h(
        "div",
        { className: "bwv-diff-file-head" },
        h(
          "button",
          {
            type: "button",
            className: "bwv-diff-file-toggle",
            "aria-expanded": !collapsed,
            onClick: () => onToggle(file.path),
            title: displayPath,
          },
          collapsed ? icons.chevronRight() : icons.chevronDown(),
          h(
            "span",
            { className: `bwv-status-badge bwv-status-${file.status}` },
            STATUS_LETTER[file.status] || "M",
          ),
          h("span", { className: "bwv-diff-file-path" }, displayPath),
          file.binary
            ? h("span", { className: "bwv-meta" }, "binary")
            : file.additions > 0 || file.deletions > 0
              ? h(
                  "span",
                  { className: "bwv-row", style: { gap: "4px", flexShrink: 0 } },
                  file.additions > 0 ? h("span", { className: "bwv-stat-add" }, `+${file.additions}`) : null,
                  file.deletions > 0 ? h("span", { className: "bwv-stat-del" }, `-${file.deletions}`) : null,
                )
              : null,
        ),
        (onOpenFile || onOpenSystem) && file.status !== "deleted"
          ? h(
              "div",
              { className: "bwv-diff-file-actions" },
              onOpenFile
                ? h(
                    "button",
                    {
                      type: "button",
                      className: "bwv-btn bwv-btn-ghost",
                      title: `Open ${file.path} in viewer`,
                      onClick: () => onOpenFile(file),
                    },
                    icons.file(),
                    "File",
                  )
                : null,
              onOpenSystem
                ? h(
                    "button",
                    {
                      type: "button",
                      className: "bwv-btn bwv-btn-ghost",
                      title: `Open ${file.path} in macOS default app`,
                      onClick: () => void onOpenSystem(file),
                    },
                    icons.external(),
                    "Open",
                  )
                : null,
            )
          : null,
      ),
      collapsed ? null : h("div", { className: "bwv-diff-file-body" }, renderBody()),
    );
  }

  const DiffFileSection = React.memo ? React.memo(DiffFileSectionInner) : DiffFileSectionInner;

  return function DiffWorkspace({
    headerControls,
    shareableLink,
    linkForFile,
    commentScope,
    compareLabel,
    files,
    activeFile,
    onSelectFile,
    initialScrollFile,
    loadingFiles,
    bodyOverride,
    patchesByPath,
    onRequestPatch,
    onCancelPatches,
    defaultDiffStyle,
    onOpenFile,
    onOpenSystem,
    actionError,
    conversation,
    composerBridge,
    host,
  }) {
    const panelRef = React.useRef(null);
    const scrollRef = React.useRef(null);
    const stackRef = React.useRef(null);
    const fileRefs = React.useRef(new Map());
    const copiedTimerRef = React.useRef(null);
    const scrollRafRef = React.useRef(0);
    const pendingScrollRef = React.useRef(null);
    const scrolledInitialRef = React.useRef("");
    const prevAnnotationsByFileRef = React.useRef(new Map());
    // 0: narrow (<760), 1: split (760..879), 2: split + docked rail (>=880)
    const [widthBucket, setWidthBucket] = React.useState(0);
    const [styleOverride, setStyleOverride] = React.useState(null);
    const [drawerOpen, setDrawerOpen] = React.useState(false);
    const [treeQuery, setTreeQuery] = React.useState("");
    const deferredTreeQuery = useDeferredFilter(React, treeQuery);
    const [copiedLink, setCopiedLink] = React.useState(false);
    const [collapsedPaths, setCollapsedPaths] = React.useState(() => new Set());
    const collapsedPathsRef = React.useRef(collapsedPaths);
    collapsedPathsRef.current = collapsedPaths;
    const patchesByPathRef = React.useRef(patchesByPath);
    patchesByPathRef.current = patchesByPath;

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
        if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current);
      },
      [],
    );

    // Reset collapse state when switching to a different repo/comparison so new diffs open expanded.
    React.useEffect(() => {
      setCollapsedPaths(new Set());
      pendingScrollRef.current = null;
    }, [commentScope]);

    const registerSectionRef = React.useCallback((path, node) => {
      if (node) fileRefs.current.set(path, node);
      else fileRefs.current.delete(path);
    }, []);

    // One shared IntersectionObserver across all off-screen file sections instead of N observers.
    const ioRef = React.useRef(null);
    const ioTargetsRef = React.useRef(new Map());
    const onRequestPatchRef = React.useRef(onRequestPatch);
    onRequestPatchRef.current = onRequestPatch;

    React.useEffect(() => {
      if (typeof IntersectionObserver !== "function") return undefined;
      const observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const file = ioTargetsRef.current.get(entry.target);
            if (!file) continue;
            observer.unobserve(entry.target);
            ioTargetsRef.current.delete(entry.target);
            onRequestPatchRef.current?.(file);
          }
        },
        { root: scrollRef.current || null, rootMargin: "300px 0px" },
      );
      ioRef.current = observer;
      for (const el of ioTargetsRef.current.keys()) observer.observe(el);
      return () => {
        observer.disconnect();
        if (ioRef.current === observer) ioRef.current = null;
      };
    }, [commentScope]);

    const observeSection = React.useCallback((el, file) => {
      ioTargetsRef.current.set(el, file);
      ioRef.current?.observe(el);
      return () => {
        ioTargetsRef.current.delete(el);
        ioRef.current?.unobserve(el);
      };
    }, []);

    const alignScrollTarget = React.useCallback((path) => {
      const scroller = scrollRef.current;
      const targetEl = fileRefs.current.get(path);
      if (!scroller || !targetEl) return;
      const top =
        targetEl.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
      scroller.scrollTop = Math.max(0, top);
    }, []);

    const scrollFileIntoView = React.useCallback(
      (path) => {
        pendingScrollRef.current = { path, until: Date.now() + 2500 };
        if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = requestAnimationFrame(() => {
          scrollRafRef.current = 0;
          alignScrollTarget(path);
        });
      },
      [alignScrollTarget],
    );

    // Keep jumped-to file pinned in view while earlier patches expand above it in WKWebView,
    // releasing immediately if the user starts scrolling manually.
    React.useEffect(() => {
      const scroller = scrollRef.current;
      const stack = stackRef.current;
      if (!scroller) return undefined;
      const clearPending = () => {
        pendingScrollRef.current = null;
      };
      scroller.addEventListener("wheel", clearPending, { passive: true });
      scroller.addEventListener("pointerdown", clearPending, { passive: true });
      scroller.addEventListener("touchstart", clearPending, { passive: true });
      const ro =
        stack && typeof ResizeObserver === "function"
          ? new ResizeObserver(() => {
              const pending = pendingScrollRef.current;
              if (!pending) return;
              if (Date.now() > pending.until) {
                pendingScrollRef.current = null;
                return;
              }
              alignScrollTarget(pending.path);
            })
          : null;
      if (stack) ro?.observe(stack);
      return () => {
        scroller.removeEventListener("wheel", clearPending);
        scroller.removeEventListener("pointerdown", clearPending);
        scroller.removeEventListener("touchstart", clearPending);
        ro?.disconnect();
      };
    }, [alignScrollTarget, files.length, loadingFiles, bodyOverride]);

    // Jump directly to a deep-linked ?file=... section once when the panel opens.
    React.useEffect(() => {
      if (!initialScrollFile || loadingFiles || bodyOverride || files.length === 0) return;
      if (scrolledInitialRef.current === initialScrollFile) return;
      const match = files.find((f) => f.path === initialScrollFile);
      if (!match) return;
      scrolledInitialRef.current = initialScrollFile;
      if (!match.binary) onRequestPatch?.(match, { priority: true });
      scrollFileIntoView(initialScrollFile);
    }, [bodyOverride, files, initialScrollFile, loadingFiles, onRequestPatch, scrollFileIntoView]);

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
      const q = deferredTreeQuery.toLowerCase();
      if (!q) return files;
      return files.filter((f) => f.path.toLowerCase().includes(q));
    }, [files, deferredTreeQuery]);

    const allExpanded = files.length === 0 || files.every((f) => !collapsedPaths.has(f.path));
    const allCollapsed = files.length > 0 && files.every((f) => collapsedPaths.has(f.path));

    const toggleFile = React.useCallback(
      (path) => {
        const collapsing = !collapsedPathsRef.current.has(path);
        setCollapsedPaths((prev) => {
          const next = new Set(prev);
          if (next.has(path)) next.delete(path);
          else next.add(path);
          return next;
        });
        if (collapsing) onCancelPatches?.([path]);
        onSelectFile(path);
      },
      [onCancelPatches, onSelectFile],
    );

    const expandAll = React.useCallback(() => {
      setCollapsedPaths(new Set());
    }, []);

    const collapseAll = React.useCallback(() => {
      const allPaths = files.map((f) => f.path);
      onCancelPatches?.(allPaths);
      setCollapsedPaths(new Set(allPaths));
    }, [files, onCancelPatches]);

    const jumpToFile = React.useCallback(
      (path) => {
        onSelectFile(path);
        const match = files.find((f) => f.path === path);
        if (match && !match.binary && !patchesByPathRef.current?.get(path)) {
          onRequestPatch?.(match, { priority: true });
        }
        setCollapsedPaths((prev) => {
          if (!prev.has(path)) return prev;
          const next = new Set(prev);
          next.delete(path);
          return next;
        });
        scrollFileIntoView(path);
      },
      [files, onRequestPatch, onSelectFile, scrollFileIntoView],
    );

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

    // Scope comments to the whole comparison so reviewers can comment across multiple files at once.
    const commentKey = `diff:${commentScope || shareableLink || compareLabel}`;
    const { store: commentStore, comments, activeId } = useComments(React, commentKey);
    const handleSelectLines = React.useCallback(
      (sel) => {
        if (sel.filePath) onSelectFile(sel.filePath);
        commentStore.add({
          kind: "diff",
          filePath: sel.filePath,
          side: sel.side,
          lines: [sel.start, sel.end],
          quote: { exact: sel.quote },
        });
      },
      [commentStore, onSelectFile],
    );
    const annotationsByFile = React.useMemo(() => {
      const prevMap = prevAnnotationsByFileRef.current;
      const grouped = new Map();
      for (const ann of diffAnnotations(comments, activeId)) {
        const key = ann.metadata?.filePath || "";
        let list = grouped.get(key);
        if (!list) {
          list = [];
          grouped.set(key, list);
        }
        list.push(ann);
      }
      // Reuse identical per-file arrays so typing in one file's popover does not rerender other Pierre diffs.
      const nextMap = new Map();
      for (const [key, list] of grouped.entries()) {
        const prev = prevMap.get(key);
        const unchanged =
          prev &&
          prev.length === list.length &&
          prev.every((a, i) => {
            const b = list[i];
            return (
              a.side === b.side &&
              a.lineNumber === b.lineNumber &&
              a.metadata?.id === b.metadata?.id &&
              a.metadata?.note === b.metadata?.note &&
              a.metadata?.status === b.metadata?.status &&
              a.metadata?.active === b.metadata?.active
            );
          });
        nextMap.set(key, unchanged ? prev : list);
      }
      prevAnnotationsByFileRef.current = nextMap;
      return nextMap;
    }, [comments, activeId]);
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
            url: linkForFile ? linkForFile(comment.filePath, comment.lines?.[0]) : shareableLink,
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
                  jumpToFile(f.path);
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
      if (files.length === 0) {
        return h("div", { className: "bwv-empty" }, `No changed files in ${compareLabel || "this comparison"}.`);
      }
      return h(
        "div",
        { ref: stackRef, className: "bwv-diff-stack" },
        files.map((file, index) =>
          h(DiffFileSection, {
            key: file.path,
            file,
            index,
            collapsed: collapsedPaths.has(file.path),
            patchState: patchesByPath?.get(file.path) || null,
            diffStyle: effectiveDiffStyle,
            annotations: annotationsByFile.get(file.path) || EMPTY_ANNOTATIONS,
            renderAnnotation,
            onSelectLines: handleSelectLines,
            onToggle: toggleFile,
            onOpenFile,
            onOpenSystem,
            onRequestPatch,
            observeSection,
            registerSectionRef,
          }),
        ),
      );
    };

    return h(
      "div",
      { ref: panelRef, className: "bwv-panel" },
      h(
        "div",
        { className: "bwv-header bwv-header-wrap" },
        headerControls,
        shareableLink
          ? h(
              "button",
              {
                type: "button",
                className: `bwv-btn bwv-btn-ghost ${copiedLink ? "bwv-btn-success" : ""}`,
                onClick: () => void handleCopyLink(),
                title: "Copy clickable Markdown diff link",
              },
              copiedLink ? icons.check() : icons.copy(),
              copiedLink ? "Copied" : "Link",
            )
          : null,
      ),
      h(
        "div",
        { className: "bwv-subbar bwv-subbar-wrap" },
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
                  "aria-label": "Jump to changed file",
                  value: currentFile?.path || "",
                  onChange: (e) => jumpToFile(e.target.value),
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
                    onClick: () => jumpToFile(files[currentIndex - 1].path),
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
                    onClick: () => jumpToFile(files[currentIndex + 1].path),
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
          files.length > 0
            ? h(
                React.Fragment,
                null,
                h("span", { className: "bwv-sep", "aria-hidden": "true" }),
                h(
                  "button",
                  {
                    type: "button",
                    className: "bwv-btn bwv-btn-ghost",
                    disabled: allExpanded,
                    onClick: expandAll,
                    title: "Expand all changed files",
                  },
                  files.length > 1 ? "Expand all" : "Expand",
                ),
                h(
                  "button",
                  {
                    type: "button",
                    className: "bwv-btn bwv-btn-ghost",
                    disabled: allCollapsed,
                    onClick: collapseAll,
                    title: "Collapse all changed files",
                  },
                  files.length > 1 ? "Collapse all" : "Collapse",
                ),
              )
            : null,
          h(
            "div",
            { className: "bwv-segmented", role: "tablist", "aria-label": "Diff layout" },
            h(
              "button",
              {
                type: "button",
                role: "tab",
                "aria-selected": effectiveDiffStyle === "unified",
                "data-active": effectiveDiffStyle === "unified" ? "true" : "false",
                className: "bwv-seg-btn",
                onClick: () => setStyleOverride("unified"),
              },
              "Unified",
            ),
            h(
              "button",
              {
                type: "button",
                role: "tab",
                "aria-selected": effectiveDiffStyle === "split",
                "data-active": effectiveDiffStyle === "split" ? "true" : "false",
                className: "bwv-seg-btn",
                onClick: () => setStyleOverride("split"),
              },
              "Split",
            ),
          ),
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
          h("div", { ref: scrollRef, className: "bwv-scroll bwv-scroll-flush" }, renderMainBody()),
        ),
      ),
      h(CommentSummary, { fileKey: commentKey, send: sendDiffComments }),
    );
  };
}
