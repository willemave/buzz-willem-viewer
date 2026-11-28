import { isBrowsableWebUrl, stripUrlCredentials } from "../targets.js";
import { createCommentStrip } from "./CommentStrip.js";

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
  const CommentStrip = createCommentStrip(React);

  return function BrowserPanel({ parsed, context, channelContext }) {
    const { ctx, composerBridge, BrowserView } = deps;
    const initialUrl = parsed.url || "";
    const [activeUrl, setActiveUrl] = React.useState(initialUrl);
    const [urlInput, setUrlInput] = React.useState(initialUrl);
    const [liveUrl, setLiveUrl] = React.useState(initialUrl);
    const [liveTitle, setLiveTitle] = React.useState("");

    React.useEffect(() => {
      if (parsed.url) {
        setActiveUrl(parsed.url);
        setUrlInput(parsed.url);
        setLiveUrl(parsed.url);
      }
    }, [parsed.url]);

    const browserAvailable = Boolean(ctx.browser?.available && BrowserView);
    const canBrowse = isBrowsableWebUrl(activeUrl);

    const externalHref = stripUrlCredentials(liveUrl || activeUrl);

    const submitUrl = (e) => {
      e.preventDefault();
      const next = normalizeAddressInput(urlInput);
      if (isBrowsableWebUrl(next)) {
        setActiveUrl(next);
        setLiveUrl(next);
      }
    };

    // Feature-detect future host captureSelection hook if Buzz exposes it on ctx.browser.
    const captureSelection =
      typeof ctx.browser?.captureSelection === "function"
        ? () => ctx.browser.captureSelection()
        : null;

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
                label: liveTitle || activeUrl,
                // Forward-compatible callback if host adds live status reporting.
                onStatusChange: (status) => {
                  if (status?.url) setLiveUrl(status.url);
                  if (status?.title) setLiveTitle(status.title);
                },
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
        title: liveTitle,
        url: stripUrlCredentials(liveUrl || activeUrl),
        scope: channelContext?.scope,
        channelId: context?.channelId || channelContext?.channelId,
        threadRootId: context?.rootId || channelContext?.threadId,
        composerBridge,
        host: ctx.host,
        onCaptureSelection: captureSelection,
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
