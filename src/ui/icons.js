/** Minimal stroke SVG icons matching Buzz's chrome without external icon bundles. */
export function createIcons(React) {
  const h = React.createElement;
  const svg = (paths, { size = 14, viewBox = "0 0 16 16", strokeWidth = 1.5 } = {}) =>
    h(
      "svg",
      {
        width: size,
        height: size,
        viewBox,
        fill: "none",
        stroke: "currentColor",
        strokeWidth,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        "aria-hidden": "true",
        className: "bwv-icon",
      },
      ...paths,
    );

  return {
    external: () =>
      svg([
        h("path", { key: "a", d: "M6.5 3.5H3.5a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-3" }),
        h("path", { key: "b", d: "M9.5 2.5h4v4" }),
        h("path", { key: "c", d: "M7.5 8.5 13.5 2.5" }),
      ]),
    download: () =>
      svg([
        h("path", { key: "a", d: "M8 2.5v7.5" }),
        h("path", { key: "b", d: "M5 7.5 8 10.5l3-3" }),
        h("path", { key: "c", d: "M3 13h10" }),
      ]),
    copy: () =>
      svg([
        h("rect", { key: "a", x: 5.5, y: 5.5, width: 8, height: 8, rx: 1.5 }),
        h("path", { key: "b", d: "M10.5 5.5v-2a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2" }),
      ]),
    check: () => svg([h("path", { key: "a", d: "M3.2 8.4 6.5 11.7 13 4.8" })]),
    search: () =>
      svg([
        h("circle", { key: "a", cx: 7, cy: 7, r: 4.5 }),
        h("path", { key: "b", d: "M10.5 10.5 13.5 13.5" }),
      ]),
    file: () =>
      svg([
        h("path", { key: "a", d: "M4 2.5h5l3.5 3.5v7.5a1 1 0 0 1-1 1h-7.5a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z" }),
        h("path", { key: "b", d: "M9 2.5v3.5h3.5" }),
      ]),
    chevronDown: () => svg([h("path", { key: "a", d: "M4.5 6.2 8 9.8l3.5-3.6" })]),
    chevronRight: () => svg([h("path", { key: "a", d: "M6.2 4.5 9.8 8l-3.6 3.5" })]),
    commit: () =>
      svg([
        h("circle", { key: "a", cx: 8, cy: 8, r: 2.5 }),
        h("path", { key: "b", d: "M1.5 8h4" }),
        h("path", { key: "c", d: "M10.5 8h4" }),
      ]),
    diff: () =>
      svg(
        [
          h("path", { key: "a", d: "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z" }),
          h("path", { key: "b", d: "M14 2v4a2 2 0 0 0 2 2h4" }),
          h("path", { key: "c", d: "M9 12h6" }),
          h("path", { key: "d", d: "M12 9v6" }),
          h("path", { key: "e", d: "M9 18h6" }),
        ],
        { size: 16, viewBox: "0 0 24 24", strokeWidth: 1.8 },
      ),
    globe: () =>
      svg(
        [
          h("circle", { key: "a", cx: 12, cy: 12, r: 10 }),
          h("path", { key: "b", d: "M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20" }),
          h("path", { key: "c", d: "M2 12h20" }),
        ],
        { size: 16, viewBox: "0 0 24 24", strokeWidth: 1.8 },
      ),
  };
}
