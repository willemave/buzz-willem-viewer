import { stripUrlCredentials } from "./targets.js";

/** Tracks mounted conversation composers keyed by (scope, channelId, threadRootId). */
export function createComposerBridge() {
  const handles = new Map();
  const listeners = new Set();

  const keyFor = (scope, channelId, threadRootId) =>
    `${scope || ""}::${channelId || ""}::${threadRootId || ""}`;
  const notify = () => {
    for (const listener of listeners) listener();
  };

  function register(scope, channelId, threadRootId, handle) {
    const key = keyFor(scope, channelId, threadRootId);
    handles.set(key, handle);
    notify();
    return () => {
      if (handles.get(key) === handle) {
        handles.delete(key);
        notify();
      }
    };
  }

  function resolve(scope, channelId, threadRootId) {
    if (!channelId) return undefined;
    if (threadRootId) {
      const exact = handles.get(keyFor(scope, channelId, threadRootId));
      if (exact && !exact.disabled) return { handle: exact, destination: "thread" };
    }
    const channelTop = handles.get(keyFor(scope, channelId, ""));
    if (channelTop && !channelTop.disabled) return { handle: channelTop, destination: "channel" };
    // Two-pass fallback when scope wasn't supplied by a link-opened panel:
    // always prefer an exact thread composer before falling back to the channel composer.
    if (!scope) {
      if (threadRootId) {
        for (const [key, candidate] of handles.entries()) {
          if (!candidate.disabled && key.endsWith(`::${channelId}::${threadRootId}`)) {
            return { handle: candidate, destination: "thread" };
          }
        }
      }
      for (const [key, candidate] of handles.entries()) {
        if (!candidate.disabled && key.endsWith(`::${channelId}::`)) {
          return { handle: candidate, destination: "channel" };
        }
      }
    }
    return undefined;
  }

  function destinationKind(scope, channelId, threadRootId) {
    return resolve(scope, channelId, threadRootId)?.destination || "clipboard";
  }

  async function deliver({ scope, channelId, threadRootId, text, host }) {
    const resolved = resolve(scope, channelId, threadRootId);
    if (resolved) {
      const inserted = resolved.handle.insertText(text);
      if (inserted) {
        resolved.handle.focus?.();
        return { ok: true, mode: "composer", destination: resolved.destination };
      }
    }
    if (host?.writeClipboardText) {
      await host.writeClipboardText(text);
      return { ok: true, mode: "clipboard", destination: "clipboard" };
    }
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return { ok: true, mode: "clipboard", destination: "clipboard" };
    }
    return { ok: false, mode: "none", destination: "none" };
  }

  return {
    register,
    resolve,
    destinationKind,
    deliver,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** In-memory LRU store for chat-embedded diff sets opened from message accessories. */
export function createChatDiffStore(maxEntries = 100) {
  const entries = new Map();

  function put(id, entry) {
    if (entries.has(id)) entries.delete(id);
    entries.set(id, entry);
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest !== undefined) entries.delete(oldest);
      else break;
    }
  }

  function get(id) {
    return entries.get(id);
  }

  return { put, get };
}

/** Formats a viewer comment (browser, diff line, or file excerpt) into a clean chat block. */
export function formatCommentBlock({
  kind = "browser",
  title,
  url,
  filePath,
  lineRange,
  quote,
  note,
}) {
  const lines = [];
  const cleanUrl = url ? stripUrlCredentials(url.trim()) : "";
  const cleanNote = String(note || "").trim();
  const cleanQuote = String(quote || "").trim();

  const safeLabel = (value) => String(value || "").trim().replace(/[[\]\r\n]/g, "");

  if (kind === "diff" || kind === "file") {
    const loc = safeLabel(lineRange ? `${filePath}:${lineRange}` : filePath);
    if (loc) {
      const link = url ? `[${loc}](${url})` : `\`${loc}\``;
      lines.push(`**Comment on ${link}**`);
    }
  } else if (cleanUrl) {
    const cleanTitle = safeLabel(title);
    const label = cleanTitle ? `[${cleanTitle}](${cleanUrl})` : cleanUrl;
    lines.push(`**Comment on ${label}**`);
  } else if (title) {
    lines.push(`**Comment on ${safeLabel(title)}**`);
  }

  if (cleanQuote) {
    const quoted = cleanQuote
      .split(/\r?\n/)
      .slice(0, 20)
      .map((line) => `> ${line}`)
      .join("\n");
    lines.push(quoted);
  }

  if (cleanNote) {
    lines.push(cleanNote);
  }

  return `${lines.join("\n\n")}\n`;
}
