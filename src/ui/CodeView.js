export const CODE_ROW_HEIGHT_PX = 20;
export const CODE_OVERSCAN_ROWS = 30;
export const DEFAULT_VIEWPORT_HEIGHT_PX = 600;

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

/** Virtualized code table with clickable line numbers (shift-click for a range) and instant far #L jumps. */
export function createCodeView(React) {
  const h = React.createElement;

  function CodeViewInner({ lines, tokens, anchorLine, anchorEndLine, onSelectLines, commented }) {
    const scrollRef = React.useRef(null);
    const scrollRafRef = React.useRef(0);
    const lastClickedLineRef = React.useRef(0);
    const pendingAnchorRef = React.useRef(null);

    React.useEffect(() => {
      lastClickedLineRef.current = 0;
    }, [lines]);

    React.useEffect(
      () => () => {
        if (scrollRafRef.current) cancelAnimationFrame(scrollRafRef.current);
      },
      [],
    );
    const [viewportHeight, setViewportHeight] = React.useState(DEFAULT_VIEWPORT_HEIGHT_PX);
    const [scrollState, setScrollState] = React.useState(() => ({
      scrollTop:
        anchorLine && anchorLine > 0
          ? Math.max(
              0,
              (Math.min(anchorLine, Math.max(lines.length, 1)) - 1) * CODE_ROW_HEIGHT_PX -
                Math.floor(DEFAULT_VIEWPORT_HEIGHT_PX / 2),
            )
          : 0,
      hasScrolled: false,
    }));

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
    }, [anchorLine, lines, applyAnchorScroll]);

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
      const lineTokens = tokens?.[idx];
      rows.push(
        h(
          "tr",
          {
            key: lineNo,
            className: "bwv-code-row",
            "data-bwv-line": lineNo,
            "data-highlight": highlighted ? "true" : "false",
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
              ? lineTokens.map((tok, ti) =>
                  h("span", { key: ti, style: tok.color ? { color: tok.color } : undefined }, tok.content),
                )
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
        ref: scrollRef,
        className: "bwv-scroll bwv-scroll-flush",
        onScroll: (e) => {
          pendingAnchorRef.current = null;
          const target = e.currentTarget;
          if (scrollRafRef.current) return;
          scrollRafRef.current = requestAnimationFrame(() => {
            scrollRafRef.current = 0;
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
    );
  }

  return React.memo ? React.memo(CodeViewInner) : CodeViewInner;
}
