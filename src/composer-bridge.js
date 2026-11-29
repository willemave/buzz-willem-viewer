import { opaqueRepoId, stripUrlCredentials } from "./targets.js";

/** Writes text to clipboard via Buzz host bridge with browser clipboard fallback. */
export async function writeClipboard(host, text) {
  if (!text) return false;
  try {
    if (host?.writeClipboardText) {
      await host.writeClipboardText(text);
      return true;
    }
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Clipboard unavailable or denied.
  }
  return false;
}

/** Shared entry-count and byte-budget LRU Map used by chat diffs and immutable patch caches. */
export function createByteLruCache({ maxEntries = 50, maxTotalBytes = 10 * 1024 * 1024, sizeOf }) {
  const entries = new Map();
  let totalBytes = 0;

  const measure = sizeOf || ((entry) => (typeof entry?.patch === "string" ? entry.patch.length * 2 : 0));

  function evictOldest() {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) return false;
    totalBytes -= measure(entries.get(oldest));
    entries.delete(oldest);
    return true;
  }

  return {
    get(id) {
      if (!entries.has(id)) return undefined;
      const entry = entries.get(id);
      entries.delete(id);
      entries.set(id, entry);
      return entry;
    },
    put(id, entry) {
      if (entries.has(id)) {
        totalBytes -= measure(entries.get(id));
        entries.delete(id);
      }
      entries.set(id, entry);
      totalBytes += measure(entry);
      while (entries.size > maxEntries || (entries.size > 1 && totalBytes > maxTotalBytes)) {
        if (!evictOldest()) break;
      }
    },
    clear() {
      entries.clear();
      totalBytes = 0;
    },
  };
}

/** Tracks mounted conversation composers strictly scoped by exact (scope, channelId, threadRootId). */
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

  /**
   * Resolves a mounted composer strictly by exact (scope, channelId, threadRootId).
   * Never crosses scopes and never falls back from a thread/message rootId to the channel draft;
   * ambiguous or closed destinations stay in the viewer with Copy.
   */
  function resolve(scope, channelId, threadRootId) {
    if (!scope || !channelId) return undefined;
    const exact = handles.get(keyFor(scope, channelId, threadRootId || ""));
    if (!exact || exact.disabled) return undefined;
    return { handle: exact, destination: threadRootId ? "thread" : "channel" };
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
    if (await writeClipboard(host, text)) {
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

  function remember(id, canonicalDir) {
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
  }

  function rememberMany(dirs) {
    let changed = false;
    for (const canonicalDir of dirs || []) {
      if (!canonicalDir) continue;
      const id = opaqueRepoId(canonicalDir);
      if (map.get(id) !== canonicalDir) {
        map.set(id, canonicalDir);
        changed = true;
      }
    }
    if (changed) {
      while (map.size > 100) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
        else break;
      }
      persist();
    }
  }

  return {
    remember,
    rememberMany,
    refFor(canonicalDir) {
      if (!canonicalDir) return "";
      const ref = opaqueRepoId(canonicalDir);
      remember(ref, canonicalDir);
      return ref;
    },
    lookup(id) {
      return id ? map.get(id) : undefined;
    },
  };
}

/** In-memory byte-bounded LRU store for chat-embedded diff sets opened from message accessories. */
export function createChatDiffStore(maxEntries = 50, maxTotalBytes = 10 * 1024 * 1024) {
  return createByteLruCache({ maxEntries, maxTotalBytes });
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
