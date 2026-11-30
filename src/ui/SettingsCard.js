export function createSettingsCard(React, settingsStore) {
  const h = React.createElement;

  return function WillemViewerSettings() {
    const settings = React.useSyncExternalStore(
      settingsStore.subscribe,
      settingsStore.snapshot,
      settingsStore.snapshot,
    );
    const joinedRoots = settings.extraRoots.join("\n");
    const [rootsText, setRootsText] = React.useState(joinedRoots);

    React.useEffect(() => {
      setRootsText(joinedRoots);
    }, [joinedRoots]);

    const toggleRow = (key, label, hint) =>
      h(
        "label",
        { className: "bwv-settings-row" },
        h(
          "span",
          { className: "bwv-settings-col" },
          h("span", { className: "bwv-settings-label" }, label),
          h("span", { className: "bwv-muted" }, hint),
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
      { className: "bwv-settings" },
      toggleRow(
        "openWebLinksInViewer",
        "Open web links in side browser",
        "Opens ordinary http(s) chat links in the native Wry side panel (Docs, GitHub, and Builderlab keep their own panels).",
      ),
      h(
        "label",
        { className: "bwv-settings-col" },
        h("span", { className: "bwv-settings-label" }, "Sites to open in your system browser"),
        h("span", { className: "bwv-muted" }, "Applies to links opened from Buzz. Enter one hostname per line, or *.example.com for subdomains."),
        h("textarea", {
          key: settings.systemBrowserHosts.join("\n"),
          defaultValue: settings.systemBrowserHosts.join("\n"),
          className: "bwv-textarea",
          rows: 2,
          spellCheck: false,
          onBlur: (e) => {
            const input = e.currentTarget;
            const saved = settingsStore.update({ systemBrowserHosts: input.value.split(/\r?\n/) });
            input.value = saved.systemBrowserHosts.join("\n");
          },
        }),
      ),
      toggleRow(
        "openLocalLinksInViewer",
        "Open local & relative file links in viewer",
        "Decorates Markdown file links and inline file paths to open diffs, Markdown, PDF, HTML, code, JSON, CSV, and media beside chat.",
      ),
      toggleRow(
        "openBacktickTargets",
        "Make backticked URLs & file paths clickable inline",
        "Makes URLs and file paths inside inline code clickable.",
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
        { className: "bwv-settings-row", style: { alignItems: "center", cursor: "default" } },
        h(
          "span",
          { className: "bwv-settings-col" },
          h("span", { className: "bwv-settings-label" }, "Default diff layout"),
          h("span", { className: "bwv-muted" }, "Auto uses Unified below 760px and Split at 760px+."),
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
        { className: "bwv-settings-col", style: { gap: "6px", paddingTop: "4px" } },
        h("label", { className: "bwv-settings-label" }, "Extra workspace folders (one path per line)"),
        h(
          "span",
          { className: "bwv-muted" },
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
            { className: "bwv-settings-col", style: { gap: "4px", paddingTop: "4px" } },
            h("span", { className: "bwv-settings-label" }, `Approved local folders (${settings.approvedRoots.length})`),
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
        { className: "bwv-row", style: { paddingTop: "4px" } },
        h(
          "button",
          { type: "button", className: "bwv-btn", onClick: () => settingsStore.reset() },
          "Reset defaults",
        ),
      ),
    );
  };
}
