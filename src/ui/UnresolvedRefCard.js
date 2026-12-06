/** Shared unresolved-worktree-ref picker card for FilePanel and DiffPanel. */
export function createUnresolvedRefCard(React) {
  const h = React.createElement;

  return function UnresolvedRefCard({ refId, targetPath, roots, onSelectRoot }) {
    const [query, setQuery] = React.useState("");
    const trimmed = query.trim().toLowerCase();
    const visibleRoots = trimmed
      ? roots.filter((r) => (r.label || "").toLowerCase().includes(trimmed) || (r.dir || "").toLowerCase().includes(trimmed))
      : roots;

    return h(
      "div",
      { className: "bwv-scroll" },
      h(
        "div",
        { className: "bwv-card" },
        h("div", { className: "bwv-title" }, "Unknown worktree reference"),
        h(
          "div",
          { className: "bwv-muted" },
          `This link points to worktree ref ${refId}, which is not mapped on this device. Choose the checkout to open${targetPath ? ` ${targetPath}` : ""} from:`,
        ),
        roots.length > 6
          ? h("input", {
              type: "search",
              className: "bwv-input",
              placeholder: `Filter ${roots.length} repositories…`,
              value: query,
              onChange: (e) => setQuery(e.target.value),
            })
          : null,
        roots.length > 0
          ? h(
              "div",
              {
                style: {
                  display: "flex",
                  flexDirection: "column",
                  gap: "6px",
                  marginTop: "4px",
                  maxHeight: "280px",
                  overflowY: "auto",
                },
              },
              visibleRoots.length > 0
                ? visibleRoots.map((r) =>
                    h(
                      "button",
                      {
                        key: r.dir,
                        type: "button",
                        className: "bwv-btn",
                        style: { justifyContent: "flex-start" },
                        title: r.dir,
                        onClick: () => onSelectRoot(r.dir),
                      },
                      r.label,
                    ),
                  )
                : h("div", { className: "bwv-muted" }, `No repositories match “${query.trim()}”.`),
            )
          : h(
              "div",
              { className: "bwv-muted" },
              "No workspace folders are configured for this channel. Add the repository folder in the channel Canvas or Settings → Plugins → Willem Viewer.",
            ),
      ),
    );
  };
}
