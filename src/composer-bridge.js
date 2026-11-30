import { assertRegularFile } from "./safe-fs.js";
import { baseName, dirName, normalizePosixPath, opaqueRepoId, stripLineAnchor, stripUrlCredentials } from "./targets.js";

const BLOCKED_SYSTEM_OPEN_EXT_RE =
  /\.(?:command|tool|pkg|mpkg|dmg|app|webloc|inetloc|fileloc|scpt|scptd|applescript|workflow|terminal|action|jar|jnlp|prefpane|qlgenerator|saver|service|xpc|kext|dylib|so|bundle|framework|exe|bat|cmd|msi|vbs)$/i;
const SYSTEM_OPEN_TIMEOUT_MS = 10_000;

/**
 * Opens a verified, non-executable, non-symlink canonical local path in macOS's default app.
 * Re-verifies regular-file status right before spawning to prevent symlink/executable TOCTOU.
 */
export async function openInSystemApp(host, canonicalPath, { git } = {}) {
  if (!host?.spawn) {
    return { ok: false, error: "Opening in system app requires Buzz desktop." };
  }
  if (typeof canonicalPath !== "string" || !canonicalPath.startsWith("/") || canonicalPath.includes("\0")) {
    return { ok: false, error: "Invalid file path." };
  }
  if (BLOCKED_SYSTEM_OPEN_EXT_RE.test(baseName(canonicalPath))) {
    return {
      ok: false,
      error: `Blocked launching ${baseName(canonicalPath)} directly for safety.`,
    };
  }
  try {
    await assertRegularFile(git, canonicalPath, { rejectExecutable: true });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }

  let stderr = "";
  let timer = null;
  let timedOut = false;
  try {
    const proc = await host.spawn("open", {
      args: [canonicalPath],
      cwd: dirName(canonicalPath) || "/",
      onStderr: (chunk) => {
        if (stderr.length < 1024) stderr += chunk;
      },
    });
    await proc.end?.().catch(() => {});
    const code = await new Promise((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        void proc.kill?.().catch(() => {});
        resolve(null);
      }, SYSTEM_OPEN_TIMEOUT_MS);
      proc.exited.then(
        (exitCode) => resolve(exitCode),
        () => resolve(null),
      );
    });
    if (timer) clearTimeout(timer);
    if (timedOut) {
      return { ok: false, error: "Timed out opening file in system app." };
    }
    if (code !== 0) {
      return { ok: false, error: stderr.trim() || `open exited with code ${code}` };
    }
    return { ok: true };
  } catch (err) {
    if (timer) clearTimeout(timer);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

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

/**
 * Tracks mounted conversation composers scoped by (scope, channelId, threadRootId).
 * Keeps closed thread composers isolated from the channel draft while allowing links
 * opened from top-level channel/Solo messages (whose `context.rootId` is the message's own ID)
 * to deliver straight into the mounted channel/Solo composer.
 */
export function createComposerBridge() {
  const handles = new Map();
  const seenThreads = new Set();
  const listeners = new Set();
  const MAX_SEEN_THREADS = 2000;

  const keyFor = (scope, channelId, threadRootId) =>
    `${scope || ""}::${channelId || ""}::${threadRootId || ""}`;
  const notify = () => {
    for (const listener of listeners) listener();
  };

  function register(scope, channelId, threadRootId, handle) {
    const key = keyFor(scope, channelId, threadRootId);
    handles.set(key, handle);
    if (threadRootId) {
      seenThreads.delete(key);
      seenThreads.add(key);
      while (seenThreads.size > MAX_SEEN_THREADS) {
        const oldest = seenThreads.values().next().value;
        if (oldest !== undefined) seenThreads.delete(oldest);
        else break;
      }
    }
    notify();
    return () => {
      if (handles.get(key) === handle) {
        handles.delete(key);
        notify();
      }
    };
  }

  /**
   * Resolves a mounted composer within the exact (scope, channelId).
   * - If an exact thread composer is mounted, delivers there.
   * - If `threadRootId` was a mounted thread that has since closed (`seenThreads`), refuses
   *   to fall back to the channel composer so closed thread comments never leak.
   * - If `threadRootId` never had a thread composer (top-level channel/Solo message `row.id`),
   *   delivers into the mounted channel/Solo composer.
   */
  function resolve(scope, channelId, threadRootId) {
    if (!scope || !channelId) return undefined;
    const exactKey = keyFor(scope, channelId, threadRootId || "");
    const exact = handles.get(exactKey);
    if (exact && !exact.disabled) {
      return { handle: exact, destination: threadRootId ? "thread" : "channel" };
    }
    if (threadRootId && !seenThreads.has(exactKey)) {
      const channel = handles.get(keyFor(scope, channelId, ""));
      if (channel && !channel.disabled) {
        return { handle: channel, destination: "channel" };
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
    /** Every repository folder the viewer has opened, newest first. */
    dirs() {
      return [...new Set(map.values())].reverse();
    },
  };
}

const LOCAL_PATH_MENTION_RE =
  /(?:^|[\s(`"'[<{,])((?:\/(?:Users|home|tmp|var|opt|etc|Volumes|private)\/|~\/)[^\s`"'<>()[\]{},;]+)/g;

/** Extracts deduplicated absolute local paths mentioned in a chat message. */
export function extractLocalPathsFromText(text, maxPaths = 16) {
  if (typeof text !== "string" || (!text.includes("/") && !text.includes("~/"))) return [];
  const out = [];
  const seen = new Set();
  LOCAL_PATH_MENTION_RE.lastIndex = 0;
  let match;
  while ((match = LOCAL_PATH_MENTION_RE.exec(text)) !== null) {
    let raw = match[1].replace(/[.,;:!?)'"`>\]}]+$/, "");
    if (!raw || raw.includes("\0") || /(?:^|\/)\.\.(?:\/|$)/.test(raw)) continue;
    raw = stripLineAnchor(raw).path.replace(/\/+$/, "");
    if (!raw || raw === "/" || raw === "~") continue;
    const norm = normalizePosixPath(raw);
    if (!norm || norm === "/" || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
    if (out.length >= maxPaths) break;
  }
  return out;
}

/**
 * Tracks absolute local paths observed in each channel's messages (and explicitly
 * opened/selected checkouts), ordered newest-first, so chats without a workspace
 * Canvas still resolve relative links and worktree diffs.
 */
export function createChannelFolderTracker() {
  const MAX_CHANNELS = 40;
  const MAX_ENTRIES = 32;
  const MAX_SEEN = 500;
  const byChannel = new Map(); // channelId -> { map: Map<path, entry>, version: number }
  const seenMessages = new Map(); // `${channelId}:${msgId}` -> content.length
  const listeners = new Set();
  let seq = 0;

  const notify = () => {
    for (const fn of listeners) fn();
  };

  function getChannel(channelId) {
    let state = byChannel.get(channelId);
    if (!state) {
      state = { map: new Map(), version: 0 };
      byChannel.set(channelId, state);
      if (byChannel.size > MAX_CHANNELS) {
        const oldest = byChannel.keys().next().value;
        if (oldest !== undefined) byChannel.delete(oldest);
      }
    }
    return state;
  }

  function trimChannel(state) {
    if (state.map.size <= MAX_ENTRIES) return;
    const sorted = [...state.map.values()].sort((a, b) => b.at - a.at || b.seq - a.seq);
    state.map.clear();
    for (const entry of sorted.slice(0, MAX_ENTRIES)) state.map.set(entry.path, entry);
  }

  function upsert(channelId, rawPath, { pubkey = "", trusted = false, at = 0 } = {}) {
    if (!channelId || !rawPath) return false;
    const norm = normalizePosixPath(String(rawPath).trim().replace(/\/+$/, ""));
    if (!norm || norm === "/" || norm.includes("\0")) return false;
    const state = getChannel(channelId);
    const prev = state.map.get(norm);
    const nextSeq = ++seq;
    if (prev) {
      const nextTrusted = prev.trusted || trusted;
      const nextAt = Math.max(prev.at, at);
      const nextPubkey = prev.pubkey || pubkey;
      const changed = nextTrusted !== prev.trusted || nextAt !== prev.at || nextPubkey !== prev.pubkey;
      if (!changed) return false;
      state.map.set(norm, { path: norm, pubkey: nextPubkey, trusted: nextTrusted, at: nextAt, seq: nextSeq });
      state.version++;
      return true;
    }
    state.map.set(norm, { path: norm, pubkey, trusted, at, seq: nextSeq });
    trimChannel(state);
    state.version++;
    return true;
  }

  return {
    workspaceChanged(channelId) {
      getChannel(channelId).version++;
      notify();
    },
    observeMessage(message) {
      const channelId = message?.channelId;
      const content = typeof message?.content === "string" ? message.content : "";
      if (!channelId || !content) return false;
      const msgKey = message?.id ? `${channelId}:${message.id}` : "";
      if (msgKey) {
        if (seenMessages.get(msgKey) === content.length) return false;
        seenMessages.set(msgKey, content.length);
        if (seenMessages.size > MAX_SEEN) {
          const oldest = seenMessages.keys().next().value;
          if (oldest !== undefined) seenMessages.delete(oldest);
        }
      }
      const paths = extractLocalPathsFromText(content);
      if (paths.length === 0) return false;
      const rawTs = Number(message?.createdAt ?? message?.created_at ?? 0) || 0;
      const at = rawTs > 1e12 ? rawTs / 1000 : rawTs;
      const pubkey = typeof message?.pubkey === "string" ? message.pubkey : "";
      let changed = false;
      for (let i = paths.length - 1; i >= 0; i--) {
        if (upsert(channelId, paths[i], { pubkey, at })) changed = true;
      }
      if (changed) notify();
      return changed;
    },
    remember(channelId, dir, { pubkey = "", trusted = true } = {}) {
      if (!channelId || !dir) return false;
      const state = byChannel.get(channelId);
      let maxAt = Date.now() / 1000;
      if (state) {
        for (const entry of state.map.values()) {
          if (entry.at >= maxAt) maxAt = entry.at + 1;
        }
      }
      const changed = upsert(channelId, dir, { pubkey, trusted, at: maxAt });
      if (changed) notify();
      return changed;
    },
    entries(channelId) {
      const state = channelId ? byChannel.get(channelId) : null;
      if (!state || state.map.size === 0) return [];
      return [...state.map.values()].sort((a, b) => b.at - a.at || b.seq - a.seq);
    },
    versionFor(channelId) {
      return (channelId && byChannel.get(channelId)?.version) || 0;
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    clear() {
      byChannel.clear();
      seenMessages.clear();
      notify();
    },
  };
}

/** In-memory byte-bounded LRU store for chat-embedded diff sets opened from message accessories. */
export function createChatDiffStore(maxEntries = 50, maxTotalBytes = 10 * 1024 * 1024) {
  return createByteLruCache({ maxEntries, maxTotalBytes });
}

/** In-memory bounded LRU store for attached JSON files opened via registerAttachment. */
export function createAttachmentStore(maxEntries = 40) {
  return createByteLruCache({
    maxEntries,
    maxTotalBytes: 256 * 1024,
    sizeOf: (entry) => (entry?.source?.length || 0) * 2 + (entry?.name?.length || 0) * 2 + 128,
  });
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
      const link = cleanUrl ? `[${loc}](${cleanUrl})` : `\`${loc}\``;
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
