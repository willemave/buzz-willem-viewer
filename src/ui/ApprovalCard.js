/** Shared folder-approval and unresolved-worktree-ref prompt cards for FilePanel and DiffPanel. */
export function createApprovalCards(React) {
  const h = React.createElement;

  function ApprovalCard({ title, message, root, detailLabel, detail, actionLabel, onApprove }) {
    const [approveError, setApproveError] = React.useState("");

    const handleClick = () => {
      const res = onApprove?.();
      if (res && res.ok === false && res.error) {
        setApproveError(res.error);
      } else {
        setApproveError("");
      }
    };

    return h(
      "div",
      { className: "bwv-scroll" },
      h(
        "div",
        { className: "bwv-card" },
        h("div", { className: "bwv-title" }, title),
        h("div", { className: "bwv-muted" }, message),
        h("div", { className: "bwv-chip", title: root }, root),
        detail
          ? h(
              "div",
              { className: "bwv-muted", style: { wordBreak: "break-all" } },
              `${detailLabel}: ${detail}`,
            )
          : null,
        approveError ? h("div", { className: "bwv-error", role: "alert", style: { padding: 0 } }, approveError) : null,
        h(
          "div",
          { className: "bwv-row", style: { marginTop: "6px" } },
          h(
            "button",
            { type: "button", className: "bwv-btn bwv-btn-primary", onClick: handleClick },
            actionLabel,
          ),
        ),
      ),
    );
  }

  function UnresolvedRefCard({ refId, targetPath, roots, onSelectRoot }) {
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
        roots.length > 0
          ? h(
              "div",
              { style: { display: "flex", flexDirection: "column", gap: "6px", marginTop: "4px" } },
              roots.map((r) =>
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
              ),
            )
          : h(
              "div",
              { className: "bwv-muted" },
              "No workspace folders are configured for this channel. Add the repository folder in the channel Canvas or Settings → Plugins → Willem Viewer.",
            ),
      ),
    );
  }

  return { ApprovalCard, UnresolvedRefCard };
}
