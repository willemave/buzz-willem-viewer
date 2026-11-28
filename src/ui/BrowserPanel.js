import { isBrowsableWebUrl, stripUrlCredentials } from "../targets.js";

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
  const { CommentStrip } = deps;

  return function BrowserPanel({ parsed, context, channelContext, activeScope }) {
    const { ctx, composerBridge, BrowserView } = deps;
    const initialUrl = parsed.url || "";
    const [activeUrl, setActiveUrl] = React.useState(initialUrl);
    const [urlInput, setUrlInput] = React.useState(initialUrl);

    React.useEffect(() => {
      if (parsed.url) {
        setActiveUrl(parsed.url);
        setUrlInput(parsed.url);
      }
    }, [parsed.url]);

    const browserAvailable = Boolean(ctx.browser?.available && BrowserView);
    const canBrowse = isBrowsableWebUrl(activeUrl);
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
      !canBrowse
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
                  placeholder: "Enter a website URL or localhost:3000",
                  value: urlInput,
                  onChange: (e) => setUrlInput(e.target.value),
                  autoFocus: true,
                }),
                h("button", { type: "submit", className: "bwv-btn bwv-btn-primary" }, "Go"),
              ),
            ),
          )
        : browserAvailable
          ? h(
              "div",
              { className: "bwv-browser-stage" },
              h(BrowserView, {
                url: activeUrl,
                label: activeUrl,
              }),
            )
          : h(
              "div",
              { className: "bwv-scroll" },
              h(
                "div",
                { className: "bwv-card" },
                h("div", { className: "bwv-title" }, "Native browser unavailable on this client"),
                h("div", { className: "bwv-muted", style: { wordBreak: "break-all" } }, activeUrl),
                h(
                  "a",
                  {
                    href: externalHref,
                    target: "_blank",
                    rel: "noopener noreferrer",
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
        scope: activeScope,
        channelId: context?.channelId || channelContext?.channelId,
        threadRootId: context?.rootId || channelContext?.threadId,
        composerBridge,
        host: ctx.host,
        extraActions: canBrowse
          ? h(
              "a",
              {
                href: externalHref,
                target: "_blank",
                rel: "noopener noreferrer",
                className: "bwv-btn",
                style: { textDecoration: "none" },
              },
              "Open externally",
            )
          : null,
      }),
    );
  };
}
