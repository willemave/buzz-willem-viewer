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
    const proc = await host.spawn("open-local", {
      args: ["file", canonicalPath],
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
 * Keeps thread composers isolated from the channel draft while allowing links opened
 * from positively observed top-level channel/Solo messages to deliver into the mounted
 * channel/Solo composer.
 */
export function createComposerBridge() {
  const handles = new Map();
  const seenThreads = new Set();
  const channelMessageOrigins = new Set();
  const listeners = new Set();
  const MAX_SEEN_THREADS = 2000;
  const MAX_CHANNEL_ORIGINS = 2000;

  const keyFor = (scope, channelId, threadRootId) =>
    `${scope || ""}::${channelId || ""}::${threadRootId || ""}`;
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const touchBounded = (set, key, limit) => {
    const had = set.has(key);
    set.delete(key);
    set.add(key);
    while (set.size > limit) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
      else break;
    }
    return !had;
  };

  function register(scope, channelId, threadRootId, handle) {
    const key = keyFor(scope, channelId, threadRootId);
    handles.set(key, handle);
    if (threadRootId) {
      channelMessageOrigins.delete(key);
      touchBounded(seenThreads, key, MAX_SEEN_THREADS);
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
   * Records whether a rendered message row is a confirmed top-level channel/Solo message
   * (never a thread reply or thread root with replies). Only positively confirmed origins
   * may route a non-empty `context.rootId` into the channel composer.
   */
  function observeMessage({ scope, channelId, threadRootId, messageLayout, message } = {}) {
    const messageId = typeof message?.id === "string" ? message.id : "";
    if (!scope || !channelId || !messageId) return;
    const key = keyFor(scope, channelId, messageId);
    const isThreadContext =
      Boolean(threadRootId) ||
      messageLayout === "thread" ||
      Boolean(message?.threadRootId) ||
      Number(message?.replyCount) > 0;
    if (isThreadContext) {
      if (channelMessageOrigins.delete(key)) notify();
      return;
    }
    if (seenThreads.has(key)) return;
    if (touchBounded(channelMessageOrigins, key, MAX_CHANNEL_ORIGINS)) notify();
  }

  /**
   * Resolves a mounted composer within the exact (scope, channelId).
   * - If an exact composer is mounted (thread composer, or channel composer when `threadRootId` is empty), delivers there.
   * - If `threadRootId` is non-empty, routes to the channel composer ONLY when `explicitThread` is false,
   *   `threadRootId` has never mounted a thread composer, and `observeMessage` positively confirmed it as a
   *   top-level channel/Solo message.
   * - Unresolved or never-mounted thread IDs fall back to clipboard instead of leaking into the channel draft.
   */
  function resolve(scope, channelId, threadRootId, { explicitThread = false } = {}) {
    if (!scope || !channelId) return undefined;
    const exactKey = keyFor(scope, channelId, threadRootId || "");
    const exact = handles.get(exactKey);
    if (exact && !exact.disabled) {
      return { handle: exact, destination: threadRootId ? "thread" : "channel" };
    }
    if (threadRootId && !explicitThread && !seenThreads.has(exactKey) && channelMessageOrigins.has(exactKey)) {
      const channel = handles.get(keyFor(scope, channelId, ""));
      if (channel && !channel.disabled) {
        return { handle: channel, destination: "channel" };
      }
    }
    return undefined;
  }

  function destinationKind(scope, channelId, threadRootId, options) {
    return resolve(scope, channelId, threadRootId, options)?.destination || "clipboard";
  }

  async function deliver({ scope, channelId, threadRootId, explicitThread = false, text, host }) {
    const resolved = resolve(scope, channelId, threadRootId, { explicitThread });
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
    observeMessage,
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
  const MAX_ENTRIES = 500;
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

  const evictOverflow = () => {
    while (map.size > MAX_ENTRIES) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
      else break;
    }
  };

  function remember(id, canonicalDir) {
    if (!id || !canonicalDir) return;
    const prev = map.get(id);
    if (prev !== undefined) map.delete(id);
    map.set(id, canonicalDir);
    if (prev !== canonicalDir) {
      evictOverflow();
      persist();
    }
  }

  function rememberMany(dirs) {
    let changed = false;
    for (const canonicalDir of dirs || []) {
      if (!canonicalDir) continue;
      const id = opaqueRepoId(canonicalDir);
      const prev = map.get(id);
      if (prev !== undefined) map.delete(id);
      map.set(id, canonicalDir);
      if (prev !== canonicalDir) changed = true;
    }
    if (changed) {
      evictOverflow();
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
      if (!id) return undefined;
      const dir = map.get(id);
      if (dir !== undefined) {
        // Refresh recency so actively opened refs are not evicted first.
        map.delete(id);
        map.set(id, dir);
      }
      return dir;
    },
    /** Every repository folder the viewer has opened, newest first. */
    dirs() {
      return [...new Set(map.values())].reverse();
    },
  };
}

const LOCAL_PATH_MENTION_RE =
  /(?:^|[\s(`"'[<{,])((?:\/(?:Users|home|tmp|var|opt|etc|Volumes|private)\/|~\/)[^\s`"'<>()[\]{},;]+)/g;
const VIEWER_REF_MENTION_RE =
  /viewer:\/\/(?:diff|file|commit)\?[^\s)"'`<>]*\bref=(wt_[0-9a-f]{12})(?=[&#\s)"'`<>]|$)/g;
const MESSAGE_REL_PATH_RE =
  /(?:^|[\s(`"'[<{,])((?:\.\/)?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._@+[\]()$-]+)+)/g;

/** Extracts deduplicated `wt_...` refs from `viewer://` links in a message. */
export function extractViewerRefsFromText(text, maxRefs = 8) {
  if (typeof text !== "string" || !text.includes("viewer://") || !text.includes("ref=wt_")) return [];
  const out = [];
  const seen = new Set();
  VIEWER_REF_MENTION_RE.lastIndex = 0;
  let match;
  while ((match = VIEWER_REF_MENTION_RE.exec(text)) !== null) {
    const ref = match[1];
    if (!ref || seen.has(ref)) continue;
    seen.add(ref);
    out.push(ref);
    if (out.length >= maxRefs) break;
  }
  return out;
}

/** Extracts message-local `wt_` refs and relative multi-segment file paths for link disambiguation. */
export function extractMessageFileHints(text, maxPaths = 32) {
  const refs = extractViewerRefsFromText(text);
  const paths = [];
  if (typeof text === "string" && text.includes("/")) {
    const seen = new Set();
    MESSAGE_REL_PATH_RE.lastIndex = 0;
    let match;
    while ((match = MESSAGE_REL_PATH_RE.exec(text)) !== null) {
      const start = match.index + match[0].length - match[1].length;
      const prefix = text.slice(Math.max(0, start - 8), start);
      if (/(?:https?:|buzz:|nostr:|mailto:|viewer:|file:|\/\/|\/|@)$/i.test(prefix)) continue;
      let raw = match[1].replace(/[.,;:!?)'"`>\]}]+$/, "");
      if (!raw || raw.includes("\0") || /(?:^|\/)\.\.(?:\/|$)/.test(raw)) continue;
      raw = stripLineAnchor(raw).path.replace(/^\.\//, "").replace(/\/+$/, "");
      if (!raw || !raw.includes("/")) continue;
      const firstSeg = raw.split("/")[0]?.toLowerCase() || "";
      if (firstSeg === "localhost" || /\.(?:com|org|net|io|dev|app|ai|xyz|local|co|gov|edu)$/.test(firstSeg)) {
        continue;
      }
      const norm = normalizePosixPath(raw);
      if (!norm || !norm.includes("/") || seen.has(norm)) continue;
      seen.add(norm);
      paths.push(norm);
      if (paths.length >= maxPaths) break;
    }
  }
  return { refs, paths };
}

/** Extracts deduplicated absolute local paths mentioned in a chat message. */
export function extractLocalPathsFromText(text, maxPaths = 16) {
  if (typeof text !== "string" || !text.includes("/")) return [];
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
  const byChannel = new Map();
  const listeners = new Set();

  const notify = () => {
    for (const fn of listeners) fn();
  };

  function getChannel(channelId) {
    let state = byChannel.get(channelId);
    if (!state) {
      state = { entries: [], version: 0, workspaceVersion: 0 };
      byChannel.set(channelId, state);
      if (byChannel.size > MAX_CHANNELS) {
        const oldest = byChannel.keys().next().value;
        if (oldest !== undefined) byChannel.delete(oldest);
      }
    }
    return state;
  }

  function upsert(channelId, path, { pubkey = "", trusted = false, at = 0, selected = false }) {
    if (!path || path === "." || path === "/" || path.includes("\0")) return false;
    const state = getChannel(channelId);
    const entries = state.entries;
    if (selected) at = Math.max(Date.now() / 1000, entries[0]?.at || 0);
    const from = entries.findIndex((entry) => entry.path === path);
    const previous = entries[from];
    const prevPubkeys = previous?.pubkeys || (previous?.pubkey ? [previous.pubkey] : []);
    const pubkeys =
      pubkey && !prevPubkeys.includes(pubkey)
        ? prevPubkeys.length < 16
          ? [...prevPubkeys, pubkey]
          : prevPubkeys
        : prevPubkeys;
    if (previous) {
      trusted ||= previous.trusted;
      pubkey = previous.pubkey || pubkey;
      at = Math.max(at, previous.at);
      const sameMetadata = trusted === previous.trusted && pubkeys.length === prevPubkeys.length;
      if (at === previous.at && sameMetadata && (!selected || from === 0)) return false;
      entries.splice(from, 1);
    }
    // Equal timestamps keep the most recently observed path first.
    const next = entries.findIndex((entry) => entry.at <= at);
    const to = next < 0 ? entries.length : next;
    if (to >= MAX_ENTRIES) return false;
    entries.splice(to, 0, { path, pubkey, pubkeys, trusted, at });
    if (entries.length > MAX_ENTRIES) entries.pop();
    if (previous && from === to && trusted === previous.trusted && pubkeys.length === prevPubkeys.length) return false;
    state.version++;
    return true;
  }

  return {
    workspaceChanged(channelId) {
      const state = getChannel(channelId);
      state.workspaceVersion++;
      state.version++;
      notify();
    },
    observeMessage(message, { repoRegistry } = {}) {
      const channelId = message?.channelId;
      const content = typeof message?.content === "string" ? message.content : "";
      if (!channelId || !content) return false;
      const paths = extractLocalPathsFromText(content);
      const refDirs = [];
      if (repoRegistry?.lookup) {
        for (const ref of extractViewerRefsFromText(content)) {
          const dir = repoRegistry.lookup(ref);
          if (dir) refDirs.push(normalizePosixPath(dir));
        }
      }
      if (paths.length === 0 && refDirs.length === 0) return false;
      const rawTs = Number(message?.createdAt ?? message?.created_at ?? 0) || 0;
      const at = rawTs > 1e12 ? rawTs / 1000 : rawTs;
      const pubkey = typeof message?.pubkey === "string" ? message.pubkey : "";
      let changed = false;
      for (let i = paths.length - 1; i >= 0; i--) {
        if (upsert(channelId, paths[i], { pubkey, at })) changed = true;
      }
      // A ref locates a directory without the authority of a user selection or an owner-written path.
      for (let i = refDirs.length - 1; i >= 0; i--) {
        if (upsert(channelId, refDirs[i], { at })) changed = true;
      }
      if (changed) notify();
      return changed;
    },
    remember(channelId, dir, { pubkey = "", trusted = true } = {}) {
      if (!channelId || !dir) return false;
      const path = normalizePosixPath(String(dir).trim());
      const changed = upsert(channelId, path, { pubkey, trusted, selected: true });
      if (changed) notify();
      return changed;
    },
    entries(channelId) {
      return byChannel.get(channelId)?.entries.slice() || [];
    },
    accessKeyFor(channelId, owner) {
      const state = byChannel.get(channelId);
      // Message order affects lookup precedence, but only these entries can grant folder access.
      const roots = (state?.entries || [])
        .filter((entry) => entry.trusted || (owner && entry.pubkeys.includes(owner)))
        .map((entry) => entry.path)
        .sort();
      return JSON.stringify([state?.workspaceVersion || 0, ...roots]);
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
