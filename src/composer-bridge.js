import { stripUrlCredentials } from "./targets.js";

/** Tracks mounted conversation composers strictly scoped by (scope, channelId, threadRootId). */
export function createComposerBridge() {
  const handles = new Map();
  // Remembers every thread key that has mounted so closing the only thread composer
  // never redirects its comments to the parent channel composer.
  const knownThreads = new Set();
  const listeners = new Set();

  const keyFor = (scope, channelId, threadRootId) =>
    `${scope || ""}::${channelId || ""}::${threadRootId || ""}`;
  const notify = () => {
    for (const listener of listeners) listener();
  };

  function register(scope, channelId, threadRootId, handle) {
    const key = keyFor(scope, channelId, threadRootId);
    handles.set(key, handle);
    if (scope && channelId && threadRootId) knownThreads.add(key);
    notify();
    return () => {
      if (handles.get(key) === handle) {
        handles.delete(key);
        notify();
      }
    };
  }

  /**
   * Resolves a mounted composer strictly within the verified session scope.
   * Never crosses session scopes, and never reroutes a closed thread to the channel composer.
   */
  function resolve(scope, channelId, threadRootId) {
    if (!scope || !channelId) return undefined;
    if (threadRootId) {
      const exactKey = keyFor(scope, channelId, threadRootId);
      const exact = handles.get(exactKey);
      if (exact && !exact.disabled) return { handle: exact, destination: "thread" };
      // If this thread was ever mounted as a real thread, never fall back to the channel composer.
      if (knownThreads.has(exactKey)) return undefined;
      // Top-level links in continuous personal chats carry rootId = row.id without a thread composer.
      const prefix = `${scope}::${channelId}::`;
      for (const [key, candidate] of handles.entries()) {
        if (!candidate.disabled && key.startsWith(prefix) && key !== prefix) {
          return undefined;
        }
      }
      const channelTop = handles.get(prefix);
      if (channelTop && !channelTop.disabled) return { handle: channelTop, destination: "channel" };
      return undefined;
    }
    const channelTop = handles.get(keyFor(scope, channelId, ""));
    if (channelTop && !channelTop.disabled) return { handle: channelTop, destination: "channel" };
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

/** Local persistent opaque repo ID registry so chat links never expose machine paths. */
export function createRepoRegistry(storage = typeof localStorage !== "undefined" ? localStorage : undefined) {
  const STORAGE_KEY = "buzz-willem-viewer.repo-refs.v1";
  const map = new Map();

  if (storage) {
    try {
      const raw = storage.getItem(STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          for (const [k, v] of Object.entries(parsed)) {
            if (typeof k === "string" && typeof v === "string") map.set(k, v);
          }
        }
      }
    } catch {
      // Ignore corrupt registry entries.
    }
  }

  const persist = () => {
    if (!storage) return;
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(map.entries())));
    } catch {
      // Ignore storage quota errors.
    }
  };

  return {
    remember(id, canonicalDir) {
      if (!id || !canonicalDir) return;
      if (map.get(id) !== canonicalDir) {
        map.set(id, canonicalDir);
        while (map.size > 100) {
          const oldest = map.keys().next().value;
          if (oldest !== undefined) map.delete(oldest);
          else break;
        }
        persist();
      }
    },
    lookup(id) {
      return id ? map.get(id) : undefined;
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
