import { externalLinkProps } from "../link-activation.js";
import { browserDestination, isBrowsableWebUrl, stripUrlCredentials } from "../targets.js";
import { createCommentStrip } from "./CommentStrip.js";
import { createIcons } from "./icons.js";

function normalizeAddressInput(raw) {
  const value = String(raw || "").trim();
  if (!value) return "";
  if (/^https?:\/\//i.test(value)) return value;
  if (/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(value)) {
    return `http://${value}`;
  }
  return `https://${value}`;
}

export function createBrowserPanel(React, deps) {
  const h = React.createElement;
  const icons = deps.icons || createIcons(React);
  const CommentStrip = createCommentStrip(React);

  return function BrowserPanel({ parsed, conversation, browser, host }) {
    const { composerBridge, settingsStore } = deps;
    const initialUrl = parsed.url || "";
    const [activeUrl, setActiveUrl] = React.useState(initialUrl);
    const [urlInput, setUrlInput] = React.useState(initialUrl);

    React.useEffect(() => {
      if (parsed.url) {
        setActiveUrl(parsed.url);
        setUrlInput(parsed.url);
      }
    }, [parsed.url]);

    const BrowserView = browser?.View;
    const browserAvailable = Boolean(browser?.available && BrowserView);
    // A settings edit applies on the next navigation. Keep a running webpage and its history mounted.
    const destination = React.useMemo(
      () => browserDestination(activeUrl, settingsStore.snapshot().systemBrowserHosts),
      [activeUrl, settingsStore],
    );
    const embed = destination === "viewer" && browserAvailable;
    const externalHref = stripUrlCredentials(activeUrl);

    const submitUrl = (e) => {
      e.preventDefault();
      const next = normalizeAddressInput(urlInput);
      if (isBrowsableWebUrl(next)) {
        setActiveUrl(next);
      }
    };

    return h(
      "div",
      { className: "bwv-panel" },
      !destination
        ? h(
            "div",
            { className: "bwv-scroll" },
            h(
              "form",
              { className: "bwv-card", onSubmit: submitUrl },
              h("div", { className: "bwv-title" }, "Open a website beside chat"),
              h(
                "div",
                { className: "bwv-muted" },
                "Uses Buzz’s native Wry browser (private storage, back/forward/reload, and docked comment-to-chat).",
              ),
              h(
                "div",
                { className: "bwv-row", style: { marginTop: "6px" } },
                h("input", {
                  type: "text",
                  className: "bwv-input bwv-grow",
                  "aria-label": "Website address",
                  placeholder: "Enter a website URL or localhost:3000",
                  value: urlInput,
                  onChange: (e) => setUrlInput(e.target.value),
                  autoFocus: true,
                }),
                h("button", { type: "submit", className: "bwv-btn bwv-btn-primary" }, "Go"),
              ),
            ),
          )
        : embed
          ? h(
              "div",
              { className: "bwv-browser-stage" },
              h(BrowserView, { url: activeUrl, label: activeUrl }),
            )
          : h(
              "div",
              { className: "bwv-scroll" },
              h(
                "div",
                { className: "bwv-card" },
                h(
                  "div",
                  { className: "bwv-title" },
                  destination === "system"
                    ? "This site opens in your system browser"
                    : "Native browser unavailable on this client",
                ),
                h("div", { className: "bwv-muted", style: { wordBreak: "break-all" } }, activeUrl),
                h(
                  "a",
                  {
                    ...externalLinkProps(externalHref),
                    className: "bwv-btn bwv-btn-primary",
                    style: { textDecoration: "none" },
                  },
                  "Open in system browser",
                ),
              ),
            ),
      h(CommentStrip, {
        kind: "browser",
        title: "",
        url: externalHref,
        scope: conversation.scope,
        channelId: conversation.channelId,
        threadRootId: conversation.threadRootId,
        explicitThread: Boolean(conversation.explicitThread),
        composerBridge,
        host,
        actionLabel: embed ? "Comment on original link" : "Comment on link",
        actionTitle: embed
          ? "Comment referencing the originally opened URL (in-page navigation is not tracked)"
          : undefined,
        extraActions: embed
          ? h(
              "a",
              {
                ...externalLinkProps(externalHref),
                className: "bwv-btn bwv-btn-ghost",
                title: "Open originally opened URL in system browser (in-page navigation is not tracked)",
              },
              icons.external(),
              "Open original link",
            )
          : null,
      }),
    );
  };
}
