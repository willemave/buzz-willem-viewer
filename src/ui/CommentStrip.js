import { formatCommentBlock } from "../composer-bridge.js";

/** Compact bottom comment bar used by BrowserPanel (native browser view cannot expose DOM selection). */
export function createCommentStrip(React) {
  const h = React.createElement;

  return function CommentStrip({
    url,
    scope,
    channelId,
    threadRootId,
    explicitThread = false,
    composerBridge,
    host,
    actionLabel = "Comment on page",
    actionTitle,
    extraActions,
  }) {
    const [open, setOpen] = React.useState(false);
    const [quote, setQuote] = React.useState("");
    const [note, setNote] = React.useState("");
    const [status, setStatus] = React.useState("");
    const [sending, setSending] = React.useState(false);
    const timerRef = React.useRef(null);
    const mountedRef = React.useRef(true);

    React.useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        if (timerRef.current) clearTimeout(timerRef.current);
      };
    }, []);

    const destinationKind = React.useSyncExternalStore(
      composerBridge.subscribe,
      () => composerBridge.destinationKind(scope, channelId, threadRootId, { explicitThread }),
      () => "clipboard",
    );
    const deliveryLabel =
      destinationKind === "thread"
        ? "thread draft"
        : destinationKind === "channel"
          ? "channel draft"
          : "clipboard fallback";

    const flashStatus = (msg) => {
      setStatus(msg);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (mountedRef.current) setStatus("");
      }, 3000);
    };

    const handleSend = async () => {
      if (!note.trim() && !quote.trim()) return;
      setSending(true);
      try {
        const text = formatCommentBlock({ kind: "browser", url, quote, note });
        const result = await composerBridge.deliver({ scope, channelId, threadRootId, explicitThread, text, host });
        if (!mountedRef.current) return;
        if (result.ok && result.mode === "composer") {
          setNote("");
          setQuote("");
          setOpen(false);
          flashStatus(`Added to ${result.destination === "thread" ? "thread" : "channel"} draft.`);
        } else if (result.ok && result.mode === "clipboard") {
          flashStatus("Copied comment to clipboard — paste into chat.");
        } else {
          flashStatus("Could not deliver comment (no active composer or clipboard).");
        }
      } finally {
        if (mountedRef.current) setSending(false);
      }
    };

    return h(
      "div",
      { className: "bwv-comment-dock" },
      h(
        "div",
        { className: "bwv-row" },
        h(
          "button",
          {
            type: "button",
            className: `bwv-btn ${open ? "bwv-btn-active" : ""}`,
            title: actionTitle,
            onClick: () => setOpen((v) => !v),
          },
          open ? "Hide comment" : actionLabel,
        ),
        extraActions || null,
        status
          ? h("span", { className: "bwv-muted", style: { marginLeft: "auto" } }, status)
          : h("span", { className: "bwv-muted", style: { marginLeft: "auto" } }, `→ ${deliveryLabel}`),
      ),
      open
        ? h(
            "div",
            { style: { display: "flex", flexDirection: "column", gap: "6px" } },
            h("textarea", {
              className: "bwv-textarea",
              rows: 2,
              placeholder: "Optional excerpt / quote…",
              value: quote,
              onChange: (e) => setQuote(e.target.value),
            }),
            h("textarea", {
              className: "bwv-textarea",
              rows: 2,
              placeholder: "Write a comment to insert into the chat draft… (⌘Enter to add)",
              value: note,
              onChange: (e) => setNote(e.target.value),
              onKeyDown: (e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  void handleSend();
                }
              },
            }),
            h(
              "div",
              { className: "bwv-row", style: { justifyContent: "flex-end" } },
              h(
                "button",
                {
                  type: "button",
                  className: "bwv-btn",
                  onClick: () => setOpen(false),
                },
                "Cancel",
              ),
              h(
                "button",
                {
                  type: "button",
                  className: "bwv-btn bwv-btn-primary",
                  disabled: sending || (!note.trim() && !quote.trim()),
                  onClick: () => void handleSend(),
                },
                sending ? "Adding…" : "Add to chat draft",
              ),
            ),
          )
        : null,
    );
  };
}
