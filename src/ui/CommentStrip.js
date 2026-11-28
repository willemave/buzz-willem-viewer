import { formatCommentBlock } from "../composer-bridge.js";

/** Docked bottom comment strip — normal flex sibling below Wry, Diff, or File views. */
export function createCommentStrip(React) {
  const h = React.createElement;

  return function CommentStrip({
    kind = "browser",
    title = "",
    url = "",
    filePath = "",
    lineRange = "",
    initialQuote = "",
    openSignal = 0,
    scope,
    channelId,
    threadRootId,
    composerBridge,
    host,
    extraActions = null,
    onCaptureSelection = null,
  }) {
    const [expanded, setExpanded] = React.useState(false);
    const [urlDraft, setUrlDraft] = React.useState(url);
    const [quoteDraft, setQuoteDraft] = React.useState(initialQuote);
    const [noteDraft, setNoteDraft] = React.useState("");
    const [feedback, setFeedback] = React.useState("");
    const noteRef = React.useRef(null);
    const timerRef = React.useRef(null);

    const flashFeedback = React.useCallback((msg, ms = 3000) => {
      if (timerRef.current) clearTimeout(timerRef.current);
      setFeedback(msg);
      if (ms > 0) {
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          setFeedback("");
        }, ms);
      }
    }, []);

    React.useEffect(() => () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    }, []);

    React.useEffect(() => {
      setUrlDraft(url);
    }, [url]);

    React.useEffect(() => {
      if (openSignal > 0) {
        setQuoteDraft(initialQuote || "");
        setExpanded(true);
        setFeedback("");
        setTimeout(() => noteRef.current?.focus(), 20);
      }
    }, [openSignal, initialQuote]);

    const destKind = React.useSyncExternalStore(
      composerBridge.subscribe,
      () => composerBridge.destinationKind(scope, channelId, threadRootId),
      () => "clipboard",
    );
    const hasLiveComposer = destKind === "thread" || destKind === "channel";

    const submit = async () => {
      const text = formatCommentBlock({
        kind,
        title,
        url: urlDraft,
        filePath,
        lineRange,
        quote: quoteDraft,
        note: noteDraft,
      });
      if (!text.trim()) return;
      const result = await composerBridge.deliver({
        scope,
        channelId,
        threadRootId,
        text,
        host,
      });
      if (result.ok) {
        if (result.mode === "composer") {
          flashFeedback(
            result.destination === "thread" ? "Added to thread draft." : "Added to channel draft.",
            3200,
          );
          setNoteDraft("");
          setQuoteDraft("");
        } else {
          // Keep draft intact in the viewer when source composer is closed.
          flashFeedback("Source chat closed — copied comment to clipboard (draft kept).", 3500);
        }
      } else {
        flashFeedback("Could not reach chat composer or clipboard.", 3200);
      }
    };

    const copyOnly = async () => {
      const text = formatCommentBlock({
        kind,
        title,
        url: urlDraft,
        filePath,
        lineRange,
        quote: quoteDraft,
        note: noteDraft,
      });
      if (!text.trim()) return;
      if (host?.writeClipboardText) {
        await host.writeClipboardText(text);
        flashFeedback("Copied comment block.", 2400);
      }
    };

    const handleCapture = async () => {
      if (!onCaptureSelection) return;
      try {
        const captured = await onCaptureSelection();
        if (captured?.url) setUrlDraft(captured.url);
        if (captured?.quote) setQuoteDraft(captured.quote);
        setExpanded(true);
      } catch (err) {
        setFeedback(err instanceof Error ? err.message : "Could not capture selection.");
      }
    };

    if (!expanded) {
      return h(
        "div",
        { className: "bwv-comment-dock" },
        h(
          "div",
          { className: "bwv-comment-collapsed" },
          h(
            "div",
            { className: "bwv-row" },
            h(
              "button",
              {
                type: "button",
                className: "bwv-btn",
                onClick: () => {
                  setExpanded(true);
                  setTimeout(() => noteRef.current?.focus(), 20);
                },
              },
              kind === "browser" ? "Comment on page" : "Comment into chat",
            ),
            onCaptureSelection
              ? h(
                  "button",
                  { type: "button", className: "bwv-btn", onClick: handleCapture },
                  "Capture selection",
                )
              : null,
            feedback ? h("span", { className: "bwv-muted" }, feedback) : null,
          ),
          extraActions ? h("div", { className: "bwv-row" }, extraActions) : null,
        ),
      );
    }

    const contextLabel =
      kind === "browser"
        ? title || urlDraft || "Current page"
        : lineRange
          ? `${filePath}:${lineRange}`
          : filePath || title;

    return h(
      "div",
      { className: "bwv-comment-dock" },
      h(
        "div",
        { className: "bwv-comment-form" },
        h(
          "div",
          { className: "bwv-comment-meta" },
          h("span", { className: "bwv-chip", title: contextLabel }, contextLabel),
          h(
            "span",
            { className: "bwv-muted" },
            destKind === "thread"
              ? "→ thread draft"
              : destKind === "channel"
                ? "→ channel draft"
                : "→ clipboard fallback",
          ),
          h("span", { className: "bwv-grow" }),
          onCaptureSelection
            ? h(
                "button",
                { type: "button", className: "bwv-btn", onClick: handleCapture },
                "Capture selection",
              )
            : null,
          h(
            "button",
            {
              type: "button",
              className: "bwv-btn",
              onClick: () => setExpanded(false),
            },
            "Close",
          ),
        ),
        kind === "browser"
          ? h("input", {
              type: "url",
              className: "bwv-input",
              value: urlDraft,
              onChange: (e) => setUrlDraft(e.target.value),
              placeholder: "Page URL (edit to strip tokens or query params)",
              "aria-label": "Comment page URL",
            })
          : null,
        h("textarea", {
          className: "bwv-textarea",
          rows: 2,
          value: quoteDraft,
          onChange: (e) => setQuoteDraft(e.target.value),
          placeholder:
            kind === "browser"
              ? "Optional quote or selected text from page (paste here)"
              : "Optional quoted lines",
          "aria-label": "Quoted context",
        }),
        h("textarea", {
          ref: noteRef,
          className: "bwv-textarea",
          rows: 2,
          value: noteDraft,
          onChange: (e) => setNoteDraft(e.target.value),
          onKeyDown: (e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              void submit();
            }
          },
          placeholder: "Add your comment for chat… (⌘+Enter to insert)",
          "aria-label": "Comment text",
        }),
        h(
          "div",
          { className: "bwv-row" },
          h(
            "button",
            {
              type: "button",
              className: "bwv-btn bwv-btn-primary",
              disabled: !noteDraft.trim() && !quoteDraft.trim(),
              onClick: () => void submit(),
            },
            hasLiveComposer ? "Add to chat" : "Copy comment",
          ),
          h(
            "button",
            {
              type: "button",
              className: "bwv-btn",
              disabled: !noteDraft.trim() && !quoteDraft.trim(),
              onClick: () => void copyOnly(),
            },
            "Copy",
          ),
          feedback ? h("span", { className: "bwv-muted" }, feedback) : null,
          h("span", { className: "bwv-grow" }),
          extraActions,
        ),
      ),
    );
  };
}
