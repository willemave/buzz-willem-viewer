import { createChatDiffStore, createComposerBridge } from "./composer-bridge.js";
import { createGitRunner } from "./git.js";
import { createSettingsStore } from "./settings.js";
import {
  baseName,
  BROWSER_PREFIX,
  buildBrowserTarget,
  buildChatDiffTarget,
  buildDiffTarget,
  buildFileTarget,
  DIFF_PREFIX,
  extractChatDiffs,
  findInlinePathRanges,
  isBrowsableWebUrl,
  parseViewerTarget,
  summarizePatchFiles,
} from "./targets.js";
import { createBrowserPanel } from "./ui/BrowserPanel.js";
import { createDiffPanel } from "./ui/DiffPanel.js";
import { createFilePanel } from "./ui/FilePanel.js";
import { createSettingsCard } from "./ui/SettingsCard.js";
import { injectViewerStyles } from "./ui/styles.js";

const AGENT_DIFF_INSTRUCTIONS = [
  "When you make code changes or discuss a diff, call `viewer_diff_link` (or emit a `viewer://diff` link) so the user can open it in the Buzz side viewer:",
  "- Working tree changes: `[View diff](viewer://diff?repo=<absolute-repo-or-worktree-path>&mode=working)`",
  "- Branch changes vs base: `[View diff](viewer://diff?repo=<path>&mode=branch&base=main&head=HEAD)`",
  "- Specific file subset: `[View diff](viewer://diff?repo=<path>&mode=working&files=src/a.ts,src/b.ts)`",
  "Link referenced local files as Markdown links (for example `[file.ts](path/to/file.ts#L10-L25)`) so clicking opens them in the side viewer.",
].join("\n");

const BADGE_LABELS = Object.freeze({
  diff: "DIFF",
  "chat-diff": "DIFF",
  "diff-file": "DIFF",
  markdown: "MD",
  pdf: "PDF",
  html: "HTML",
  json: "JSON",
  csv: "CSV",
  image: "IMG",
  video: "VIDEO",
  audio: "AUDIO",
  code: "CODE",
  unknown: "FILE",
  browser: "WEB",
});

export const inject = ["react", "panels", "conversation"];

export function apply(ctx) {
  const React = ctx.react;
  const h = React.createElement;
  const settingsStore = createSettingsStore();
  const composerBridge = createComposerBridge();
  const chatDiffStore = createChatDiffStore();

  // Mutable capability holder populated via ctx.inject so optional services wire in any order.
  const runtime = {
    git: ctx.host?.spawn ? createGitRunner(ctx.host.spawn.bind(ctx.host)) : null,
    BrowserView: ctx.browser?.View || null,
    browserAvailable: Boolean(ctx.browser?.available),
  };

  const wireOptional = (services, fn) => {
    if (typeof ctx.inject === "function") {
      ctx.inject(services, fn);
    } else if (services.every((name) => Boolean(ctx[name]))) {
      fn(ctx);
    }
  };

  wireOptional(["host"], (scope) => {
    if (scope.host?.spawn) {
      runtime.git = createGitRunner(scope.host.spawn.bind(scope.host));
    }
  });

  ctx.effect(() => injectViewerStyles());

  const deps = {
    ctx,
    get git() {
      return runtime.git;
    },
    get BrowserView() {
      return runtime.BrowserView;
    },
    settingsStore,
    composerBridge,
    chatDiffStore,
  };
  const DiffPanel = createDiffPanel(React, deps);
  const FilePanel = createFilePanel(React, deps);
  const BrowserPanel = createBrowserPanel(React, deps);

  function ViewerRouter({ target, context, channelContext }) {
    const settings = React.useSyncExternalStore(
      settingsStore.subscribe,
      settingsStore.snapshot,
      settingsStore.snapshot,
    );
    const parsed = React.useMemo(
      () =>
        parseViewerTarget(target, {
          allowWeb: true,
          allowLocal: settings.openLocalLinksInViewer,
        }),
      [target, settings.openLocalLinksInViewer],
    );

    const tabTitle = React.useMemo(() => {
      if (!parsed) return "Viewer";
      if (parsed.kind === "diff") return parsed.file ? `Diff · ${baseName(parsed.file)}` : "Changes";
      if (parsed.kind === "chat-diff") return "Chat diff";
      if (parsed.kind === "diff-file") return `Diff · ${baseName(parsed.path)}`;
      if (parsed.kind === "file") return baseName(parsed.path) || "File";
      if (parsed.kind === "browser") {
        try {
          return parsed.url ? new URL(parsed.url).hostname : "Browser";
        } catch {
          return "Browser";
        }
      }
      return "Viewer";
    }, [parsed]);

    ctx.panels.useTabTitle?.(tabTitle);

    if (!parsed) {
      return h("div", { className: "bwv-empty" }, `Unsupported viewer target: ${target}`);
    }
    if (parsed.kind === "diff" || parsed.kind === "chat-diff" || parsed.kind === "diff-file") {
      return h(DiffPanel, { target, parsed, context, channelContext, open: context?.open });
    }
    if (parsed.kind === "file") {
      return h(FilePanel, { target, parsed, context, channelContext, open: context?.open });
    }
    return h(BrowserPanel, { target, parsed, context, channelContext });
  }

  function ChannelViewerLauncher({ toggle, open, pressed }) {
    return h(
      "div",
      { className: "bwv-row" },
      h(
        "button",
        {
          type: "button",
          className: `bwv-btn ${pressed ? "bwv-btn-active" : ""}`,
          title: "Open worktree diff viewer in side panel",
          onClick: () => toggle(buildDiffTarget({ mode: "working" })),
        },
        "Diffs",
      ),
      h(
        "button",
        {
          type: "button",
          className: "bwv-btn",
          title: "Open side-panel browser",
          onClick: () => open(buildBrowserTarget("")),
        },
        "Browser",
      ),
    );
  }

  // 1. Primary viewer panel (order 0): diffs, chat diffs, explicit viewer:// targets, local/relative files.
  ctx.panels.register({
    id: "viewer",
    title: "Viewer",
    order: 0,
    keepOpen: true,
    inline: false,
    channelPlacement: "tab",
    channelLauncher: ChannelViewerLauncher,
    matches: (url) => {
      const settings = settingsStore.snapshot();
      const parsed = parseViewerTarget(url, {
        allowWeb: false,
        allowLocal: settings.openLocalLinksInViewer,
      });
      return Boolean(parsed);
    },
    component: ViewerRouter,
  });

  // 2. Fallback browser panel & link decorator (order 100 catch-all): wired via ctx.inject(["browser"]).
  wireOptional(["browser"], (scope) => {
    // Capture View once per browser service instance so React keeps component identity stable.
    runtime.BrowserView = scope.browser.View;
    runtime.browserAvailable = Boolean(scope.browser.available);

    scope.panels.register({
      id: "browser",
      title: "Browser",
      order: 100,
      keepOpen: true,
      inline: false,
      matches: (url) => {
        if (!scope.browser.available) return false;
        if (!settingsStore.snapshot().openWebLinksInViewer) return false;
        return isBrowsableWebUrl(url);
      },
      component: ViewerRouter,
    });

    scope.conversation.registerLink({
      id: "viewer-web-link",
      title: "Side-panel web link",
      order: 100,
      matches: (url) => {
        if (!scope.browser.available) return false;
        if (!settingsStore.snapshot().openWebLinksInViewer) return false;
        return isBrowsableWebUrl(url);
      },
      component: ({ url }) => {
        let short = url;
        try {
          const parsed = new URL(url);
          const path = parsed.pathname === "/" ? "" : parsed.pathname;
          short = `${parsed.hostname}${path.length > 36 ? `${path.slice(0, 35)}…` : path}`;
        } catch {
          // Keep raw URL on parse fallback.
        }
        return h(
          "span",
          { className: "bwv-link-chip" },
          h("span", null, short),
          h("span", { className: "bwv-link-badge" }, "WEB"),
        );
      },
    });
  });

  // 3. Link decorator for viewer/file links (order 0).
  ctx.conversation.registerLink({
    id: "viewer-local-link",
    title: "Viewer file & diff link",
    order: 0,
    matches: (url) => {
      const settings = settingsStore.snapshot();
      return Boolean(
        parseViewerTarget(url, { allowWeb: false, allowLocal: settings.openLocalLinksInViewer }),
      );
    },
    component: ({ url }) => {
      const parsed = parseViewerTarget(url, { allowWeb: false, allowLocal: true });
      const badge =
        parsed?.kind === "file"
          ? BADGE_LABELS[parsed.fileKind] || "FILE"
          : BADGE_LABELS[parsed?.kind] || "VIEW";
      const label =
        parsed?.kind === "diff"
          ? parsed.file
            ? `Diff: ${baseName(parsed.file)}`
            : parsed.files?.length
              ? `Diff (${parsed.files.length} files)`
              : "View diff"
          : parsed?.kind === "chat-diff"
            ? "View chat diff"
            : parsed?.kind === "browser"
              ? parsed.url || "Browser"
              : parsed?.path
                ? `${baseName(parsed.path)}${parsed.line ? `:L${parsed.line}` : ""}`
                : url;
      return h(
        "span",
        { className: "bwv-link-chip" },
        h("span", null, label),
        h("span", { className: "bwv-link-badge" }, badge),
      );
    },
  });

  // 4. Inline bare-path detector in plain prose (e.g. ./src/app.ts:42 or /Users/.../spec.pdf).
  ctx.conversation.registerInline({
    id: "viewer-inline-path",
    title: "Inline file path",
    matches: (content) => {
      if (!settingsStore.snapshot().openLocalLinksInViewer) return [];
      return findInlinePathRanges(content.text);
    },
    component: ({ text, open }) =>
      h(
        "button",
        {
          type: "button",
          className: "bwv-inline-path",
          title: `Open ${text} in side viewer`,
          onClick: (e) => {
            e.preventDefault();
            e.stopPropagation();
            open(text);
          },
        },
        text,
      ),
  });

  // 5. Chat diff accessory: detects ```diff / ```patch fences & typed message.diff in chat.
  ctx.conversation.registerAccessory({
    id: "viewer-chat-diff",
    title: "Open chat diff in viewer",
    placement: "message",
    component: ({ message, open }) => {
      const settings = React.useSyncExternalStore(
        settingsStore.subscribe,
        settingsStore.snapshot,
        settingsStore.snapshot,
      );
      if (!settings.showChatPatchButtons || !message) return null;

      const combinedPatch = React.useMemo(() => {
        if (typeof message.diff === "string" && message.diff.trim()) return message.diff;
        if (message.diff && typeof message.diff.patch === "string") return message.diff.patch;
        const blocks = extractChatDiffs(message.content);
        return blocks.length > 0 ? blocks.join("\n") : "";
      }, [message]);

      const fileCount = React.useMemo(
        () => (combinedPatch ? summarizePatchFiles(combinedPatch).length : 0),
        [combinedPatch],
      );

      if (!combinedPatch) return null;

      return h(
        "button",
        {
          type: "button",
          className: "bwv-msg-pill",
          onClick: () => {
            const id = message.id || `patch-${Date.now()}`;
            chatDiffStore.put(id, {
              patch: combinedPatch,
              label: `Chat diff (${fileCount || 1} ${fileCount === 1 ? "file" : "files"})`,
            });
            open(buildChatDiffTarget(id));
          },
        },
        fileCount > 0 ? `View diff (${fileCount} ${fileCount === 1 ? "file" : "files"})` : "View diff",
      );
    },
  });

  // 6. Invisible composer bridge: lets side-panel comments insert directly into the active chat draft.
  ctx.conversation.registerTool({
    id: "viewer-composer-bridge",
    title: "Viewer comment bridge",
    order: 999,
    component: function ComposerBridgeTool(props) {
      const ref = React.useRef(props);
      React.useLayoutEffect(() => {
        ref.current = props;
      });
      React.useLayoutEffect(() => {
        const handle = {
          get disabled() {
            return ref.current.disabled;
          },
          insertText: (text) => ref.current.insertText(text),
          focus: () => ref.current.focus(),
        };
        return composerBridge.register(props.scope, props.channelId, props.threadRootId, handle);
      }, [props.scope, props.channelId, props.threadRootId]);
      return null;
    },
  });

  // 7. Agent prompting + validated diff-link tool (wired via ctx.inject(["agents"])).
  wireOptional(["agents"], (scope) => {
    if (scope.agents.addInstructions) {
      scope.agents.addInstructions({
        id: "willem-viewer-diff-links",
        text: AGENT_DIFF_INSTRUCTIONS,
        when: () => settingsStore.snapshot().addAgentDiffInstructions,
      });
    }

    if (scope.agents.addTool) {
      scope.agents.addTool({
        name: "viewer_diff_link",
        description:
          "Build a validated Markdown link that opens a Git worktree or file-set diff in Buzz's Willem Viewer side panel.",
        inputSchema: {
          type: "object",
          properties: {
            repo: { type: "string", description: "Absolute repository or git worktree path." },
            mode: {
              type: "string",
              enum: ["working", "staged", "unstaged", "branch", "range"],
              description: "Diff comparison mode (default: working).",
            },
            base: { type: "string", description: "Base ref for branch or range comparisons (e.g. main)." },
            head: { type: "string", description: "Head ref for branch or range comparisons (default: HEAD)." },
            files: {
              type: "array",
              items: { type: "string" },
              description: "Optional repository-relative file subset to focus the diff on.",
            },
            file: { type: "string", description: "Optional initial file path to select." },
            label: { type: "string", description: "Link label (default: View diff)." },
          },
          required: ["repo"],
          additionalProperties: false,
        },
        call: async (_client, _context, args) => {
          const repo = typeof args?.repo === "string" ? args.repo.trim() : "";
          if (!repo) throw new Error("repo is required");
          const mode = typeof args?.mode === "string" ? args.mode : "working";
          const files = Array.isArray(args?.files)
            ? args.files.filter((f) => typeof f === "string" && f.trim()).map((f) => f.trim())
            : [];
          const url = buildDiffTarget({
            repo,
            mode,
            base: typeof args?.base === "string" ? args.base.trim() || undefined : undefined,
            head: typeof args?.head === "string" ? args.head.trim() || undefined : undefined,
            files,
            file: typeof args?.file === "string" ? args.file.trim() || undefined : undefined,
          });
          const label =
            typeof args?.label === "string" && args.label.trim()
              ? args.label.trim().replace(/[[\]]/g, "")
              : files.length > 0
                ? `View diff (${files.length} ${files.length === 1 ? "file" : "files"})`
                : "View diff";
          return JSON.stringify({ url, markdown: `[${label}](${url})` }, null, 2);
        },
      });
    }
  });

  // 8. Settings card under Settings -> Plugins -> Willem Viewer.
  wireOptional(["settingsCards"], (scope) => {
    scope.settingsCards.register({
      id: "willem-viewer",
      title: "Willem Viewer",
      group: "Plugins",
      component: createSettingsCard(React, settingsStore),
    });
  });
}

export { DIFF_PREFIX, BROWSER_PREFIX, buildDiffTarget, buildFileTarget, buildBrowserTarget };
