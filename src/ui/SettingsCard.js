export function createSettingsCard(React, settingsStore) {
  const h = React.createElement;

  return function WillemViewerSettings() {
    const settings = React.useSyncExternalStore(
      settingsStore.subscribe,
      settingsStore.snapshot,
      settingsStore.snapshot,
    );
    const [rootsText, setRootsText] = React.useState(settings.extraRoots.join("\n"));

    React.useEffect(() => {
      setRootsText(settings.extraRoots.join("\n"));
    }, [settings.extraRoots.join("\n")]);

    const toggleRow = (key, label, hint) =>
      h(
        "label",
        {
          style: {
            display: "flex",
            alignItems: "flex-start",
            justifyContent: "space-between",
            gap: "12px",
            padding: "8px 0",
            borderBottom: "1px solid var(--border-subtle, rgba(128,128,128,0.16))",
            cursor: "pointer",
          },
        },
        h(
          "span",
          { style: { display: "flex", flexDirection: "column", gap: "2px" } },
          h("span", { style: { fontWeight: 500, fontSize: "13px" } }, label),
          h("span", { style: { fontSize: "12px", opacity: 0.72 } }, hint),
        ),
        h("input", {
          type: "checkbox",
          checked: Boolean(settings[key]),
          onChange: (e) => settingsStore.update({ [key]: e.target.checked }),
          style: { marginTop: "3px" },
        }),
      );

    return h(
      "div",
      { style: { display: "flex", flexDirection: "column", gap: "10px", maxWidth: "560px" } },
      toggleRow(
        "openWebLinksInViewer",
        "Open web links in side browser",
        "Opens ordinary http(s) chat links in the native Wry side panel (Docs, GitHub, and Builderlab keep their own panels).",
      ),
      toggleRow(
        "openLocalLinksInViewer",
        "Open local & relative file links in viewer",
        "Decorates Markdown file links and inline file paths to open diffs, Markdown, PDF, HTML, code, JSON, CSV, and media beside chat.",
      ),
      toggleRow(
        "addAgentDiffInstructions",
        "Prompt agents to include clickable diff links",
        "Adds short instructions via ctx.agents.addInstructions so agents emit clickable [View diff](viewer://diff?...) links.",
      ),
      toggleRow(
        "showChatPatchButtons",
        "Show View diff button on chat patch blocks",
        "Adds a compact button beneath messages with ```diff or ```patch blocks to open them in the Pierre diff viewer.",
      ),
      h(
        "div",
        { style: { display: "flex", alignItems: "center", justifyContent: "space-between", padding: "6px 0" } },
        h(
          "span",
          { style: { display: "flex", flexDirection: "column", gap: "2px" } },
          h("span", { style: { fontWeight: 500, fontSize: "13px" } }, "Default diff layout"),
          h("span", { style: { fontSize: "12px", opacity: 0.72 } }, "Auto uses Unified below 760px and Split at 760px+."),
        ),
        h(
          "select",
          {
            className: "bwv-select",
            value: settings.defaultDiffStyle,
            onChange: (e) => settingsStore.update({ defaultDiffStyle: e.target.value }),
          },
          h("option", { value: "auto" }, "Auto (760px)"),
          h("option", { value: "unified" }, "Unified"),
          h("option", { value: "split" }, "Split"),
        ),
      ),
      h(
        "div",
        { style: { display: "flex", flexDirection: "column", gap: "6px", paddingTop: "4px" } },
        h("label", { style: { fontWeight: 500, fontSize: "13px" } }, "Extra workspace folders (one path per line)"),
        h(
          "span",
          { style: { fontSize: "12px", opacity: 0.72 } },
          "Fallback local repo roots when a chat has no workspace Canvas (e.g. ~/.buzz/REPOS/my-app).",
        ),
        h("textarea", {
          className: "bwv-textarea",
          rows: 3,
          value: rootsText,
          onChange: (e) => setRootsText(e.target.value),
          onBlur: () =>
            settingsStore.update({
              extraRoots: rootsText
                .split(/\r?\n/)
                .map((s) => s.trim())
                .filter(Boolean),
            }),
          placeholder: "/Users/willem/.buzz/REPOS/my-repo",
        }),
      ),
      settings.approvedRoots?.length > 0
        ? h(
            "div",
            { style: { display: "flex", flexDirection: "column", gap: "4px", paddingTop: "4px" } },
            h("span", { style: { fontWeight: 500, fontSize: "13px" } }, `Approved local folders (${settings.approvedRoots.length})`),
            settings.approvedRoots.map((root) =>
              h(
                "div",
                { key: root, className: "bwv-row" },
                h("span", { className: "bwv-chip bwv-grow", title: root }, root),
                h(
                  "button",
                  {
                    type: "button",
                    className: "bwv-btn",
                    onClick: () =>
                      settingsStore.update({
                        approvedRoots: settings.approvedRoots.filter((r) => r !== root),
                      }),
                  },
                  "Revoke",
                ),
              ),
            ),
          )
        : null,
      h(
        "div",
        { style: { display: "flex", gap: "8px", paddingTop: "4px" } },
        h(
          "button",
          {
            type: "button",
            className: "bwv-btn",
            onClick: () => settingsStore.reset(),
          },
          "Reset defaults",
        ),
      ),
    );
  };
}
