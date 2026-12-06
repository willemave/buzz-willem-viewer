// Inline comments for the viewer: select text (or click a line number), write a
// note beside it, keep the passage highlighted, and mark it on a rail at the
// right edge. One store per file; text comments re-anchor by quote after each
// render, line comments by line number.

import { CODE_ROW_HEIGHT_PX } from "./CodeView.js";

const QUOTE_CONTEXT = 32;
const PILL_GAP_PX = 6;
const POPOVER_WIDTH_PX = 300;
const MAX_COMMENT_STORES = 60;

// ---------------------------------------------------------------- store

const stores = new Map();

function createStore(fileKey) {
  let state = { comments: [], activeId: null };
  const listeners = new Set();
  const set = (next) => {
    state = { ...state, ...next };
    for (const listener of listeners) listener();
  };
  let nextId = 1;
  const dropEmptyActive = (comments, activeId) => {
    const open = comments.find((c) => c.id === activeId);
    return open && !open.note.trim() ? comments.filter((c) => c.id !== open.id) : comments;
  };
  const store = {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && state.comments.length === 0 && stores.get(fileKey) === store) {
          stores.delete(fileKey);
        }
      };
    },
    hasListeners: () => listeners.size > 0,
    snapshot: () => state,
    /** Adds a comment and opens it for writing, pruning any previous empty draft. */
    add(anchor) {
      const id = `c${Date.now().toString(36)}${nextId++}`;
      const kept = dropEmptyActive(state.comments, state.activeId);
      set({ comments: [...kept, { id, note: "", status: "draft", ...anchor }], activeId: id });
      return id;
    },
    update(id, patch) {
      let changed = false;
      const nextComments = state.comments.map((c) => {
        if (c.id !== id) return c;
        const merged = { ...c, ...patch };
        if (merged.note !== c.note || merged.status !== c.status) changed = true;
        return merged;
      });
      if (changed) set({ comments: nextComments });
    },
    /** Atomically marks a batch of comments sent in one store notification. */
    markSent(ids) {
      const idSet = new Set(ids);
      if (idSet.size === 0) return;
      let changed = false;
      const nextComments = state.comments.map((c) => {
        if (!idSet.has(c.id) || c.status === "sent" || !c.note.trim()) return c;
        changed = true;
        return { ...c, status: "sent" };
      });
      if (changed) set({ comments: nextComments });
    },
    remove(id) {
      set({
        comments: state.comments.filter((c) => c.id !== id),
        activeId: state.activeId === id ? null : state.activeId,
      });
    },
    setActive(id) {
      if (state.activeId === id) return;
      const kept = dropEmptyActive(state.comments, state.activeId);
      set({ comments: kept, activeId: id });
    },
    /** Closes the open comment; one with no note is dropped. */
    close() {
      const kept = dropEmptyActive(state.comments, state.activeId);
      if (kept !== state.comments || state.activeId !== null) {
        set({ comments: kept, activeId: null });
      }
    },
  };
  return store;
}

/** The comment store for one file, kept bounded for the session. */
export function commentStore(fileKey) {
  let store = stores.get(fileKey);
  if (!store) {
    if (stores.size >= MAX_COMMENT_STORES) {
      for (const [key, candidate] of stores.entries()) {
        if (stores.size < MAX_COMMENT_STORES) break;
        if (candidate.hasListeners()) continue;
        const cs = candidate.snapshot().comments;
        if (cs.length === 0 || cs.every((c) => c.status === "sent")) {
          stores.delete(key);
        }
      }
    }
    store = createStore(fileKey);
    stores.set(fileKey, store);
  }
  return store;
}

/** Clears all session comment stores and CSS highlights on plugin unload. */
export function clearAllCommentStores() {
  stores.clear();
  const registry = globalThis.CSS?.highlights;
  if (registry) {
    for (const name of Object.values(HIGHLIGHT_NAMES)) {
      registry.get(name)?.clear?.();
    }
  }
}

/** Scopes a retained comment-store key to one conversation so unsent drafts never leak across chats or threads. */
export function conversationCommentKey(conversation, key) {
  const scope = conversation?.scope || "";
  const channelId = conversation?.channelId || "";
  const threadRootId = conversation?.threadRootId || "";
  return `${scope}::${channelId}::${threadRootId}::${key || ""}`;
}

export function useComments(React, fileKey) {
  const store = commentStore(fileKey);
  const state = React.useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  return { store, ...state };
}

/** Line numbers that carry a comment, mapped to whether that comment is open. */
export function commentedLines(comments, activeId) {
  const lines = new Map();
  for (const comment of comments) {
    if (comment.kind !== "lines") continue;
    for (let line = comment.lines[0]; line <= comment.lines[1]; line++) {
      lines.set(line, lines.get(line) || comment.id === activeId);
    }
  }
  return lines;
}

export function lineRangeLabel(lines) {
  return lines[1] > lines[0] ? `L${lines[0]}-L${lines[1]}` : `L${lines[0]}`;
}

// ---------------------------------------------------------------- text anchoring

/** Where `quote` sits in `text`: the occurrence whose surrounding text best
 * matches, nearest the remembered offset. */
export function locateQuote(text, quote) {
  if (!quote?.exact) return null;
  let best = null;
  for (let at = text.indexOf(quote.exact); at >= 0; at = text.indexOf(quote.exact, at + 1)) {
    const before = text.slice(Math.max(0, at - quote.prefix.length), at);
    const after = text.slice(at + quote.exact.length, at + quote.exact.length + quote.suffix.length);
    const score =
      (quote.prefix && before.endsWith(quote.prefix) ? 2 : 0) +
      (quote.suffix && after.startsWith(quote.suffix) ? 2 : 0) -
      Math.abs(at - (quote.start ?? at)) / Math.max(text.length, 1);
    if (!best || score > best.score) best = { start: at, end: at + quote.exact.length, score };
  }
  return best && { start: best.start, end: best.end };
}

export function quoteAt(text, start, end) {
  return {
    exact: text.slice(start, end),
    prefix: text.slice(Math.max(0, start - QUOTE_CONTEXT), start),
    suffix: text.slice(end, end + QUOTE_CONTEXT),
    start,
  };
}

function textNodes(root) {
  const walker = root.ownerDocument.createTreeWalker(root, 4 /* SHOW_TEXT */);
  const nodes = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node);
  return nodes;
}

function offsetWithin(root, container, offset) {
  const range = root.ownerDocument.createRange();
  range.setStart(root, 0);
  range.setEnd(container, offset);
  return range.toString().length;
}

function rangeFromOffsets(root, start, end, cachedNodes) {
  const range = root.ownerDocument.createRange();
  let seen = 0;
  let started = false;
  for (const node of cachedNodes || textNodes(root)) {
    const length = node.data.length;
    if (!started && start <= seen + length) {
      range.setStart(node, start - seen);
      started = true;
    }
    if (started && end <= seen + length) {
      range.setEnd(node, end - seen);
      return range;
    }
    seen += length;
  }
  return null;
}

function sameMarkers(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].id !== b[i].id || a[i].status !== b[i].status || Math.abs(a[i].ratio - b[i].ratio) > 0.001) {
      return false;
    }
  }
  return true;
}

function samePopover(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return Math.abs(a.top - b.top) < 0.5 && Math.abs(a.left - b.left) < 0.5;
}

// ---------------------------------------------------------------- highlights

const HIGHLIGHT_NAMES = { draft: "bwv-comment", active: "bwv-comment-active", sent: "bwv-comment-sent" };

/** Shared highlight sets; each surface adds and removes its own ranges. */
function highlightSets() {
  const registry = globalThis.CSS?.highlights;
  const Highlight = globalThis.Highlight;
  if (!registry || typeof Highlight !== "function") return null;
  const sets = {};
  for (const [state, name] of Object.entries(HIGHLIGHT_NAMES)) {
    let set = registry.get(name);
    if (!set) {
      set = new Highlight();
      registry.set(name, set);
    }
    sets[state] = set;
  }
  return sets;
}

// ---------------------------------------------------------------- components

export function createCommentKit(React) {
  const h = React.createElement;

  /**
   * Wraps one view's content. `mode` is "text" (DOM text: Markdown, JSON, CSV,
   * PDF text), "lines" (the code view, whose rows carry data-bwv-line) or
   * "diff" (Pierre, where each comment renders as a line annotation).
   * `send(comments)` posts comments to chat and resolves true when delivered.
   */
  function CommentSurface({ fileKey, mode, lineCount = 0, send, children }) {
    const { store, comments, activeId } = useComments(React, fileKey);
    const surfaceRef = React.useRef(null);
    const contentRef = React.useRef(null);
    const [pill, setPill] = React.useState(null);
    const [layout, setLayout] = React.useState({ markers: [], popover: null, version: 0 });
    const rangesRef = React.useRef(new Map());

    const scroller = () => contentRef.current?.querySelector(".bwv-scroll, .bwv-pdf-text") ?? contentRef.current;

    /** The viewport rect of a comment, or null when it doesn't belong to the active view mode. */
    const rectOf = React.useCallback(
      (comment) => {
        if (comment.kind !== mode) return null;
        if (comment.kind === "diff") {
          return contentRef.current?.querySelector(`[data-bwv-comment-id="${comment.id}"]`)?.getBoundingClientRect() ?? null;
        }
        if (comment.kind === "lines") {
          const el = scroller();
          if (!el) return null;
          const box = el.getBoundingClientRect();
          const top = box.top + (comment.lines[0] - 1) * CODE_ROW_HEIGHT_PX - el.scrollTop;
          const height = (comment.lines[1] - comment.lines[0] + 1) * CODE_ROW_HEIGHT_PX;
          return { top, bottom: top + height, left: box.left, right: box.right };
        }
        const range = rangesRef.current.get(comment.id);
        if (!range) return null;
        const rects = range.getClientRects();
        if (!rects.length) return null;
        const first = rects[0];
        const last = rects[rects.length - 1];
        return { top: first.top, bottom: last.bottom, left: first.left, right: last.right };
      },
      [mode],
    );

    // Re-anchor text comments and paint them after every render of the content.
    React.useEffect(() => {
      const root = contentRef.current;
      if (mode !== "text" || !root || !comments.some((c) => c.kind === "text")) {
        rangesRef.current = new Map();
        return undefined;
      }
      const sets = highlightSets();
      let frame = 0;
      const owned = new Set();
      const paint = () => {
        frame = 0;
        for (const range of owned) for (const set of Object.values(sets ?? {})) set.delete(range);
        owned.clear();
        rangesRef.current = new Map();
        const nodes = textNodes(root);
        const text = nodes.map((node) => node.data).join("");
        for (const comment of comments) {
          if (comment.kind !== "text") continue;
          const at = locateQuote(text, comment.quote);
          const range = at && rangeFromOffsets(root, at.start, at.end, nodes);
          if (!range) continue;
          rangesRef.current.set(comment.id, range);
          const state = comment.id === activeId ? "active" : comment.status === "sent" ? "sent" : "draft";
          sets?.[state].add(range);
          owned.add(range);
        }
        setLayout((prev) => ({ ...prev, version: prev.version + 1 }));
      };
      const schedule = () => {
        if (!frame) frame = requestAnimationFrame(paint);
      };
      paint();
      const observer = new MutationObserver(schedule);
      observer.observe(root, { subtree: true, childList: true, characterData: true });
      return () => {
        observer.disconnect();
        if (frame) cancelAnimationFrame(frame);
        for (const range of owned) for (const set of Object.values(sets ?? {})) set.delete(range);
      };
    }, [mode, comments, activeId]);

    // Rail markers and the open popover follow layout, scroll and size.
    React.useEffect(() => {
      const surface = surfaceRef.current;
      const el = scroller();
      if (!surface || !el) return undefined;
      if (!comments.length) {
        setLayout((prev) => (prev.markers.length || prev.popover ? { ...prev, markers: [], popover: null } : prev));
        return undefined;
      }
      let frame = 0;
      const measure = () => {
        frame = 0;
        const box = el.getBoundingClientRect();
        const height = Math.max(el.scrollHeight, 1);
        const markers = [];
        for (const comment of comments) {
          const rect = rectOf(comment);
          if (!rect) continue;
          const contentTop =
            comment.kind === "lines" ? (comment.lines[0] - 1) * CODE_ROW_HEIGHT_PX : rect.top - box.top + el.scrollTop;
          markers.push({ id: comment.id, status: comment.status, ratio: Math.min(1, Math.max(0, contentTop / height)) });
        }
        const active = comments.find((c) => c.id === activeId);
        const surfaceBox = surface.getBoundingClientRect();
        const rect = active && rectOf(active);
        const popover = rect
          ? {
              top: Math.max(8, Math.min(rect.bottom - surfaceBox.top + 8, Math.max(8, surfaceBox.height - 180))),
              left: Math.max(8, Math.min(rect.right - surfaceBox.left - POPOVER_WIDTH_PX, surfaceBox.width - POPOVER_WIDTH_PX - 22)),
            }
          : active
            ? { top: 12, left: Math.max(8, surfaceBox.width - POPOVER_WIDTH_PX - 22) }
            : null;
        setLayout((prev) =>
          sameMarkers(prev.markers, markers) && samePopover(prev.popover, popover)
            ? prev
            : { ...prev, markers, popover },
        );
      };
      const schedule = () => {
        if (!frame) frame = requestAnimationFrame(measure);
      };
      measure();
      const needsScrollTracking = Boolean(activeId);
      if (needsScrollTracking) {
        el.addEventListener("scroll", schedule, { passive: true });
      }
      const resize = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
      resize?.observe(el);
      // Pierre renders asynchronously; place annotations once they exist.
      const mutations = mode === "diff" ? new MutationObserver(schedule) : null;
      mutations?.observe(contentRef.current, { childList: true, subtree: true });
      return () => {
        if (needsScrollTracking) el.removeEventListener("scroll", schedule);
        resize?.disconnect();
        mutations?.disconnect();
        if (frame) cancelAnimationFrame(frame);
      };
    }, [comments, activeId, mode, layout.version, rectOf, lineCount]);

    // A finished selection inside the content offers the Comment pill.
    const readSelection = () => {
      const root = contentRef.current;
      const surface = surfaceRef.current;
      // Pierre's lines are in a shadow root; diffs take comments from the gutter.
      if (mode === "diff") return;
      const selection = root?.ownerDocument.getSelection?.();
      if (!root || !surface || !selection || selection.isCollapsed || !selection.rangeCount) {
        setPill(null);
        return;
      }
      const range = selection.getRangeAt(0);
      if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) {
        setPill(null);
        return;
      }
      const rects = range.getClientRects();
      const last = rects[rects.length - 1];
      if (!last) return;
      let anchor;
      if (mode === "lines") {
        const lineOf = (node) => Number((node.nodeType === 1 ? node : node.parentElement)?.closest?.("[data-bwv-line]")?.dataset.bwvLine);
        const a = lineOf(range.startContainer);
        const b = lineOf(range.endContainer);
        if (!a || !b) return;
        anchor = { kind: "lines", lines: [Math.min(a, b), Math.max(a, b)], quote: { exact: selection.toString() } };
      } else {
        const start = offsetWithin(root, range.startContainer, range.startOffset);
        const end = offsetWithin(root, range.endContainer, range.endOffset);
        const text = textNodes(root).map((node) => node.data).join("");
        if (end <= start || !text.slice(start, end).trim()) return;
        anchor = { kind: "text", quote: quoteAt(text, start, end) };
      }
      const box = surface.getBoundingClientRect();
      setPill({
        anchor,
        range: range.cloneRange(),
        top: Math.max(8, Math.min(last.top - box.top + last.height / 2 - 13, Math.max(8, box.height - 34))),
        left: Math.max(8, Math.min(last.right - box.left + PILL_GAP_PX, box.width - 120)),
      });
    };

    // Clear stale selection pill when switching files or toggling Preview/Source mode.
    React.useEffect(() => {
      setPill(null);
    }, [fileKey, mode]);

    const hasPill = Boolean(pill);
    const pillRangeRef = React.useRef(null);
    pillRangeRef.current = pill?.range || null;
    const hasPillRef = React.useRef(false);
    hasPillRef.current = hasPill;

    // The pill follows its selection while the content scrolls without re-subscribing per frame.
    React.useEffect(() => {
      const el = scroller();
      if (!el || !hasPill) return undefined;
      let frame = 0;
      const reposition = () => {
        frame = 0;
        const range = pillRangeRef.current;
        const rects = range?.getClientRects?.();
        const last = rects?.[rects.length - 1];
        const box = surfaceRef.current?.getBoundingClientRect();
        if (!last || !box || last.bottom < box.top || last.top > box.bottom) return setPill(null);
        const top = Math.max(8, Math.min(last.top - box.top + last.height / 2 - 13, Math.max(8, box.height - 34)));
        const left = Math.max(8, Math.min(last.right - box.left + PILL_GAP_PX, box.width - 120));
        setPill((current) => {
          if (!current || current.range !== range) return current;
          if (Math.abs(current.top - top) < 0.5 && Math.abs(current.left - left) < 0.5) return current;
          return { ...current, top, left };
        });
      };
      const follow = () => {
        if (!frame) frame = requestAnimationFrame(reposition);
      };
      el.addEventListener("scroll", follow, { passive: true });
      return () => {
        el.removeEventListener("scroll", follow);
        if (frame) cancelAnimationFrame(frame);
      };
    }, [hasPill, fileKey, mode]);

    // A drag selection often ends outside the content, so listen on the document.
    const readSelectionRef = React.useRef(readSelection);
    readSelectionRef.current = readSelection;
    React.useEffect(() => {
      const doc = contentRef.current?.ownerDocument;
      if (!doc || mode === "diff") return undefined;
      let timer = 0;
      const onUp = () => {
        const root = contentRef.current;
        const sel = doc.getSelection?.();
        const activeInRoot =
          Boolean(root && sel && !sel.isCollapsed && sel.rangeCount) &&
          root.contains(sel.getRangeAt(0).startContainer);
        if (!activeInRoot && !hasPillRef.current) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = 0;
          readSelectionRef.current();
        }, 0);
      };
      doc.addEventListener("pointerup", onUp);
      return () => {
        doc.removeEventListener("pointerup", onUp);
        if (timer) clearTimeout(timer);
      };
    }, [mode]);

    const startComment = () => {
      if (!pill) return;
      store.add(pill.anchor);
      setPill(null);
      contentRef.current?.ownerDocument.getSelection?.()?.removeAllRanges();
    };

    const jumpTo = (comment) => {
      if (!comment) return;
      const el = scroller();
      const rect = rectOf(comment);
      if (el && rect) {
        const box = el.getBoundingClientRect();
        el.scrollTop += rect.top - box.top - el.clientHeight / 2;
      }
      store.setActive(comment.id);
    };

    const active = comments.find((c) => c.id === activeId);

    return h(
      "div",
      { ref: surfaceRef, className: "bwv-comment-surface" },
      h(
        "div",
        {
          ref: contentRef,
          className: "bwv-comment-content",
          onKeyUp: (event) => {
            if (event.shiftKey) readSelection();
          },
        },
        children,
      ),
      h(
        "div",
        { className: "bwv-comment-rail", "aria-label": "Comments in this file" },
        layout.markers.map((marker) =>
          h("button", {
            key: marker.id,
            type: "button",
            className: "bwv-comment-marker",
            "data-status": marker.status,
            "data-active": marker.id === activeId ? "true" : undefined,
            style: { top: `calc(${(marker.ratio * 100).toFixed(2)}% - 4px)` },
            title: comments.find((c) => c.id === marker.id)?.note.split("\n")[0] || "Comment",
            "aria-label": "Open comment",
            onClick: () => jumpTo(comments.find((c) => c.id === marker.id)),
          }),
        ),
      ),
      pill &&
        h(
          "button",
          {
            type: "button",
            className: "bwv-comment-pill",
            style: { top: pill.top, left: pill.left },
            onPointerDown: (event) => event.preventDefault(),
            onClick: startComment,
          },
          "💬 ",
          pill.anchor.kind === "lines" ? `Comment ${lineRangeLabel(pill.anchor.lines)}` : "Comment",
        ),
      active && layout.popover && h(CommentPopover, { key: active.id, comment: active, store, send, position: layout.popover }),
    );
  }

  function CommentPopover({ comment, store, send, position }) {
    const [note, setNote] = React.useState(comment.note);
    const [sending, setSending] = React.useState(false);
    const ref = React.useRef(null);
    const noteRef = React.useRef(note);
    noteRef.current = note;
    const mountedRef = React.useRef(true);

    const deletedRef = React.useRef(false);

    React.useEffect(() => {
      mountedRef.current = true;
      deletedRef.current = false;
      const textarea = ref.current?.querySelector("textarea");
      if (textarea) {
        try {
          textarea.focus({ preventScroll: true });
        } catch {
          textarea.focus();
        }
      }
      return () => {
        mountedRef.current = false;
        // Flush any unsaved typing when switching active comment or unmounting.
        if (!deletedRef.current) {
          store.update(comment.id, { note: noteRef.current });
        }
      };
    }, [comment.id, store]);

    // Keep the note when focus or the pointer leaves; an empty note is dropped.
    React.useEffect(() => {
      const outside = (event) => {
        if (ref.current?.contains(event.target)) return;
        if (!deletedRef.current) store.update(comment.id, { note: noteRef.current });
        if (event.target.closest?.(".bwv-comment-marker, .bwv-comment-pill, .bwv-diff-annotation")) return;
        store.close();
      };
      document.addEventListener("pointerdown", outside, true);
      return () => document.removeEventListener("pointerdown", outside, true);
    }, [comment.id, store]);

    const submit = async () => {
      if (!note.trim() || sending) return;
      setSending(true);
      store.update(comment.id, { note });
      try {
        const ok = await send([{ ...comment, note }]);
        if (ok) {
          store.update(comment.id, { status: "sent" });
          if (store.snapshot().activeId === comment.id) store.setActive(null);
        }
      } catch {
        // Keep the note open for retry if delivery rejects.
      } finally {
        if (mountedRef.current) setSending(false);
      }
    };

    const quote =
      comment.kind === "text"
        ? comment.quote?.exact
        : [comment.filePath, lineRangeLabel(comment.lines)].filter(Boolean).join(":") + (comment.quote?.exact ? `\n${comment.quote.exact}` : "");
    return h(
      "div",
      {
        ref,
        className: "bwv-comment-popover",
        role: "dialog",
        "aria-label": "Comment",
        style: { top: position.top, left: position.left, width: POPOVER_WIDTH_PX },
        onKeyDown: (event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            store.update(comment.id, { note });
            store.close();
          }
        },
      },
      quote && h("div", { className: "bwv-comment-quote" }, quote),
      h("textarea", {
        className: "bwv-textarea",
        rows: 3,
        value: note,
        placeholder: "Add a comment…",
        "aria-label": "Comment text",
        onChange: (event) => setNote(event.target.value),
        onBlur: () => {
          if (!deletedRef.current) store.update(comment.id, { note: noteRef.current });
        },
        onKeyDown: (event) => {
          if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
            event.preventDefault();
            void submit();
          }
        },
      }),
      h(
        "div",
        { className: "bwv-row" },
        h("span", { className: "bwv-muted bwv-grow" }, comment.status === "sent" ? "Sent to chat" : "⌘↵ to add · Esc keeps it"),
        h(
          "button",
          {
            type: "button",
            className: "bwv-btn",
            onClick: () => {
              deletedRef.current = true;
              store.remove(comment.id);
            },
          },
          "Delete",
        ),
        h(
          "button",
          { type: "button", className: "bwv-btn bwv-btn-primary", disabled: !note.trim() || sending, onClick: () => void submit() },
          comment.status === "sent" ? "Send again" : "Add to chat",
        ),
      ),
    );
  }

  /** A bar under the view with "N comments · M unsent" and Send all, shown once there are comments. */
  function CommentSummary({ fileKey, send }) {
    const { store, comments } = useComments(React, fileKey);
    const [sending, setSending] = React.useState(false);
    const mountedRef = React.useRef(true);
    React.useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
      };
    }, []);
    const written = comments.filter((c) => c.note.trim());
    const unsent = written.filter((c) => c.status !== "sent");
    if (!written.length) return null;
    return h(
      "div",
      { className: "bwv-comment-dock" },
      h(
        "div",
        { className: "bwv-row" },
        h(
        "span",
        { className: "bwv-chip" },
        `${written.length} comment${written.length === 1 ? "" : "s"}${unsent.length ? ` · ${unsent.length} unsent` : ""}`,
      ),
      unsent.length > 0 &&
        h(
          "button",
          {
            type: "button",
            className: "bwv-btn",
            disabled: sending,
            onClick: async () => {
              if (sending) return;
              setSending(true);
              try {
                if (await send(unsent)) {
                  store.markSent(unsent.map((c) => c.id));
                }
              } catch {
                // Keep comments unsent if delivery rejects.
              } finally {
                if (mountedRef.current) setSending(false);
              }
            },
          },
          sending ? "Sending…" : "Send all to chat",
        ),
      ),
    );
  }

  return { CommentSurface, CommentSummary };
}

/** Pierre line annotations for a file's diff comments. */
export function diffAnnotations(comments, activeId) {
  return comments
    .filter((c) => c.kind === "diff")
    .map((c) => ({
      side: c.side,
      lineNumber: c.lines[1],
      metadata: {
        id: c.id,
        filePath: c.filePath || "",
        note: c.note,
        status: c.status,
        active: c.id === activeId,
      },
    }));
}

/** The element Pierre places under a commented diff line. */
export function renderDiffAnnotation(annotation, onOpen) {
  const { id, note, status, active } = annotation.metadata ?? {};
  const el = document.createElement("button");
  el.type = "button";
  el.className = "bwv-diff-annotation";
  el.dataset.bwvCommentId = id;
  el.dataset.status = status;
  if (active) el.dataset.active = "true";
  const text = document.createElement("span");
  text.className = "bwv-diff-annotation-text";
  text.textContent = `💬 ${note?.split("\n")[0] || "Writing a comment…"}`;
  el.appendChild(text);
  el.addEventListener("click", () => onOpen(id));
  return el;
}

export const COMMENT_CSS = `
.bwv-comment-surface { position: relative; display: flex; flex: 1 1 auto; min-width: 0; min-height: 0; }
.bwv-comment-content { display: flex; flex: 1 1 auto; min-width: 0; min-height: 0; }
.bwv-comment-rail {
  position: relative; flex: 0 0 14px; border-left: 1px solid var(--border-standard);
  background: var(--surface-inset);
}
.bwv-comment-marker {
  position: absolute; left: 2px; width: 9px; height: 9px; padding: 0; border: 0; border-radius: 3px; cursor: pointer;
  background: var(--icon-status-progress);
}
.bwv-comment-marker[data-status="sent"] { background: var(--icon-status-complete); }
.bwv-comment-marker[data-active="true"] { outline: 2px solid var(--border-focus); outline-offset: 1px; }
.bwv-comment-pill {
  position: absolute; z-index: 20; display: inline-flex; align-items: center; min-height: 1.625rem; padding: 0 10px 0 8px;
  border-radius: var(--radius-capsule); border: 1px solid var(--border-prominent);
  background: var(--surface-popover); color: var(--text-standard); box-shadow: var(--shadow-panel);
  font-family: inherit; font-size: var(--text-caption); line-height: var(--text-caption--line-height);
  font-weight: var(--font-weight-semibold); cursor: pointer; white-space: nowrap;
}
.bwv-comment-popover {
  position: absolute; z-index: 21; box-sizing: border-box; display: grid; gap: 8px; padding: 10px 12px;
  background: var(--surface-popover); border: 1px solid var(--border-standard);
  border-radius: var(--radius-container); box-shadow: var(--shadow-panel);
}
.bwv-comment-quote {
  font-size: var(--text-caption); line-height: var(--text-caption--line-height);
  color: var(--text-metadata); border-left: 2px solid var(--border-warning);
  padding-left: 8px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; white-space: pre-wrap;
}
::highlight(bwv-comment) {
  background-color: var(--affordance-warning);
  text-decoration: underline 2px var(--border-warning);
}
::highlight(bwv-comment-active) {
  background-color: var(--amber-5);
  text-decoration: underline 2px var(--border-warning);
}
::highlight(bwv-comment-sent) {
  background-color: var(--affordance-success);
}
.bwv-diff-annotation {
  display: block; box-sizing: border-box; width: calc(100% - 16px); max-width: calc(100% - 16px); min-width: 0;
  margin: 4px 8px; padding: 6px 10px; text-align: left; cursor: pointer;
  font-family: inherit; font-size: var(--text-caption); line-height: var(--text-caption--line-height);
  color: var(--text-warning); border-radius: var(--radius-chip);
  border: 1px solid var(--border-warning); background: var(--affordance-warning);
  white-space: normal; overflow-wrap: anywhere; overflow: hidden;
}
.bwv-diff-annotation-text {
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
}
.bwv-diff-annotation[data-active="true"] { box-shadow: 0 0 0 1px var(--border-warning); }
.bwv-diff-annotation[data-status="sent"] {
  border-color: var(--icon-status-complete); background: var(--affordance-success); color: var(--text-success);
}
.bwv-diff-annotation[data-status="sent"][data-active="true"] { box-shadow: 0 0 0 1px var(--icon-status-complete); }
.bwv-code-row[data-commented] {
  background: var(--affordance-warning); box-shadow: inset 3px 0 0 var(--icon-status-progress);
}
.bwv-code-row[data-commented="active"] { background: var(--amber-5); }

html[data-keyboard-navigation] *:is(.bwv-comment-marker, .bwv-comment-pill, .bwv-diff-annotation):focus-visible {
  outline: 2px solid var(--border-focus); outline-offset: 1px;
}
`;
