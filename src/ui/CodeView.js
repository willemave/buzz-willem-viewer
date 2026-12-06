import { isScrollerVisible, scrollStore, usePersistentScroll } from "../scroll-store.js";
import { useDeferredFilter } from "./hooks.js";

const COLOR_STYLE_CACHE = new Map();
function styleForColor(color) {
  if (!color) return undefined;
  let style = COLOR_STYLE_CACHE.get(color);
  if (!style) {
    if (COLOR_STYLE_CACHE.size > 128) COLOR_STYLE_CACHE.clear();
    style = Object.freeze({ color });
    COLOR_STYLE_CACHE.set(color, style);
  }
  return style;
}

export const CODE_ROW_HEIGHT_PX = 20;
export const CODE_OVERSCAN_ROWS = 30;
export const DEFAULT_VIEWPORT_HEIGHT_PX = 600;
export const MAX_DISPLAY_LINE_CHARS = 8192;

/**
 * Pure virtual-window calculation for fixed-height code lines.
 * Anchors the initial window around `anchorLine` before layout measurements arrive
 * so far `#L` jumps never mount thousands of off-screen rows.
 */
export function computeCodeWindow({
  totalLines,
  scrollTop = 0,
  viewportHeight = DEFAULT_VIEWPORT_HEIGHT_PX,
  rowHeight = CODE_ROW_HEIGHT_PX,
  overscan = CODE_OVERSCAN_ROWS,
  anchorLine,
  hasScrolled = false,
}) {
  if (totalLines <= 0) {
    return { start: 0, end: 0, topHeight: 0, bottomHeight: 0, initialScrollTop: 0 };
  }
  const safeHeight = Math.max(rowHeight, viewportHeight || DEFAULT_VIEWPORT_HEIGHT_PX);
  const initialScrollTop =
    anchorLine && anchorLine > 0
      ? Math.max(0, (Math.min(anchorLine, totalLines) - 1) * rowHeight - Math.floor(safeHeight / 2))
      : 0;
  const effectiveScrollTop = hasScrolled ? scrollTop : Math.max(scrollTop, initialScrollTop);
  const visibleCount = Math.ceil(safeHeight / rowHeight);
  const firstVisible = Math.floor(effectiveScrollTop / rowHeight);
  const start = Math.max(0, firstVisible - overscan);
  const end = Math.min(totalLines, firstVisible + visibleCount + overscan);
  return {
    start,
    end,
    topHeight: start * rowHeight,
    bottomHeight: Math.max(0, (totalLines - end) * rowHeight),
    initialScrollTop,
  };
}

/** Pure helper: finds 1-based line numbers matching a case-insensitive substring (bounded). */
export function findMatchingLines(lines, query, maxMatches = 2000) {
  const q = String(query || "").trim().toLowerCase();
  if (!q || !Array.isArray(lines) || lines.length === 0) return [];
  const hits = [];
  for (let i = 0; i < lines.length; i++) {
    if (String(lines[i] || "").toLowerCase().includes(q)) {
      hits.push(i + 1);
      if (hits.length >= maxMatches) break;
    }
  }
  return hits;
}

/** Virtualized code table with clickable line numbers (shift-click for a range), in-file Find, and instant far #L jumps. */
export function createCodeView(React, sharedIcons) {
  const h = React.createElement;

  function CodeViewInner({
    lines,
    tokens,
    anchorLine,
    anchorEndLine,
    onSelectLines,
    commented,
    scrollKey = "",
    findOpen = false,
    onFindOpenChange,
  }) {
    const scrollRef = React.useRef(null);
    const findInputRef = React.useRef(null);
    const scrollRafRef = React.useRef(0);
    const lastClickedLineRef = React.useRef(0);
    const pendingAnchorRef = React.useRef(null);
    const [findQuery, setFindQuery] = React.useState("");
    const deferredFindQuery = useDeferredFilter(React, findQuery);
    const [matchIndex, setMatchIndex] = React.useState(0);

    React.useEffect(() => {
      lastClickedLineRef.current = 0;
    }, [lines]);

    React.useEffect(() => {
      if (findOpen) {
        findInputRef.current?.focus?.();
        findInputRef.current?.select?.();
      }
    }, [findOpen]);

    React.useEffect(
      () => () => {
        if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current);
      },
      [],
    );
    const [viewportHeight, setViewportHeight] = React.useState(DEFAULT_VIEWPORT_HEIGHT_PX);
    const [scrollState, setScrollState] = React.useState(() => {
      if (anchorLine && anchorLine > 0) {
        return {
          scrollTop: Math.max(
            0,
            (Math.min(anchorLine, Math.max(lines.length, 1)) - 1) * CODE_ROW_HEIGHT_PX -
              Math.floor(DEFAULT_VIEWPORT_HEIGHT_PX / 2),
          ),
          hasScrolled: false,
        };
      }
      const saved = scrollKey ? scrollStore.get(scrollKey) : null;
      return saved && saved.top > 0 ? { scrollTop: saved.top, hasScrolled: true } : { scrollTop: 0, hasScrolled: false };
    });

    const applyAnchorScroll = React.useCallback((el, line, total) => {
      if (!el || !line || line <= 0 || total <= 0) return false;
      if (el.clientHeight <= 0) {
        pendingAnchorRef.current = { line, total };
        return false;
      }
      const targetTop = Math.max(
        0,
        (Math.min(line, total) - 1) * CODE_ROW_HEIGHT_PX - Math.floor(el.clientHeight / 2),
      );
      el.scrollTop = targetTop;
      pendingAnchorRef.current = null;
      setScrollState({ scrollTop: el.scrollTop, hasScrolled: true });
      return true;
    }, []);

    React.useEffect(() => {
      const el = scrollRef.current;
      if (!el) return;
      const measure = () => {
        if (el.clientHeight > 0) {
          setViewportHeight(el.clientHeight);
          if (pendingAnchorRef.current) {
            const { line, total } = pendingAnchorRef.current;
            applyAnchorScroll(el, line, total);
          }
        }
      };
      measure();
      if (typeof ResizeObserver === "undefined") return;
      const ro = new ResizeObserver(measure);
      ro.observe(el);
      return () => ro.disconnect();
    }, [applyAnchorScroll]);

    // Jump directly to anchorLine without mounting off-screen rows (re-runs when file lines change).
    React.useEffect(() => {
      const el = scrollRef.current;
      if (!anchorLine || anchorLine <= 0 || lines.length === 0) {
        pendingAnchorRef.current = null;
        const saved = scrollKey && lines.length > 0 ? scrollStore.get(scrollKey) : null;
        if (saved && (saved.top > 0 || saved.left > 0)) {
          setScrollState({ scrollTop: saved.top, hasScrolled: true });
          if (el) {
            el.scrollTop = saved.top;
            el.scrollLeft = saved.left;
          }
          return;
        }
        setScrollState({ scrollTop: 0, hasScrolled: false });
        if (el) el.scrollTop = 0;
        return;
      }
      if (!el || el.clientHeight <= 0) {
        pendingAnchorRef.current = { line: anchorLine, total: lines.length };
        const fallbackTop = Math.max(
          0,
          (Math.min(anchorLine, lines.length) - 1) * CODE_ROW_HEIGHT_PX -
            Math.floor((viewportHeight || DEFAULT_VIEWPORT_HEIGHT_PX) / 2),
        );
        setScrollState({ scrollTop: fallbackTop, hasScrolled: false });
        return;
      }
      applyAnchorScroll(el, anchorLine, lines.length);
    }, [anchorLine, lines, applyAnchorScroll, scrollKey]);

    usePersistentScroll(React, {
      containerRef: scrollRef,
      scrollKey,
      enabled: Boolean(scrollKey && lines.length > 0),
      restoreOnMount: !(anchorLine && anchorLine > 0),
      onRestored: (el) => {
        setScrollState({ scrollTop: el.scrollTop || 0, hasScrolled: true });
      },
    });

    const matchLines = React.useMemo(
      () => (findOpen && deferredFindQuery ? findMatchingLines(lines, deferredFindQuery) : []),
      [findOpen, deferredFindQuery, lines],
    );
    const matchLineSet = React.useMemo(() => new Set(matchLines), [matchLines]);
    const clampedMatchIdx = matchLines.length > 0 ? matchIndex % matchLines.length : 0;
    const activeMatchLine = matchLines.length > 0 ? matchLines[clampedMatchIdx] : 0;

    React.useEffect(() => {
      setMatchIndex(0);
    }, [deferredFindQuery, lines]);

    React.useEffect(() => {
      if (activeMatchLine > 0 && scrollRef.current) {
        applyAnchorScroll(scrollRef.current, activeMatchLine, lines.length);
      }
    }, [activeMatchLine, lines.length, applyAnchorScroll]);

    const stepMatch = (delta) => {
      if (matchLines.length === 0) return;
      setMatchIndex((prev) => (prev + delta + matchLines.length) % matchLines.length);
    };

    const win = computeCodeWindow({
      totalLines: lines.length,
      scrollTop: scrollState.scrollTop,
      viewportHeight,
      anchorLine,
      hasScrolled: scrollState.hasScrolled,
    });

    const highlightStart = anchorLine || 0;
    const highlightEnd = anchorEndLine || anchorLine || 0;

    const rows = [];
    if (win.topHeight > 0) {
      rows.push(
        h(
          "tr",
          { key: "bwv-top-spacer", "aria-hidden": "true" },
          h("td", { colSpan: 2, style: { height: `${win.topHeight}px`, padding: 0, border: 0 } }),
        ),
      );
    }

    for (let idx = win.start; idx < win.end; idx++) {
      const lineNo = idx + 1;
      const lineText = lines[idx];
      const highlighted = Boolean(highlightStart && lineNo >= highlightStart && lineNo <= highlightEnd);
      const matchState =
        activeMatchLine === lineNo ? "active" : matchLineSet.has(lineNo) ? "true" : undefined;
      const lineTokens = tokens?.[idx];
      rows.push(
        h(
          "tr",
          {
            key: lineNo,
            className: "bwv-code-row",
            "data-bwv-line": lineNo,
            "data-highlight": highlighted ? "true" : "false",
            "data-match": matchState,
            "data-commented": commented?.has(lineNo) ? (commented.get(lineNo) ? "active" : "true") : undefined,
          },
          h(
            "td",
            {
              className: "bwv-line-num",
              title: `Click to comment on line ${lineNo} (shift-click for a range)`,
              onClick: (event) => {
                const from = event.shiftKey && lastClickedLineRef.current ? lastClickedLineRef.current : lineNo;
                lastClickedLineRef.current = lineNo;
                onSelectLines?.(Math.min(from, lineNo), Math.max(from, lineNo));
              },
            },
            lineNo,
          ),
          h(
            "td",
            { className: "bwv-line-code" },
            lineTokens
              ? lineTokens.map((tok, ti) => h("span", { key: ti, style: styleForColor(tok.color) }, tok.content))
              : lineText.length > MAX_DISPLAY_LINE_CHARS
                ? `${lineText.slice(0, MAX_DISPLAY_LINE_CHARS)}… (${(lineText.length - MAX_DISPLAY_LINE_CHARS).toLocaleString()} more chars)`
                : lineText || " ",
          ),
        ),
      );
    }

    if (win.bottomHeight > 0) {
      rows.push(
        h(
          "tr",
          { key: "bwv-bot-spacer", "aria-hidden": "true" },
          h("td", { colSpan: 2, style: { height: `${win.bottomHeight}px`, padding: 0, border: 0 } }),
        ),
      );
    }

    return h(
      "div",
      {
        className: "bwv-col",
        tabIndex: -1,
        onKeyDown: (e) => {
          if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
            e.preventDefault();
            onFindOpenChange?.(true);
            findInputRef.current?.focus?.();
            findInputRef.current?.select?.();
          } else if (e.key === "Escape" && findOpen) {
            e.preventDefault();
            onFindOpenChange?.(false);
          }
        },
      },
      findOpen
        ? h(
            "div",
            { className: "bwv-subbar" },
            h(
              "div",
              { className: "bwv-search-wrap" },
              sharedIcons?.search ? sharedIcons.search() : null,
              h("input", {
                ref: findInputRef,
                type: "search",
                className: "bwv-search-input",
                placeholder: `Find in ${lines.length.toLocaleString()} lines…`,
                value: findQuery,
                onChange: (e) => setFindQuery(e.target.value),
                onKeyDown: (e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    stepMatch(e.shiftKey ? -1 : 1);
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    onFindOpenChange?.(false);
                  }
                },
              }),
            ),
            h(
              "span",
              { className: "bwv-meta" },
              findQuery.trim()
                ? matchLines.length > 0
                  ? `${clampedMatchIdx + 1} / ${matchLines.length}`
                  : "0 / 0"
                : `${lines.length.toLocaleString()} lines`,
            ),
            h(
              "button",
              {
                type: "button",
                className: "bwv-btn",
                disabled: matchLines.length === 0,
                onClick: () => stepMatch(-1),
                "aria-label": "Previous match",
              },
              "‹",
            ),
            h(
              "button",
              {
                type: "button",
                className: "bwv-btn",
                disabled: matchLines.length === 0,
                onClick: () => stepMatch(1),
                "aria-label": "Next match",
              },
              "›",
            ),
            h(
              "button",
              {
                type: "button",
                className: "bwv-btn bwv-btn-ghost",
                onClick: () => onFindOpenChange?.(false),
                "aria-label": "Close find bar",
              },
              "×",
            ),
          )
        : null,
      h(
        "div",
        {
          ref: scrollRef,
          className: "bwv-scroll bwv-scroll-flush",
          onScroll: (e) => {
            const target = e.currentTarget;
            if (!isScrollerVisible(target)) return;
            pendingAnchorRef.current = null;
            if (scrollRafRef.current) return;
            scrollRafRef.current = requestAnimationFrame(() => {
              scrollRafRef.current = 0;
              if (!isScrollerVisible(target)) return;
              const nextTop = target.scrollTop;
              setScrollState((prev) =>
                Math.abs(prev.scrollTop - nextTop) >= CODE_ROW_HEIGHT_PX
                  ? { scrollTop: nextTop, hasScrolled: true }
                  : prev,
              );
            });
          },
        },
        h("table", { className: "bwv-code-table" }, h("tbody", null, rows)),
      ),
    );
  }

  return React.memo ? React.memo(CodeViewInner) : CodeViewInner;
}
