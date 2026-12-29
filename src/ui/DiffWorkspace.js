import { formatCommentBlock } from "../composer-bridge.js";
import { createPierreDiffView, findDiffLineElement } from "../pierre.js";
import { scrollStore, usePersistentScroll } from "../scroll-store.js";
import {
  clampDiffRailWidth,
  DEFAULT_DIFF_RAIL_WIDTH,
  MAX_DIFF_RAIL_WIDTH,
  MIN_DIFF_RAIL_WIDTH,
} from "../settings.js";
import { isTestDiffFile } from "../test-files.js";
import {
  conversationCommentKey,
  createCommentKit,
  diffAnnotations,
  lineRangeLabel,
  renderDiffAnnotation,
  useComments,
} from "./comments.js";
import { useCopyFeedback, useDeferredFilter } from "./hooks.js";
import { createIcons } from "./icons.js";

const SPLIT_BREAKPOINT_PX = 760;
const RAIL_BREAKPOINT_PX = 880;
const EAGER_DIFF_FILES = 6;
// Very large diffs render in steps so each patch batch re-renders a bounded number of sections and rail rows.
const DIFF_RENDER_STEP = 200;
const RAIL_RENDER_LIMIT = 500;
const EMPTY_ANNOTATIONS = Object.freeze([]);

const STATUS_LETTER = Object.freeze({
  added: "A",
  deleted: "D",
  renamed: "R",
  copied: "C",
  modified: "M",
});

function resolveFileStats(file, patchState) {
  if (file.binary || patchState?.kind === "binary") {
    return { binary: true, known: true, additions: 0, deletions: 0 };
  }
  if (file.untracked) {
    if (patchState?.kind === "ready" && typeof patchState.additions === "number") {
      return { binary: false, known: true, additions: patchState.additions, deletions: 0 };
    }
    return { binary: false, known: false, additions: null, deletions: null };
  }
  return {
    binary: false,
    known: true,
    additions: file.additions || 0,
    deletions: file.deletions || 0,
  };
}

function formatPickerLabel(file, stats) {
  if (stats?.binary) return `${file.path} (binary)`;
  if (!stats?.known) return file.path;
  return `${file.path} (+${stats.additions} -${stats.deletions})`;
}

function splitTreePath(path) {
  const slash = path.lastIndexOf("/");
  if (slash < 0) return { name: path, dir: "" };
  return { name: path.slice(slash + 1), dir: path.slice(0, slash) };
}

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
    overflow,
    annotations,
    renderAnnotation,
    onSelectLines,
    onToggle,
    onOpenFile,
    onOpenSystem,
    onRequestPatch,
    onPatchRendered,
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
    const handleRendered = React.useCallback(
      () => onPatchRendered?.(file.path),
      [onPatchRendered, file.path],
    );

    const stats = resolveFileStats(file, patchState);
    const displayPath = file.from ? `${file.from} → ${file.path}` : file.path;
    const estimatedPlaceholderHeight = Math.min(
      520,
      Math.max(48, ((stats.additions || 0) + (stats.deletions || 0)) * 20),
    );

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
              patchState.message ||
                (patchState.full
                  ? `Diff exceeds ${limitLabel} — too large to render in full.`
                  : `Large diff (> ${limitLabel}) — skipped to keep scrolling smooth.`),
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
          showTruncatedPreview && patchState.patch
            ? h("pre", { className: "bwv-raw-diff", "data-wrap": overflow === "wrap" ? "true" : "false" }, patchState.patch)
            : null,
        );
      }
      return h(PierreDiffView, {
        patch: patchState.patch || "",
        filePath: file.path,
        diffStyle,
        overflow,
        onSelectLines: handleFileLines,
        annotations,
        renderAnnotation,
        onRendered: handleRendered,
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
          stats.binary
            ? h("span", { className: "bwv-meta" }, "binary")
            : stats.known && (stats.additions > 0 || stats.deletions > 0)
              ? h(
                  "span",
                  { className: "bwv-row", style: { gap: "4px", flexShrink: 0 } },
                  stats.additions > 0 ? h("span", { className: "bwv-stat-add" }, `+${stats.additions}`) : null,
                  stats.deletions > 0 ? h("span", { className: "bwv-stat-del" }, `-${stats.deletions}`) : null,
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
    summaryBanner,
    shareableLink,
    linkForFile,
    commentScope,
    compareLabel,
    files,
    filesMayBeTruncated = false,
    activeFile,
    onSelectFile,
    initialScrollFile,
    initialScrollLine,
    initialScrollSide,
    loadingFiles,
    bodyOverride,
    patchesByPath,
    onRequestPatch,
    onCancelPatches,
    defaultDiffStyle,
    wrapDiffLines = false,
    onWrapDiffLinesChange = null,
    hideTestFiles = false,
    onHideTestFilesChange = null,
    diffRailWidth = DEFAULT_DIFF_RAIL_WIDTH,
    onDiffRailWidthChange = null,
    diffRailCollapsed = false,
    onDiffRailCollapsedChange = null,
    onOpenFile,
    onOpenSystem,
    actionError,
    conversation,
    composerBridge,
    host,
  }) {
    const panelRef = React.useRef(null);
    const railRef = React.useRef(null);
    const scrollRef = React.useRef(null);
    const stackRef = React.useRef(null);
    const fileRefs = React.useRef(new Map());
    const scrollRafRef = React.useRef(0);
    const dragCleanupRef = React.useRef(null);
    const pendingScrollRef = React.useRef(null);
    const scrolledInitialRef = React.useRef("");
    const prevAnnotationsByFileRef = React.useRef(new Map());
    // 0: narrow (<760), 1: split (760..879), 2: split + docked rail (>=880)
    const [widthBucket, setWidthBucket] = React.useState(0);
    const [styleOverride, setStyleOverride] = React.useState(null);
    const [localWrapLines, setLocalWrapLines] = React.useState(Boolean(wrapDiffLines));
    const [localHideTests, setLocalHideTests] = React.useState(Boolean(hideTestFiles));
    const [localRailWidth, setLocalRailWidth] = React.useState(() => clampDiffRailWidth(diffRailWidth));
    const [dragRailWidth, setDragRailWidth] = React.useState(null);
    const [localRailCollapsed, setLocalRailCollapsed] = React.useState(Boolean(diffRailCollapsed));
    const [dismissedAnchor, setDismissedAnchor] = React.useState("");
    const [drawerOpen, setDrawerOpen] = React.useState(false);
    const [treeQuery, setTreeQuery] = React.useState("");
    const deferredTreeQuery = useDeferredFilter(React, treeQuery);
    const [copiedLink, copyLink] = useCopyFeedback(React, 1800);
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
        if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current);
        dragCleanupRef.current?.();
      },
      [],
    );

    // Reset collapse state when switching to a different repo/comparison so new diffs open expanded.
    React.useEffect(() => {
      setCollapsedPaths(new Set());
      setDismissedAnchor("");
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

    const alignScrollTarget = React.useCallback((path, line, side) => {
      const scroller = scrollRef.current;
      const targetEl = fileRefs.current.get(path);
      if (!scroller || !targetEl) return false;
      const lineEl = line ? findDiffLineElement(targetEl, line, side) : null;
      if (lineEl) {
        const offset = Math.floor((scroller.clientHeight || 0) / 3);
        const top =
          lineEl.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - offset;
        scroller.scrollTop = Math.max(0, top);
        return true;
      }
      const top =
        targetEl.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
      scroller.scrollTop = Math.max(0, top);
      return !line;
    }, []);

    const scrollFileIntoView = React.useCallback(
      (path, line, side) => {
        pendingScrollRef.current = { path, line: line || 0, side: side || "additions", until: Date.now() + 3000 };
        if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = requestAnimationFrame(() => {
          scrollRafRef.current = 0;
          alignScrollTarget(path, line, side);
        });
      },
      [alignScrollTarget],
    );

    const handlePatchRendered = React.useCallback(
      (path) => {
        const pending = pendingScrollRef.current;
        if (!pending || pending.path !== path) return;
        if (Date.now() > pending.until) {
          pendingScrollRef.current = null;
          return;
        }
        if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = requestAnimationFrame(() => {
          scrollRafRef.current = 0;
          alignScrollTarget(pending.path, pending.line, pending.side);
        });
      },
      [alignScrollTarget],
    );

    const effectiveHideTests = onHideTestFilesChange ? Boolean(hideTestFiles) : localHideTests;
    const pinnedAnchorFile = initialScrollFile && dismissedAnchor !== initialScrollFile ? initialScrollFile : "";
    const toggleHideTests = React.useCallback(() => {
      setDismissedAnchor(initialScrollFile || "");
      const next = !effectiveHideTests;
      if (onHideTestFilesChange) onHideTestFilesChange(next);
      else setLocalHideTests(next);
    }, [effectiveHideTests, initialScrollFile, onHideTestFilesChange]);

    const { visibleFiles, testFileCount, hiddenTestPaths } = React.useMemo(() => {
      let count = 0;
      const hidden = [];
      const visible = [];
      for (const file of files) {
        const isTest = isTestDiffFile(file);
        if (isTest) count += 1;
        if (effectiveHideTests && isTest && file.path !== pinnedAnchorFile) hidden.push(file.path);
        else visible.push(file);
      }
      return { visibleFiles: visible, testFileCount: count, hiddenTestPaths: hidden };
    }, [files, effectiveHideTests, pinnedAnchorFile]);
    const hiddenTestCount = hiddenTestPaths.length;

    React.useEffect(() => {
      if (hiddenTestPaths.length > 0) onCancelPatches?.(hiddenTestPaths);
    }, [hiddenTestPaths, onCancelPatches]);

    // Keep jumped-to file/line pinned in view while earlier patches expand above it in WKWebView,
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
              alignScrollTarget(pending.path, pending.line, pending.side);
            })
          : null;
      if (stack) ro?.observe(stack);
      return () => {
        scroller.removeEventListener("wheel", clearPending);
        scroller.removeEventListener("pointerdown", clearPending);
        scroller.removeEventListener("touchstart", clearPending);
        ro?.disconnect();
      };
    }, [alignScrollTarget, visibleFiles.length, loadingFiles, bodyOverride]);

    // Jump directly to a deep-linked ?file=...&line=... section once when the panel opens.
    React.useEffect(() => {
      if (!initialScrollFile || loadingFiles || bodyOverride || visibleFiles.length === 0) return;
      const anchorKey = `${initialScrollFile}:${initialScrollLine || ""}:${initialScrollSide || ""}`;
      if (scrolledInitialRef.current === anchorKey) return;
      const match = visibleFiles.find((f) => f.path === initialScrollFile);
      if (!match) return;
      scrolledInitialRef.current = anchorKey;
      if (!match.binary) onRequestPatch?.(match, { priority: true });
      scrollFileIntoView(initialScrollFile, initialScrollLine, initialScrollSide);
    }, [
      bodyOverride,
      visibleFiles,
      initialScrollFile,
      initialScrollLine,
      initialScrollSide,
      loadingFiles,
      onRequestPatch,
      scrollFileIntoView,
    ]);

    const currentIndex = Math.max(
      0,
      visibleFiles.findIndex((f) => f.path === activeFile),
    );
    const currentFile = visibleFiles[currentIndex];

    const commentKey = conversationCommentKey(conversation, `diff:${commentScope || shareableLink || compareLabel}`);
    const scrollKey = `diff:${commentKey}`;
    const savedAnchor = React.useMemo(
      () => initialScrollFile ? null : scrollStore.get(scrollKey)?.anchorPath,
      [scrollKey, initialScrollFile],
    );
    const anchorIndex = savedAnchor ? visibleFiles.findIndex((file) => file.path === savedAnchor) : -1;
    const [renderLimit, setRenderLimit] = React.useState(DIFF_RENDER_STEP);
    React.useEffect(() => setRenderLimit(DIFF_RENDER_STEP), [commentScope]);
    const initialScrollIndex = initialScrollFile ? visibleFiles.findIndex((f) => f.path === initialScrollFile) : -1;
    const renderedCount = Math.min(
      visibleFiles.length,
      Math.max(renderLimit, currentIndex + 1, initialScrollIndex + 1, anchorIndex + 1),
    );
    const renderedFiles = renderedCount < visibleFiles.length ? visibleFiles.slice(0, renderedCount) : visibleFiles;

    const effectiveDiffStyle =
      styleOverride ||
      (defaultDiffStyle === "split" || defaultDiffStyle === "unified"
        ? defaultDiffStyle
        : widthBucket >= 1
          ? "split"
          : "unified");
    const effectiveWrapLines = onWrapDiffLinesChange ? Boolean(wrapDiffLines) : localWrapLines;
    const effectiveOverflow = effectiveWrapLines ? "wrap" : "scroll";
    const toggleWrapLines = () => {
      const next = !effectiveWrapLines;
      if (onWrapDiffLinesChange) onWrapDiffLinesChange(next);
      else setLocalWrapLines(next);
    };
    const effectiveRailCollapsed = onDiffRailCollapsedChange ? Boolean(diffRailCollapsed) : localRailCollapsed;
    const toggleRailCollapsed = () => {
      const next = !effectiveRailCollapsed;
      if (onDiffRailCollapsedChange) onDiffRailCollapsedChange(next);
      else setLocalRailCollapsed(next);
    };
    const savedRailWidth = onDiffRailWidthChange ? clampDiffRailWidth(diffRailWidth) : localRailWidth;
    const currentRailWidth = dragRailWidth ?? savedRailWidth;
    const commitRailWidth = React.useCallback(
      (nextWidth) => {
        const clamped = clampDiffRailWidth(nextWidth);
        if (onDiffRailWidthChange) onDiffRailWidthChange(clamped);
        else setLocalRailWidth(clamped);
      },
      [onDiffRailWidthChange],
    );

    const startRailResize = React.useCallback(
      (event) => {
        if (event.pointerType === "mouse" && event.button !== 0) return;
        event.preventDefault();
        dragCleanupRef.current?.();
        const doc = event.currentTarget?.ownerDocument || document;
        const win = doc.defaultView || window;
        const startX = event.clientX;
        const measured = railRef.current?.getBoundingClientRect().width;
        const startWidth = Number.isFinite(measured) && measured > 0 ? measured : currentRailWidth;
        const panelWidth = panelRef.current?.clientWidth || 1000;
        const maxWidth = Math.min(MAX_DIFF_RAIL_WIDTH, Math.max(MIN_DIFF_RAIL_WIDTH, Math.floor(panelWidth * 0.55)));
        const clampLive = (w) => Math.min(maxWidth, Math.max(MIN_DIFF_RAIL_WIDTH, Math.round(w)));
        let latestWidth = clampLive(startWidth);
        setDragRailWidth(latestWidth);

        const prevCursor = doc.body?.style.cursor || "";
        const prevUserSelect = doc.body?.style.userSelect || "";
        if (doc.body) {
          doc.body.style.cursor = "col-resize";
          doc.body.style.userSelect = "none";
        }
        const onMove = (moveEvent) => {
          latestWidth = clampLive(startWidth + (moveEvent.clientX - startX));
          setDragRailWidth(latestWidth);
        };
        const cleanup = () => {
          win.removeEventListener("pointermove", onMove);
          win.removeEventListener("pointerup", onEnd);
          win.removeEventListener("pointercancel", onEnd);
          if (doc.body) {
            doc.body.style.cursor = prevCursor;
            doc.body.style.userSelect = prevUserSelect;
          }
          if (dragCleanupRef.current === cleanup) dragCleanupRef.current = null;
        };
        const onEnd = () => {
          cleanup();
          setDragRailWidth(null);
          commitRailWidth(latestWidth);
        };
        dragCleanupRef.current = cleanup;
        win.addEventListener("pointermove", onMove);
        win.addEventListener("pointerup", onEnd);
        win.addEventListener("pointercancel", onEnd);
      },
      [commitRailWidth, currentRailWidth],
    );

    const handleRailKeyDown = React.useCallback(
      (event) => {
        if (event.key === "ArrowLeft") {
          event.preventDefault();
          commitRailWidth(currentRailWidth - 20);
        } else if (event.key === "ArrowRight") {
          event.preventDefault();
          commitRailWidth(currentRailWidth + 20);
        } else if (event.key === "Home") {
          event.preventDefault();
          commitRailWidth(MIN_DIFF_RAIL_WIDTH);
        } else if (event.key === "End") {
          event.preventDefault();
          commitRailWidth(MAX_DIFF_RAIL_WIDTH);
        }
      },
      [commitRailWidth, currentRailWidth],
    );

    const canDockRail = widthBucket >= 2 && visibleFiles.length > 1;
    const dockRail = canDockRail && !effectiveRailCollapsed;

    const statsByPath = React.useMemo(() => {
      const map = new Map();
      for (const f of visibleFiles) {
        map.set(f.path, resolveFileStats(f, patchesByPath?.get(f.path)));
      }
      return map;
    }, [visibleFiles, patchesByPath]);

    const totals = React.useMemo(() => {
      let add = 0;
      let del = 0;
      let partial = false;
      for (const f of visibleFiles) {
        const stats = statsByPath.get(f.path);
        if (!stats || !stats.known) {
          partial = true;
          continue;
        }
        add += stats.additions;
        del += stats.deletions;
      }
      return { add, del, partial };
    }, [visibleFiles, statsByPath]);

    const filteredFiles = React.useMemo(() => {
      const q = deferredTreeQuery.toLowerCase();
      if (!q) return visibleFiles;
      return visibleFiles.filter((f) => f.path.toLowerCase().includes(q));
    }, [visibleFiles, deferredTreeQuery]);
    const railFiles = filteredFiles.length > RAIL_RENDER_LIMIT ? filteredFiles.slice(0, RAIL_RENDER_LIMIT) : filteredFiles;

    const allExpanded = visibleFiles.length === 0 || visibleFiles.every((f) => !collapsedPaths.has(f.path));
    const allCollapsed = visibleFiles.length > 0 && visibleFiles.every((f) => collapsedPaths.has(f.path));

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
      const allPaths = visibleFiles.map((f) => f.path);
      onCancelPatches?.(allPaths);
      setCollapsedPaths(new Set(allPaths));
    }, [visibleFiles, onCancelPatches]);

    const jumpToFile = React.useCallback(
      (path) => {
        onSelectFile(path);
        const match = visibleFiles.find((f) => f.path === path);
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
      [visibleFiles, onRequestPatch, onSelectFile, scrollFileIntoView],
    );

    const handleCopyLink = () => shareableLink && copyLink(host, `[View diff](${shareableLink})`);

    const visibleFilesRef = React.useRef(visibleFiles);
    visibleFilesRef.current = visibleFiles;

    const readDiffScrollAnchor = React.useCallback((el) => {
      if (!el) return null;
      const scrollerTop = el.getBoundingClientRect().top;
      let chosen = null;
      for (const file of visibleFilesRef.current) {
        const section = fileRefs.current.get(file.path);
        if (!section) continue;
        const rect = section.getBoundingClientRect();
        if (rect.top <= scrollerTop + 4) {
          chosen = { anchorPath: file.path, anchorOffset: Math.max(0, scrollerTop - rect.top) };
        } else {
          if (!chosen) chosen = { anchorPath: file.path, anchorOffset: 0 };
          break;
        }
      }
      return chosen;
    }, []);

    const applyDiffScrollAnchor = React.useCallback((el, entry) => {
      if (!el || !entry?.anchorPath) return false;
      const match = visibleFilesRef.current.find((f) => f.path === entry.anchorPath);
      const section = match ? fileRefs.current.get(match.path) : null;
      if (!match || !section) return false;
      if (!match.binary && !patchesByPathRef.current?.get(match.path)) {
        onRequestPatchRef.current?.(match, { priority: true });
      }
      const targetTop =
        section.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop + (entry.anchorOffset || 0);
      el.scrollTop = Math.max(0, targetTop);
      el.scrollLeft = Math.max(0, entry.left || 0);
      const patchState = patchesByPathRef.current?.get(match.path);
      return match.binary || patchState?.kind === "ready" || patchState?.kind === "truncated" ? true : "pending";
    }, []);

    usePersistentScroll(React, {
      containerRef: scrollRef,
      settleRef: stackRef,
      scrollKey,
      enabled: !loadingFiles && !bodyOverride && visibleFiles.length > 0,
      restoreOnMount: !initialScrollFile,
      readAnchor: readDiffScrollAnchor,
      applyAnchor: applyDiffScrollAnchor,
    });

    usePersistentScroll(React, {
      containerRef: railRef,
      selector: ".bwv-tree-list",
      scrollKey: `diff-rail:${commentKey}`,
      enabled: dockRail,
    });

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
            url: linkForFile ? linkForFile(comment.filePath, comment.lines?.[0], comment.side) : shareableLink,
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
        explicitThread: Boolean(conversation.explicitThread),
        text,
        host,
      });
      return Boolean(result.ok);
    };

    const renderFileTree = (className, isDocked) =>
      h(
        "aside",
        {
          ref: isDocked ? railRef : undefined,
          className,
          style: isDocked ? { width: `${currentRailWidth}px` } : undefined,
        },
        h(
          "div",
          { className: "bwv-tree-search" },
          h("input", {
            type: "search",
            className: "bwv-input",
            style: { width: "100%", boxSizing: "border-box" },
            placeholder: filesMayBeTruncated ? `Filter ${visibleFiles.length} shown files…` : `Filter ${visibleFiles.length} files…`,
            value: treeQuery,
            onChange: (e) => setTreeQuery(e.target.value),
          }),
        ),
        h(
          "div",
          { className: "bwv-tree-list" },
          railFiles.map((f) => {
            const stats = statsByPath.get(f.path);
            const { name, dir } = splitTreePath(f.path);
            return h(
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
                { className: `bwv-status-badge bwv-status-${f.status}`, style: { marginTop: "1px" } },
                STATUS_LETTER[f.status] || "M",
              ),
              h(
                "span",
                { className: "bwv-tree-file" },
                h("span", { className: "bwv-tree-name" }, name),
                dir ? h("span", { className: "bwv-tree-dir" }, `\u200E${dir}\u200E`) : null,
              ),
              stats?.binary
                ? h("span", { className: "bwv-meta" }, "binary")
                : stats?.known && (stats.additions > 0 || stats.deletions > 0)
                  ? h(
                      "span",
                      { className: "bwv-row", style: { gap: "3px", flexShrink: 0, marginTop: "2px" } },
                      stats.additions > 0 ? h("span", { className: "bwv-stat-add" }, `+${stats.additions}`) : null,
                      stats.deletions > 0 ? h("span", { className: "bwv-stat-del" }, `-${stats.deletions}`) : null,
                    )
                  : null,
            );
          }),
          filteredFiles.length > railFiles.length
            ? h(
                "div",
                { className: "bwv-muted bwv-tree-more" },
                `${filteredFiles.length - railFiles.length} more files. Filter to find them.`,
              )
            : null,
        ),
      );

    const renderMainBody = () => {
      if (bodyOverride) return bodyOverride;
      if (loadingFiles) return h("div", { className: "bwv-empty" }, "Loading diff…");
      if (files.length === 0) {
        return h("div", { className: "bwv-empty" }, `No changed files in ${compareLabel || "this comparison"}.`);
      }
      if (visibleFiles.length === 0 && hiddenTestCount > 0) {
        return h(
          "div",
          { className: "bwv-empty bwv-row", style: { flexWrap: "wrap", gap: "10px" } },
          h(
            "span",
            null,
            `All ${hiddenTestCount} changed ${hiddenTestCount === 1 ? "file is a test file" : "files are test files"}.`,
          ),
          h(
            "button",
            {
              type: "button",
              className: "bwv-btn",
              onClick: toggleHideTests,
            },
            hiddenTestCount === 1 ? "Show test file" : `Show ${hiddenTestCount} test files`,
          ),
        );
      }
      return h(
        "div",
        { ref: stackRef, className: "bwv-diff-stack" },
        renderedFiles.map((file, index) =>
          h(DiffFileSection, {
            key: file.path,
            file,
            index,
            collapsed: collapsedPaths.has(file.path),
            patchState: patchesByPath?.get(file.path) || null,
            diffStyle: effectiveDiffStyle,
            overflow: effectiveOverflow,
            annotations: annotationsByFile.get(file.path) || EMPTY_ANNOTATIONS,
            renderAnnotation,
            onSelectLines: handleSelectLines,
            onToggle: toggleFile,
            onOpenFile,
            onOpenSystem,
            onRequestPatch,
            onPatchRendered: handlePatchRendered,
            observeSection,
            registerSectionRef,
          }),
        ),
        renderedCount < visibleFiles.length
          ? h(
              "div",
              { className: "bwv-diff-more" },
              h(
                "button",
                {
                  type: "button",
                  className: "bwv-btn",
                  onClick: () => setRenderLimit(renderedCount + DIFF_RENDER_STEP),
                },
                `Show ${Math.min(DIFF_RENDER_STEP, visibleFiles.length - renderedCount)} more files`,
              ),
              h("span", { className: "bwv-muted" }, `${renderedCount} of ${visibleFiles.length} shown`),
            )
          : null,
      );
    };

    const hideTestsLabel =
      effectiveHideTests && hiddenTestCount > 0
        ? `${hiddenTestCount} ${hiddenTestCount === 1 ? "test" : "tests"} hidden`
        : "Hide tests";
    const hideTestsTitle = effectiveHideTests
      ? hiddenTestCount > 0
        ? `Show ${hiddenTestCount} hidden test ${hiddenTestCount === 1 ? "file" : "files"}`
        : testFileCount > 0
          ? "Showing linked test file — click to show all test files"
          : "Hiding test files (none in this diff) — click to show"
      : testFileCount > 0
        ? `Hide ${testFileCount} test ${testFileCount === 1 ? "file" : "files"}`
        : "Hide test files in diffs";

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
          visibleFiles.length > 0
            ? h(
                "button",
                {
                  type: "button",
                  className: `bwv-btn ${(canDockRail ? dockRail : drawerOpen) ? "bwv-btn-active" : ""}`,
                  "aria-pressed": canDockRail ? dockRail : drawerOpen,
                  title: canDockRail
                    ? dockRail
                      ? "Hide file list rail"
                      : "Show file list rail"
                    : drawerOpen
                      ? "Close file list"
                      : "Open file list",
                  onClick: () => (canDockRail ? toggleRailCollapsed() : setDrawerOpen((v) => !v)),
                },
                filesMayBeTruncated ? `Files (${visibleFiles.length} shown)` : `Files (${visibleFiles.length})`,
              )
            : null,
          visibleFiles.length > 0
            ? h(
                "select",
                {
                  className: "bwv-select bwv-grow",
                  "aria-label": "Jump to changed file",
                  value: currentFile?.path || "",
                  onChange: (e) => jumpToFile(e.target.value),
                },
                visibleFiles.map((f) =>
                  h("option", { key: f.path, value: f.path }, formatPickerLabel(f, statsByPath.get(f.path))),
                ),
              )
            : h(
                "span",
                { className: "bwv-muted" },
                loadingFiles
                  ? "Scanning changes…"
                  : bodyOverride
                    ? compareLabel || "Diff unavailable"
                    : hiddenTestCount > 0
                      ? `${hiddenTestCount} test ${hiddenTestCount === 1 ? "file" : "files"} hidden`
                      : "Clean — 0 changed files",
              ),
          visibleFiles.length > 1
            ? h(
                React.Fragment,
                null,
                h(
                  "button",
                  {
                    type: "button",
                    className: "bwv-btn",
                    disabled: currentIndex <= 0,
                    onClick: () => jumpToFile(visibleFiles[currentIndex - 1].path),
                    "aria-label": "Previous file",
                  },
                  "‹",
                ),
                h(
                  "button",
                  {
                    type: "button",
                    className: "bwv-btn",
                    disabled: currentIndex >= visibleFiles.length - 1,
                    onClick: () => jumpToFile(visibleFiles[currentIndex + 1].path),
                    "aria-label": "Next file",
                  },
                  "›",
                ),
              )
            : null,
        ),
        h(
          "div",
          { className: "bwv-row bwv-diff-toolbar-actions" },
          visibleFiles.length > 0
            ? h(
                "span",
                {
                  className: "bwv-row bwv-diff-toolbar-stats",
                  title:
                    filesMayBeTruncated && totals.partial
                      ? "Line totals are partial (displayed files only; some untracked files are uncounted)"
                      : totals.partial
                        ? "Line totals exclude unloaded, failed, or truncated untracked files"
                        : filesMayBeTruncated
                          ? "Line totals for displayed files only"
                          : undefined,
                },
                h("span", { className: "bwv-stat-add" }, `+${totals.add}`),
                h("span", { className: "bwv-stat-del" }, `-${totals.del}`),
                totals.partial
                  ? h("span", { className: "bwv-muted" }, "(partial)")
                  : filesMayBeTruncated
                    ? h("span", { className: "bwv-muted" }, "(shown)")
                    : null,
              )
            : null,
          visibleFiles.length > 0
            ? h(
                React.Fragment,
                null,
                h(
                  "button",
                  {
                    type: "button",
                    className: "bwv-btn bwv-btn-ghost",
                    disabled: allExpanded,
                    onClick: expandAll,
                    title: "Expand all changed files",
                  },
                  visibleFiles.length > 1 ? "Expand all" : "Expand",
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
                  visibleFiles.length > 1 ? "Collapse all" : "Collapse",
                ),
              )
            : null,
          h(
            "button",
            {
              type: "button",
              className: `bwv-btn ${effectiveHideTests ? "bwv-btn-active" : "bwv-btn-ghost"}`,
              "aria-pressed": effectiveHideTests,
              onClick: toggleHideTests,
              title: hideTestsTitle,
            },
            hideTestsLabel,
          ),
          h(
            "button",
            {
              type: "button",
              className: `bwv-btn ${effectiveWrapLines ? "bwv-btn-active" : "bwv-btn-ghost"}`,
              "aria-pressed": effectiveWrapLines,
              onClick: toggleWrapLines,
              title: effectiveWrapLines ? "Disable line wrapping" : "Wrap long lines",
            },
            "Wrap",
          ),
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
        dockRail ? renderFileTree("bwv-tree-rail", true) : null,
        dockRail
          ? h("div", {
              className: "bwv-rail-resizer",
              role: "separator",
              "aria-orientation": "vertical",
              "aria-label": "Resize file list",
              "aria-valuemin": MIN_DIFF_RAIL_WIDTH,
              "aria-valuemax": MAX_DIFF_RAIL_WIDTH,
              "aria-valuenow": currentRailWidth,
              "data-resizing": dragRailWidth !== null ? "true" : "false",
              tabIndex: 0,
              title: "Drag to resize file list · Double-click to reset",
              onPointerDown: startRailResize,
              onDoubleClick: () => commitRailWidth(DEFAULT_DIFF_RAIL_WIDTH),
              onKeyDown: handleRailKeyDown,
            })
          : null,
        !canDockRail && drawerOpen && visibleFiles.length > 0 ? renderFileTree("bwv-tree-drawer", false) : null,
        h(
          CommentSurface,
          { fileKey: commentKey, mode: "diff", send: sendDiffComments },
          h("div", { ref: scrollRef, className: "bwv-scroll bwv-scroll-flush" }, summaryBanner, renderMainBody()),
        ),
      ),
      h(CommentSummary, { fileKey: commentKey, send: sendDiffComments }),
    );
  };
}
