import {
  createAttachmentStore,
  createChatDiffStore,
  createComposerBridge,
  createRepoRegistry,
} from "./composer-bridge.js";
import { createGitRunner } from "./git.js";
import { cleanupPdfWorker } from "./pdf-viewer.js";
import { disposeHighlighter } from "./pierre.js";
import { createSettingsStore } from "./settings.js";
import {
  ATTACHMENT_PREFIX,
  baseName,
  BROWSER_PREFIX,
  buildAttachmentTarget,
  buildBrowserTarget,
  buildChatDiffTarget,
  buildDiffTarget,
  buildFileTarget,
  classifyAttachment,
  clearLocalBranches,
  countPatchFiles,
  DIFF_PREFIX,
  extractChatDiffs,
  findInlinePathRanges,
  isBrowsableWebUrl,
  isViewableAttachment,
  parseViewerTarget,
  resolveBacktickTarget,
} from "./targets.js";
import { createAttachmentPanel } from "./ui/AttachmentPanel.js";
import { createBrowserPanel } from "./ui/BrowserPanel.js";
import { createCommentStrip } from "./ui/CommentStrip.js";
import { clearAllCommentStores } from "./ui/comments.js";
import { createDiffPanel } from "./ui/DiffPanel.js";
import { createFilePanel } from "./ui/FilePanel.js";
import { createIcons } from "./ui/icons.js";
import { createSettingsCard } from "./ui/SettingsCard.js";
import { injectViewerStyles } from "./ui/styles.js";

const AGENT_DIFF_INSTRUCTIONS = [
  "When you make code changes or discuss a diff, call `viewer_diff_link` to get a clickable `[View diff](viewer://diff?ref=...)` link for the Buzz side viewer.",
  "Do not paste raw absolute machine checkout paths into chat links; `viewer_diff_link` mints an opaque local reference automatically.",
  "Use repository-relative Markdown links for referenced files (for example `[file.ts](src/file.ts#L10-L25)`) so clicking opens them in the side viewer.",
].join("\n");

const BADGE_LABELS = Object.freeze({
  diff: "DIFF",
  "chat-diff": "DIFF",
  "diff-file": "DIFF",
  attachment: "FILE",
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

const INLINE_WRAPPER_TAGS = new Set(["SPAN", "STRONG", "B", "EM", "I", "MARK", "DEL", "S", "SMALL"]);
const INLINE_PHRASING_TAGS = new Set([
  ...INLINE_WRAPPER_TAGS,
  "CODE",
  "A",
  "ABBR",
  "SUB",
  "SUP",
  "U",
  "TIME",
]);

function readSiblingText(el, direction, maxChars) {
  const prop = direction === "before" ? "previousSibling" : "nextSibling";
  let out = "";
  let current = el;
  for (let depth = 0; depth < 2 && current; depth++) {
    let node = current[prop];
    let steps = 0;
    while (node && steps < 6 && out.length < maxChars) {
      if (node.nodeType === 3) {
        const chunk = node.nodeValue || "";
        out = direction === "before" ? chunk + out : out + chunk;
      } else if (node.nodeType === 1 && INLINE_PHRASING_TAGS.has(node.tagName)) {
        const chunk = node.textContent || "";
        out = direction === "before" ? chunk + out : out + chunk;
      } else {
        return direction === "before" ? out.slice(-maxChars) : out.slice(0, maxChars);
      }
      node = node[prop];
      steps++;
    }
    if (out.length >= maxChars) break;
    const parent = current.parentElement;
    if (!parent || !INLINE_WRAPPER_TAGS.has(parent.tagName)) break;
    current = parent;
  }
  return direction === "before" ? out.slice(-maxChars) : out.slice(0, maxChars);
}

function attachmentTypeLabel(fileKind, fileName) {
  switch (fileKind) {
    case "markdown":
      return "Markdown file";
    case "pdf":
      return "PDF file";
    case "html":
      return "HTML file";
    case "json":
      return /\.(?:jsonl|ndjson)$/i.test(fileName) ? "JSONL file" : "JSON file";
    case "csv":
      return /\.tsv$/i.test(fileName) ? "TSV file" : "CSV file";
    case "diff":
      return "Diff file";
    default:
      return /\.(?:txt|log)$/i.test(fileName) ? "Text file" : "Code file";
  }
}

function createRuntimeStore(initial) {
  let state = initial;
  const listeners = new Set();
  return {
    snapshot: () => state,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    update(patch) {
      state = { ...state, ...patch };
      for (const fn of listeners) fn();
    },
  };
}

export const inject = ["react", "panels", "conversation", "relay"];

export function apply(ctx) {
  const React = ctx.react;
  const h = React.createElement;
  const settingsStore = createSettingsStore();
  const composerBridge = createComposerBridge();
  const chatDiffStore = createChatDiffStore();
  const attachmentStore = createAttachmentStore();
  const repoRegistry = createRepoRegistry();

  // Reactive capability store so panels immediately adopt replaced or retired host/browser/relay state.
  const runtimeStore = createRuntimeStore({
    host: ctx.host || null,
    git: ctx.host?.spawn ? createGitRunner(ctx.host.spawn.bind(ctx.host)) : null,
    scope: ctx.relay?.snapshot?.()?.scope || "",
    browser: {
      available: Boolean(ctx.browser?.available),
      View: ctx.browser?.View || null,
    },
  });

  const wireOptional = (services, fn) => {
    if (typeof ctx.inject === "function") {
      ctx.inject(services, fn);
    } else if (services.every((name) => Boolean(ctx[name]))) {
      fn(ctx);
    }
  };

  wireOptional(["host"], (scope) => {
    const nextHost = scope.host || null;
    const nextGit = nextHost?.spawn ? createGitRunner(nextHost.spawn.bind(nextHost)) : null;
    runtimeStore.update({ host: nextHost, git: nextGit });
    scope.effect?.(() => () => {
      if (runtimeStore.snapshot().host === nextHost) {
        runtimeStore.update({ host: null, git: null });
      }
    });
  });

  ctx.effect(() => {
    const removeStyles = injectViewerStyles();
    const syncRelayScope = () => {
      const nextScope = ctx.relay?.snapshot?.()?.scope || "";
      if (runtimeStore.snapshot().scope !== nextScope) {
        runtimeStore.update({ scope: nextScope });
      }
    };
    syncRelayScope();
    const unsubRelay = ctx.relay?.subscribe?.(syncRelayScope);
    return () => {
      unsubRelay?.();
      removeStyles();
      cleanupPdfWorker();
      clearAllCommentStores();
      clearLocalBranches();
      try {
        disposeHighlighter?.();
      } catch {
        // Ignore highlighter disposal errors on unload.
      }
    };
  });

  const CommentStrip = createCommentStrip(React);
  const icons = createIcons(React);
  const deps = {
    ctx,
    CommentStrip,
    settingsStore,
    composerBridge,
    chatDiffStore,
    attachmentStore,
    repoRegistry,
  };
  const DiffPanel = createDiffPanel(React, deps);
  const FilePanel = createFilePanel(React, deps);
  const AttachmentPanel = createAttachmentPanel(React, deps);
  const BrowserPanel = createBrowserPanel(React, deps);

  function ViewerRouter({ target, context, channelContext }) {
    const openLocalLinks = React.useSyncExternalStore(
      settingsStore.subscribe,
      () => settingsStore.snapshot().openLocalLinksInViewer,
      () => true,
    );
    const runtime = React.useSyncExternalStore(
      runtimeStore.subscribe,
      runtimeStore.snapshot,
      runtimeStore.snapshot,
    );

    const parsed = React.useMemo(
      () => parseViewerTarget(target, { allowWeb: true, allowLocal: openLocalLinks }),
      [target, openLocalLinks],
    );

    const tabTitle = React.useMemo(() => {
      if (!parsed || parsed.kind === "browser") return undefined;
      if (parsed.kind === "diff") return parsed.file ? `Diff · ${baseName(parsed.file)}` : "Changes";
      if (parsed.kind === "chat-diff") return "Chat diff";
      if (parsed.kind === "attachment") return attachmentStore.get(parsed.id)?.name || "File";
      if (parsed.kind === "diff-file") return `Diff · ${baseName(parsed.path)}`;
      if (parsed.kind === "file") return baseName(parsed.path) || "File";
      return "Viewer";
    }, [parsed]);

    // Let BrowserHostView own the live webpage tab title for browser tabs.
    ctx.panels.useTabTitle?.(tabTitle);

    const scope = channelContext?.scope || runtime.scope || ctx.relay?.snapshot?.()?.scope;
    const channelId = context?.channelId || channelContext?.channelId;
    const threadRootId = channelContext?.threadId || context?.rootId;
    const conversation = React.useMemo(
      () => ({ scope, channelId, threadRootId }),
      [scope, channelId, threadRootId],
    );

    if (!parsed) {
      return h("div", { className: "bwv-empty" }, `Unsupported viewer target: ${target}`);
    }
    if (parsed.kind === "diff" || parsed.kind === "chat-diff" || parsed.kind === "diff-file") {
      return h(DiffPanel, {
        key: target,
        target,
        parsed,
        conversation,
        host: runtime.host,
        git: runtime.git,
        open: context?.open,
      });
    }
    if (parsed.kind === "attachment") {
      return h(AttachmentPanel, {
        key: target,
        parsed,
        conversation,
        host: runtime.host,
        open: context?.open,
      });
    }
    if (parsed.kind === "file") {
      return h(FilePanel, {
        key: target,
        parsed,
        conversation,
        host: runtime.host,
        git: runtime.git,
        open: context?.open,
      });
    }
    return h(BrowserPanel, { parsed, conversation, browser: runtime.browser, host: runtime.host });
  }

  // Same markup as Buzz's own top-bar icon buttons (IconButton size="toolbar"),
  // so the host's styles give them its hover, pressed and focus states.
  const toolbarButton = ({ label, title, pressed, onClick, icon }) =>
    h(
      "button",
      {
        type: "button",
        "data-buzz-ui": "",
        className: "buzz-button",
        "data-variant": "ghost",
        "data-size": "sm",
        "data-button-shape": "capsule",
        "data-icon-variant": "ghost",
        "data-icon-size": "toolbar",
        "data-icon-shape": "control",
        ...(pressed === undefined ? {} : { "aria-pressed": pressed, "data-selected": pressed ? "" : undefined }),
        "aria-label": label,
        title,
        onClick,
      },
      h("span", { className: "buzz-button-label" }, icon),
    );

  function ChannelViewerLauncher({ toggle, open, pressed }) {
    return h(
      "div",
      { className: "bwv-launcher" },
      toolbarButton({
        label: "Open diff viewer",
        title: "Open worktree diff viewer in side panel",
        pressed: Boolean(pressed),
        onClick: () => toggle(buildDiffTarget({ mode: "working" })),
        icon: icons.diff(),
      }),
      toolbarButton({
        label: "Open browser",
        title: "Open side-panel browser",
        onClick: () => open(buildBrowserTarget("")),
        icon: icons.globe(),
      }),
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
      return Boolean(parseViewerTarget(url, { allowWeb: false, allowLocal: settings.openLocalLinksInViewer }));
    },
    component: ViewerRouter,
  });

  // 2. Fallback browser panel (order 100 catch-all): wired via ctx.inject(["browser"]).
  wireOptional(["browser"], (scope) => {
    const nextBrowser = {
      available: Boolean(scope.browser?.available),
      View: scope.browser?.View || null,
    };
    runtimeStore.update({ browser: nextBrowser });
    scope.effect?.(() => () => {
      if (runtimeStore.snapshot().browser === nextBrowser) {
        runtimeStore.update({ browser: { available: false, View: null } });
      }
    });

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
      const parsed = React.useMemo(
        () => parseViewerTarget(url, { allowWeb: false, allowLocal: true }),
        [url],
      );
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
  // Rendered as a native inline <a> with inherited font and no box chrome so Buzz's
  // virtualizer row height stays unchanged during WebKit scrolling.
  ctx.conversation.registerInline({
    id: "viewer-inline-path",
    title: "Inline file path",
    matches: (content) => {
      if (!settingsStore.snapshot().openLocalLinksInViewer) return [];
      return findInlinePathRanges(content.text);
    },
    component: ({ text, open }) =>
      h(
        "a",
        {
          href: buildFileTarget({ path: text }),
          className: "bwv-inline-path",
          title: `Open ${text} in side viewer`,
          onClick: (e) => {
            e.preventDefault();
            e.stopPropagation();
            open(text);
          },
          onKeyDown: (e) => {
            if (e.key === " ") {
              e.preventDefault();
              e.stopPropagation();
              open(text);
            }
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
      // Subscribe only to the single boolean so unrelated settings updates never re-render chat rows.
      const showButtons = React.useSyncExternalStore(
        settingsStore.subscribe,
        () => settingsStore.snapshot().showChatPatchButtons,
        () => true,
      );

      const content = typeof message?.content === "string" ? message.content : "";
      const hasTypedDiff = Boolean(message?.diff);

      const combinedPatch = React.useMemo(() => {
        if (!showButtons || !content) return "";
        if (hasTypedDiff && content.trim()) return content;
        const blocks = extractChatDiffs(content);
        return blocks.length > 0 ? blocks.join("\n") : "";
      }, [showButtons, content, hasTypedDiff]);

      const fileCount = React.useMemo(
        () => (combinedPatch ? countPatchFiles(combinedPatch) : 0),
        [combinedPatch],
      );

      if (!showButtons || !combinedPatch) return null;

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

  // 5b. Inline clickable backticked URLs, viewer:// targets, and file paths (no bottom pills).
  ctx.conversation.registerAccessory({
    id: "viewer-inline-backticks",
    title: "Clickable inline backticked paths & URLs",
    placement: "message",
    component: function InlineBacktickEnhancer({ message, open }) {
      const flagKey = React.useSyncExternalStore(
        settingsStore.subscribe,
        () => {
          const s = settingsStore.snapshot();
          return `${s.openBacktickTargets ? 1 : 0}:${s.openLocalLinksInViewer ? 1 : 0}`;
        },
        () => "1:1",
      );
      const enabled = flagKey[0] === "1";
      const allowLocal = flagKey[2] === "1";
      const content = typeof message?.content === "string" ? message.content : "";
      const hasBackticks = enabled && content.includes("`");

      const anchorRef = React.useRef(null);
      const openRef = React.useRef(open);
      openRef.current = open;

      React.useEffect(() => {
        if (!hasBackticks) return undefined;
        const rowEl = anchorRef.current?.closest?.("[data-message-id]");
        if (!rowEl || typeof rowEl.querySelectorAll !== "function") return undefined;

        const bound = new Map();

        const enhance = () => {
          const seen = new Set();
          for (const codeEl of rowEl.querySelectorAll("code")) {
            if (codeEl.closest("pre, a, button, [contenteditable='true'], [contenteditable='']")) continue;
            if (codeEl.closest("[data-message-id]") !== rowEl) continue;
            const text = codeEl.textContent || "";
            const needsProseContext =
              text.includes("/") && !text.includes("://") && !text.startsWith("/") && !text.startsWith(".");
            const beforeText = needsProseContext ? readSiblingText(codeEl, "before", 64) : "";
            const afterText = needsProseContext ? readSiblingText(codeEl, "after", 32) : "";
            const hit = resolveBacktickTarget(text, { allowLocal, beforeText, afterText });
            if (!hit) continue;
            seen.add(codeEl);

            const existing = bound.get(codeEl);
            if (existing && existing.target === hit.target) continue;
            if (existing) {
              existing.undo();
              bound.delete(codeEl);
            }

            const prevRole = codeEl.getAttribute("role");
            const prevTabIndex = codeEl.getAttribute("tabindex");
            const prevTitle = codeEl.getAttribute("title");

            codeEl.classList.add("bwv-inline-code-link");
            codeEl.setAttribute("role", "button");
            codeEl.setAttribute("tabindex", "0");
            codeEl.setAttribute("title", `Open ${hit.title} in Willem Viewer`);

            const onClick = (event) => {
              if (event.defaultPrevented) return;
              const selection = codeEl.ownerDocument?.getSelection?.();
              if (selection && !selection.isCollapsed) return;
              event.preventDefault();
              event.stopPropagation();
              openRef.current?.(hit.target);
            };
            const onKeyDown = (event) => {
              if (event.key !== "Enter" && event.key !== " ") return;
              event.preventDefault();
              event.stopPropagation();
              openRef.current?.(hit.target);
            };

            codeEl.addEventListener("click", onClick);
            codeEl.addEventListener("keydown", onKeyDown);

            bound.set(codeEl, {
              target: hit.target,
              undo: () => {
                codeEl.removeEventListener("click", onClick);
                codeEl.removeEventListener("keydown", onKeyDown);
                codeEl.classList.remove("bwv-inline-code-link");
                if (prevRole === null) codeEl.removeAttribute("role");
                else codeEl.setAttribute("role", prevRole);
                if (prevTabIndex === null) codeEl.removeAttribute("tabindex");
                else codeEl.setAttribute("tabindex", prevTabIndex);
                if (prevTitle === null) codeEl.removeAttribute("title");
                else codeEl.setAttribute("title", prevTitle);
              },
            });
          }

          for (const [el, rec] of bound.entries()) {
            if (!seen.has(el)) {
              rec.undo();
              bound.delete(el);
            }
          }
        };

        enhance();
        const observer =
          typeof MutationObserver !== "undefined"
            ? new MutationObserver(() => enhance())
            : null;
        observer?.observe(rowEl, { childList: true, subtree: true });

        return () => {
          observer?.disconnect();
          for (const rec of bound.values()) rec.undo();
          bound.clear();
        };
      }, [hasBackticks, message?.id, content, allowLocal]);

      if (!hasBackticks) return null;
      return h("span", { ref: anchorRef, hidden: true, "aria-hidden": "true" });
    },
  });

  // 5c. Attached viewable files (Markdown, PDF, HTML, JSON, CSV, diff, code/text) via Buzz's native FileCard preview.
  if (typeof ctx.conversation.registerAttachment === "function") {
    ctx.conversation.registerAttachment({
      id: "viewer-file-attachment",
      title: "File attachment viewer",
      matches: isViewableAttachment,
      component: function FileAttachmentCard({ attachment, source, message, FileCard, open, onRemove }) {
        const fileKind = classifyAttachment(attachment) || "code";
        const fileName = attachment?.name || "attachment";
        const typeLabel = attachmentTypeLabel(fileKind, fileName);
        const handlePreview = () => {
          const id = `${message?.id || "att"}:${attachment?.url || source || fileName}`;
          attachmentStore.put(id, {
            name: fileName,
            fileKind,
            mime: attachment?.mime || "",
            size: attachment?.size,
            url: attachment?.url || "",
            source,
          });
          open(buildAttachmentTarget(id));
        };

        if (FileCard) {
          return h(FileCard, {
            attachment,
            source,
            onOpenLink: open,
            typeLabel,
            onPreview: handlePreview,
          });
        }

        return h(
          "div",
          { className: "bwv-row" },
          h(
            "button",
            { type: "button", className: "bwv-msg-pill", onClick: handlePreview },
            `${fileName} (${typeLabel})`,
          ),
          onRemove
            ? h(
                "button",
                { type: "button", className: "bwv-btn", "aria-label": `Remove ${fileName}`, onClick: onRemove },
                "×",
              )
            : null,
        );
      },
    });
  }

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
          const activeHost = runtimeStore.snapshot().host;
          const canonical = activeHost?.resolveDirectory
            ? await activeHost.resolveDirectory(repo, { create: false }).catch(() => repo)
            : repo;
          const ref = repoRegistry.refFor(canonical);
          const mode = typeof args?.mode === "string" ? args.mode : "working";
          const files = Array.isArray(args?.files)
            ? args.files.filter((f) => typeof f === "string" && f.trim()).map((f) => f.trim())
            : [];
          const url = buildDiffTarget({
            ref,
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
          return JSON.stringify({ ref, url, markdown: `[${label}](${url})` }, null, 2);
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

export {
  ATTACHMENT_PREFIX,
  BROWSER_PREFIX,
  buildAttachmentTarget,
  buildBrowserTarget,
  buildDiffTarget,
  buildFileTarget,
  DIFF_PREFIX,
};
