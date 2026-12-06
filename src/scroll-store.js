// Persistent scroll-depth store and tab-visibility restorer for Willem Viewer.
// Handles both React unmount/remount (channel switches, closing/reopening views,
// plugin reload) via a bounded localStorage-backed LRU map, and DOM hide/detach
// while mounted (Buzz PanelWorkspace data-covered tabs, PanelDock display:none,
// TabSlot reparenting across panes) where WebKit resets scrollTop to 0.

export const SCROLL_STORAGE_KEY = "buzz-willem-viewer.scroll.v1";
const MAX_SCROLL_ENTRIES = 200;
const PERSIST_DEBOUNCE_MS = 180;
const DEFAULT_SETTLE_MS = 2500;
const SCROLL_KEYS = new Set([
  "ArrowDown",
  "ArrowUp",
  "ArrowLeft",
  "ArrowRight",
  "PageDown",
  "PageUp",
  "Home",
  "End",
  " ",
]);

function readStorage(storage, storageKey) {
  try {
    const raw = storage?.getItem?.(storageKey);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item) =>
        Array.isArray(item) &&
        typeof item[0] === "string" &&
        item[0] &&
        item[1] &&
        typeof item[1] === "object" &&
        Number.isFinite(item[1].top),
    );
  } catch {
    return [];
  }
}

function normalizeEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  const top = Number.isFinite(entry.top) ? Math.max(0, Math.round(entry.top)) : 0;
  const left = Number.isFinite(entry.left) ? Math.max(0, Math.round(entry.left)) : 0;
  const out = { top, left, updatedAt: Number.isFinite(entry.updatedAt) ? entry.updatedAt : Date.now() };
  if (typeof entry.anchorPath === "string" && entry.anchorPath) {
    out.anchorPath = entry.anchorPath;
    out.anchorOffset = Number.isFinite(entry.anchorOffset) ? Math.max(0, Math.round(entry.anchorOffset)) : 0;
  }
  return out;
}

/** Creates a bounded LRU scroll-position store optionally backed by localStorage. */
export function createScrollStore({
  storage = typeof localStorage !== "undefined" ? localStorage : null,
  storageKey = SCROLL_STORAGE_KEY,
  maxEntries = MAX_SCROLL_ENTRIES,
  debounceMs = PERSIST_DEBOUNCE_MS,
} = {}) {
  const entries = new Map();
  for (const [key, value] of readStorage(storage, storageKey)) {
    const normalized = normalizeEntry(value);
    if (normalized) entries.set(key, normalized);
  }
  while (entries.size > maxEntries) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }

  let dirty = false;
  let timer = 0;

  const writeNow = () => {
    if (timer) {
      clearTimeout(timer);
      timer = 0;
    }
    if (!dirty || !storage?.setItem) return;
    dirty = false;
    try {
      storage.setItem(storageKey, JSON.stringify([...entries.entries()]));
    } catch {
      // Ignore quota / unavailable storage errors; in-memory cache still works.
    }
  };

  const scheduleWrite = () => {
    dirty = true;
    if (!storage?.setItem) return;
    if (debounceMs <= 0) {
      writeNow();
      return;
    }
    if (!timer) {
      timer = setTimeout(writeNow, debounceMs);
    }
  };

  return {
    get(key) {
      if (!key) return null;
      const hit = entries.get(key);
      if (!hit) return null;
      // Touch for LRU recency without forcing a storage write.
      entries.delete(key);
      entries.set(key, hit);
      return hit;
    },
    set(key, value, { immediate = false } = {}) {
      if (!key) return;
      const normalized = normalizeEntry(value);
      if (!normalized) return;
      entries.delete(key);
      entries.set(key, normalized);
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      if (immediate) {
        dirty = true;
        writeNow();
      } else {
        scheduleWrite();
      }
    },
    delete(key) {
      if (!key || !entries.delete(key)) return;
      scheduleWrite();
    },
    flush: writeNow,
    clear() {
      if (timer) {
        clearTimeout(timer);
        timer = 0;
      }
      dirty = false;
      entries.clear();
    },
    size: () => entries.size,
  };
}

export const scrollStore = createScrollStore();

/** True when `el` is connected, laid out with non-zero height, and not inside a hidden/covered tab or dock. */
export function isScrollerVisible(el) {
  if (!el || !el.isConnected) return false;
  if ((el.clientHeight || 0) <= 0) return false;
  if (typeof el.closest === "function" && el.closest('[hidden], [data-covered="true"]')) return false;
  return true;
}

function collectVisibilityAncestors(el) {
  const nodes = [];
  let cur = el?.parentElement || null;
  while (cur) {
    if (
      cur.hasAttribute?.("data-panel-dock") ||
      cur.hasAttribute?.("data-covered") ||
      cur.hasAttribute?.("hidden") ||
      cur.getAttribute?.("role") === "tabpanel"
    ) {
      nodes.push(cur);
    }
    cur = cur.parentElement;
  }
  return nodes;
}

/**
 * Persists and restores `el`'s scroll position across both unmount/remount and
 * Buzz tab-visibility / TabSlot reparenting transitions.
 */
export function attachScrollPersistence(
  el,
  {
    scrollKey,
    store = scrollStore,
    restoreOnMount = true,
    settleEl = null,
    settleMs = DEFAULT_SETTLE_MS,
    readAnchor = null,
    applyAnchor = null,
    onRestored = null,
  } = {},
) {
  if (!el || !scrollKey) return () => {};

  let live = store.get(scrollKey);
  let pendingTarget = null;
  let restoring = false;
  let settleDeadline = 0;
  let restoreRaf = 0;
  let restoreFollowupRaf = 0;
  let wasVisible = isScrollerVisible(el);
  let lastHeight = el.clientHeight || 0;
  let tabHostSlotObserver = null;
  let observedSlotParent = null;

  const scheduleFrame =
    typeof requestAnimationFrame === "function" ? requestAnimationFrame : (fn) => setTimeout(fn, 0);
  const cancelFrame =
    typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : (id) => clearTimeout(id);

  const captureCurrent = () => {
    if (!isScrollerVisible(el)) return null;
    if (el.dataset?.bwvScrollGuard === "true") return null;
    const anchor = typeof readAnchor === "function" ? readAnchor(el) : null;
    return normalizeEntry({
      top: el.scrollTop || 0,
      left: el.scrollLeft || 0,
      ...(anchor || null),
    });
  };

  const applyEntry = (entry, { useAnchor = false } = {}) => {
    if (!entry || !isScrollerVisible(el)) return false;
    restoring = true;
    let settled = false;
    try {
      let handled = false;
      if (useAnchor && typeof applyAnchor === "function" && entry.anchorPath) {
        const res = applyAnchor(el, entry);
        if (res === true) {
          handled = true;
          settled = true;
        } else if (res === "pending") {
          handled = true;
          settled = false;
        }
      }
      if (!handled) {
        const maxTop = Math.max(0, (el.scrollHeight || 0) - (el.clientHeight || 0));
        const targetTop = Math.max(0, entry.top || 0);
        const targetLeft = Math.max(0, entry.left || 0);
        el.scrollTop = targetTop;
        el.scrollLeft = targetLeft;
        settled = targetTop === 0 || maxTop >= targetTop - 2 || Math.abs((el.scrollTop || 0) - targetTop) <= 2;
      }
      onRestored?.(el, entry);
    } finally {
      restoring = false;
    }
    return settled;
  };

  const stopSettling = () => {
    pendingTarget = null;
    settleDeadline = 0;
  };

  const isSettling = () => {
    if (!pendingTarget) return false;
    if (settleDeadline > 0 && Date.now() > settleDeadline) {
      stopSettling();
      return false;
    }
    return true;
  };

  const triggerVisibilityRestore = () => {
    const activeTarget = isSettling() ? pendingTarget : live;
    if (!activeTarget || (activeTarget.top <= 0 && activeTarget.left <= 0 && !activeTarget.anchorPath)) return;
    if (!isScrollerVisible(el)) return;
    const restore = () => {
      const target = isSettling() ? pendingTarget : live;
      if (!target || !isScrollerVisible(el)) return;
      const useAnchor = Boolean(isSettling() && target.anchorPath);
      if (
        useAnchor ||
        Math.abs((el.scrollTop || 0) - target.top) > 1 ||
        Math.abs((el.scrollLeft || 0) - target.left) > 1
      ) {
        applyEntry(target, { useAnchor });
      }
    };
    if (restoreRaf) cancelFrame(restoreRaf);
    restoreRaf = scheduleFrame(() => {
      restoreRaf = 0;
      restore();
      if (restoreFollowupRaf) cancelFrame(restoreFollowupRaf);
      restoreFollowupRaf = scheduleFrame(() => {
        restoreFollowupRaf = 0;
        restore();
      });
    });
  };

  const onScroll = () => {
    if (restoring || el.dataset?.bwvScrollGuard === "true") return;
    if (!isScrollerVisible(el)) return;
    if (isSettling() || restoreRaf) return;
    if (restoreFollowupRaf) {
      cancelFrame(restoreFollowupRaf);
      restoreFollowupRaf = 0;
    }
    const next = captureCurrent();
    if (!next) return;
    live = next;
    store.set(scrollKey, next);
  };

  const watchTabHostSlot = () => {
    if (typeof MutationObserver !== "function" || typeof el.closest !== "function") return;
    const tabHost = el.closest("[data-tab-host]");
    const parent = tabHost?.parentElement || null;
    if (parent === observedSlotParent) return;
    tabHostSlotObserver?.disconnect();
    tabHostSlotObserver = null;
    observedSlotParent = parent;
    if (!parent || !tabHost) return;
    tabHostSlotObserver = new MutationObserver(() => {
      if (!tabHost.isConnected) {
        wasVisible = false;
        return;
      }
      if (tabHost.parentElement !== observedSlotParent) {
        watchTabHostSlot();
        triggerVisibilityRestore();
      }
    });
    tabHostSlotObserver.observe(parent, { childList: true });
  };
  watchTabHostSlot();

  const onUserInput = () => {
    stopSettling();
    if (restoreRaf) {
      cancelFrame(restoreRaf);
      restoreRaf = 0;
    }
    if (restoreFollowupRaf) {
      cancelFrame(restoreFollowupRaf);
      restoreFollowupRaf = 0;
    }
  };

  const onKeyDown = (event) => {
    if (!SCROLL_KEYS.has(event?.key)) return;
    if (event?.ctrlKey || event?.altKey) return;
    if (event?.metaKey && event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    const target = event?.target;
    if (target && target !== el) {
      const tag = String(target.tagName || "").toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable) return;
      const insideEl = typeof el.contains === "function" && el.contains(target);
      const containsEl = typeof target.contains === "function" && target.contains(el);
      if (!insideEl && !containsEl) return;
    }
    onUserInput();
  };

  const ownerDoc = el.ownerDocument && typeof el.ownerDocument.addEventListener === "function" ? el.ownerDocument : null;

  el.addEventListener("scroll", onScroll, { passive: true });
  el.addEventListener("wheel", onUserInput, { passive: true });
  el.addEventListener("pointerdown", onUserInput, { passive: true });
  el.addEventListener("touchstart", onUserInput, { passive: true });
  el.addEventListener("keydown", onKeyDown);
  ownerDoc?.addEventListener("keydown", onKeyDown);

  // Restore on mount when requested and an existing offset is stored.
  if (restoreOnMount && live && (live.top > 0 || live.left > 0 || live.anchorPath)) {
    const target = { ...live };
    const settled = applyEntry(target, { useAnchor: true });
    if (!settled || target.anchorPath) {
      pendingTarget = target;
      settleDeadline = Date.now() + settleMs;
      if (restoreRaf) cancelFrame(restoreRaf);
      restoreRaf = scheduleFrame(() => {
        restoreRaf = 0;
        if (!isSettling()) return;
        const done = applyEntry(pendingTarget, { useAnchor: true });
        if (done && !pendingTarget?.anchorPath) stopSettling();
      });
    }
  }

  // Observe layout resizes both for async mount settling and 0 -> >0 tab visibility transitions.
  let ro = null;
  if (typeof ResizeObserver === "function") {
    ro = new ResizeObserver(() => {
      const visibleNow = isScrollerVisible(el);
      const heightNow = el.clientHeight || 0;
      const becameVisible = (!wasVisible && visibleNow) || (lastHeight <= 0 && heightNow > 0);
      wasVisible = visibleNow;
      lastHeight = heightNow;

      if (becameVisible) {
        watchTabHostSlot();
        triggerVisibilityRestore();
        return;
      }
      if (isSettling()) {
        const done = applyEntry(pendingTarget, { useAnchor: true });
        if (done && !pendingTarget?.anchorPath) stopSettling();
      }
    });
    ro.observe(el);
    const contentNode = settleEl || el.firstElementChild;
    if (contentNode && contentNode !== el) ro.observe(contentNode);
  }

  // Observe tab visibility (PanelWorkspace data-covered / TabSlot detach+reattach).
  let io = null;
  if (typeof IntersectionObserver === "function") {
    let wasIntersecting = wasVisible;
    io = new IntersectionObserver(
      (entries) => {
        const intersecting = entries.some((entry) => entry.isIntersecting);
        if (!wasIntersecting && intersecting) {
          wasVisible = isScrollerVisible(el);
          watchTabHostSlot();
          triggerVisibilityRestore();
        } else if (!intersecting) {
          wasVisible = false;
        }
        wasIntersecting = intersecting;
      },
      { threshold: 0 },
    );
    io.observe(el);
  }

  // Observe attribute toggles (hidden / data-covered / style) on direct tab/dock ancestors.
  let mo = null;
  const ancestors = collectVisibilityAncestors(el);
  if (typeof MutationObserver === "function" && ancestors.length > 0) {
    mo = new MutationObserver(() => {
      const visibleNow = isScrollerVisible(el);
      if (!wasVisible && visibleNow) {
        wasVisible = true;
        triggerVisibilityRestore();
      } else if (!visibleNow) {
        wasVisible = false;
      }
    });
    for (const ancestor of ancestors) {
      mo.observe(ancestor, { attributes: true, attributeFilter: ["hidden", "data-covered", "style"] });
    }
  }

  return () => {
    if (restoreRaf) cancelFrame(restoreRaf);
    if (restoreFollowupRaf) cancelFrame(restoreFollowupRaf);
    el.removeEventListener("scroll", onScroll);
    el.removeEventListener("wheel", onUserInput);
    el.removeEventListener("pointerdown", onUserInput);
    el.removeEventListener("touchstart", onUserInput);
    el.removeEventListener("keydown", onKeyDown);
    ownerDoc?.removeEventListener("keydown", onKeyDown);
    ro?.disconnect();
    io?.disconnect();
    mo?.disconnect();
    tabHostSlotObserver?.disconnect();
    const finalEntry = !isSettling() ? captureCurrent() : null;
    if (finalEntry) {
      store.set(scrollKey, finalEntry, { immediate: true });
    } else if (pendingTarget || live) {
      store.flush();
    }
  };
}

/** React hook attaching scroll persistence to a direct ref or a descendant matching `selector`. */
export function usePersistentScroll(
  React,
  {
    containerRef,
    selector = null,
    scrollKey,
    enabled = true,
    restoreOnMount = true,
    settleRef = null,
    readAnchor = null,
    applyAnchor = null,
    onRestored = null,
    store = scrollStore,
  },
) {
  const readAnchorRef = React.useRef(readAnchor);
  readAnchorRef.current = readAnchor;
  const applyAnchorRef = React.useRef(applyAnchor);
  applyAnchorRef.current = applyAnchor;
  const onRestoredRef = React.useRef(onRestored);
  onRestoredRef.current = onRestored;

  React.useEffect(() => {
    if (!enabled || !scrollKey) return undefined;
    const root = containerRef?.current;
    if (!root) return undefined;
    const resolveTarget = () => (selector ? root.querySelector?.(selector) || null : root);
    let target = resolveTarget();
    let detach = null;

    const bind = (el) => {
      detach?.();
      detach = el
        ? attachScrollPersistence(el, {
            scrollKey,
            store,
            restoreOnMount,
            settleEl: settleRef?.current || null,
            readAnchor: (...args) => readAnchorRef.current?.(...args) ?? null,
            applyAnchor: (...args) => applyAnchorRef.current?.(...args) ?? false,
            onRestored: (...args) => onRestoredRef.current?.(...args),
          })
        : null;
    };

    if (target) bind(target);

    // If a format renders its .bwv-scroll element asynchronously (or swaps sub-views), bind when it appears.
    let childObserver = null;
    if (selector && typeof MutationObserver === "function") {
      childObserver = new MutationObserver(() => {
        const next = resolveTarget();
        if (next !== target) {
          target = next;
          bind(target);
        }
      });
      childObserver.observe(root, { childList: true, subtree: true });
    }

    return () => {
      childObserver?.disconnect();
      detach?.();
    };
  }, [containerRef, selector, scrollKey, enabled, restoreOnMount, settleRef, store]);
}
