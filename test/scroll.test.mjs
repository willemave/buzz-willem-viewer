import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

test("scroll-store persists LRU offsets, restores across remount/tab-hide/TabSlot moves, and respects user scroll to 0", async () => {
  const { createScrollStore, attachScrollPersistence } = await import("../src/scroll-store.js");
  const backing = new Map();
  const storage = {
    getItem: (k) => (backing.has(k) ? backing.get(k) : null),
    setItem: (k, v) => backing.set(k, v),
  };

  // 1. Bounded LRU persistence across store instances.
  const storeA = createScrollStore({ storage, storageKey: "test.scroll.v1", maxEntries: 2, debounceMs: 0 });
  storeA.set("a", { top: 120, left: 10, anchorPath: "src/a.js", anchorOffset: 24 });
  storeA.set("b", { top: 340, left: 0 });
  storeA.get("a"); // refresh LRU recency
  storeA.set("c", { top: 560, left: 4 });
  assert.equal(storeA.get("b"), null, "least-recently-used key should be evicted");
  assert.equal(storeA.get("a")?.top, 120);
  assert.equal(storeA.get("a")?.anchorPath, "src/a.js");

  const storeB = createScrollStore({ storage, storageKey: "test.scroll.v1", maxEntries: 2, debounceMs: 0 });
  assert.equal(storeB.get("a")?.top, 120);
  assert.equal(storeB.get("c")?.top, 560);

  // 2. DOM persistence across hidden tab transitions, TabSlot reparenting, and async layout settle.
  const prevRO = globalThis.ResizeObserver;
  const prevIO = globalThis.IntersectionObserver;
  const prevMO = globalThis.MutationObserver;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;

  const roCallbacks = [];
  const moCallbacks = [];
  const rafQueue = new Map();
  let nextRaf = 1;
  const flushRafs = () => {
    const batch = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, fn] of batch) fn();
  };

  globalThis.ResizeObserver = class {
    constructor(cb) { this.cb = cb; roCallbacks.push(cb); }
    observe() {}
    disconnect() {}
  };
  globalThis.IntersectionObserver = undefined;
  globalThis.MutationObserver = class {
    constructor(cb) { this.cb = cb; moCallbacks.push(cb); }
    observe() {}
    disconnect() {}
  };
  globalThis.requestAnimationFrame = (fn) => {
    const id = nextRaf++;
    rafQueue.set(id, fn);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => rafQueue.delete(id);

  try {
    const makeEl = ({ scrollHeight = 2000, clientHeight = 400 } = {}) => {
      const listeners = new Map();
      const attrs = new Map();
      const el = {
        isConnected: true,
        clientHeight,
        scrollHeight,
        _scrollTop: 0,
        get scrollTop() { return this._scrollTop; },
        set scrollTop(v) {
          const max = Math.max(0, this.scrollHeight - this.clientHeight);
          this._scrollTop = Math.max(0, Math.min(max, v));
        },
        scrollLeft: 0,
        dataset: {},
        parentElement: null,
        hasAttribute: (k) => attrs.has(k),
        getAttribute: (k) => attrs.get(k) ?? null,
        setAttribute: (k, v) => attrs.set(k, String(v)),
        removeAttribute: (k) => attrs.delete(k),
        closest(selector) {
          let cur = this;
          while (cur) {
            if (selector.includes("data-covered") && cur.getAttribute("data-covered") === "true") return cur;
            if (selector.includes("[hidden]") && cur.hasAttribute("hidden")) return cur;
            if (selector === "[data-tab-host]" && cur.hasAttribute("data-tab-host")) return cur;
            cur = cur.parentElement;
          }
          return null;
        },
        addEventListener: (t, fn) => {
          if (!listeners.has(t)) listeners.set(t, new Set());
          listeners.get(t).add(fn);
        },
        removeEventListener: (t, fn) => listeners.get(t)?.delete(fn),
        dispatch: (t) => {
          for (const fn of listeners.get(t) || []) fn({ target: el, currentTarget: el });
        },
      };
      return el;
    };

    const slotA = makeEl();
    const slotB = makeEl();
    const tabHost = makeEl();
    tabHost.setAttribute("data-tab-host", "");
    tabHost.parentElement = slotA;
    const tabPanel = makeEl();
    tabPanel.setAttribute("role", "tabpanel");
    tabPanel.parentElement = tabHost;
    const scroller = makeEl({ scrollHeight: 3000, clientHeight: 500 });
    scroller.parentElement = tabPanel;

    const liveStore = createScrollStore({ storage, storageKey: "test.scroll.live", debounceMs: 0 });
    const detach1 = attachScrollPersistence(scroller, { scrollKey: "diff:test", store: liveStore });

    // Scroll down while visible.
    scroller.scrollTop = 920;
    scroller.dispatch("scroll");
    assert.equal(liveStore.get("diff:test")?.top, 920);

    // Hide tab (PanelWorkspace data-covered="true"): WebKit resets scrollTop to 0 and may fire scroll.
    tabPanel.setAttribute("data-covered", "true");
    scroller.scrollTop = 0;
    scroller.dispatch("scroll");
    assert.equal(liveStore.get("diff:test")?.top, 920, "hidden scroll event must not overwrite saved offset");
    for (const cb of moCallbacks) cb([]);

    // Reveal tab: offset restores to 920.
    tabPanel.removeAttribute("data-covered");
    for (const cb of moCallbacks) cb([]);
    flushRafs();
    assert.equal(scroller.scrollTop, 920);

    // Simulate TabSlot moving tabHost to slotB at same size (WebKit resets scrollTop to 0).
    tabHost.parentElement = slotB;
    scroller.scrollTop = 0;
    for (const cb of moCallbacks) cb([]);
    flushRafs();
    assert.equal(scroller.scrollTop, 920);

    // Intentional scroll back to 0 while visible must stick.
    scroller.scrollTop = 0;
    scroller.dispatch("scroll");
    assert.equal(liveStore.get("diff:test")?.top, 0);
    detach1();

    // Remount with async content growth: initially scrollHeight=400 (clamps to 0), then grows to 2400.
    liveStore.set("diff:remount", { top: 1100, left: 12 }, { immediate: true });
    const remounted = makeEl({ scrollHeight: 400, clientHeight: 400 });
    const detach2 = attachScrollPersistence(remounted, { scrollKey: "diff:remount", store: liveStore });
    assert.equal(remounted.scrollTop, 0);
    // Unmounting before async settle completes must NOT clobber saved offset with 0.
    detach2();
    assert.equal(liveStore.get("diff:remount")?.top, 1100);

    const remounted2 = makeEl({ scrollHeight: 400, clientHeight: 400 });
    const detach3 = attachScrollPersistence(remounted2, { scrollKey: "diff:remount", store: liveStore });
    remounted2.scrollHeight = 2400;
    for (const cb of roCallbacks) cb([]);
    assert.equal(remounted2.scrollTop, 1100);
    assert.equal(remounted2.scrollLeft, 12);
    detach3();
  } finally {
    globalThis.ResizeObserver = prevRO;
    globalThis.IntersectionObserver = prevIO;
    globalThis.MutationObserver = prevMO;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
  }
});

test("preserveScrollAroundRerender pins container and shadow pre heights and prevents WebKit scroll-to-top on first comment", async () => {
  const { preserveScrollAroundRerender } = await import("../src/pierre.js");
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;
  const rafs = new Map();
  let nextRaf = 1;
  globalThis.requestAnimationFrame = (fn) => {
    const id = nextRaf++;
    rafs.set(id, fn);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => rafs.delete(id);

  try {
    const listeners = new Map();
    const scroller = {
      scrollTop: 1450,
      scrollLeft: 36,
      scrollHeight: 4000,
      clientHeight: 600,
      dataset: {},
      addEventListener: (t, fn) => {
        if (!listeners.has(t)) listeners.set(t, new Set());
        listeners.get(t).add(fn);
      },
      removeEventListener: (t, fn) => listeners.get(t)?.delete(fn),
      dispatch: (t) => {
        for (const fn of listeners.get(t) || []) fn();
      },
    };
    let preReadCount = 0;
    const pre = {
      style: { minHeight: "" },
      get offsetHeight() {
        preReadCount++;
        return 420;
      },
    };
    let sawPinnedHeight = "";
    let sawPrePinnedHeight = "";
    let sawGuardDuringRebuild = "";
    const container = {
      offsetHeight: 440,
      style: { minHeight: "" },
      closest: (sel) => (sel === ".bwv-scroll" ? scroller : null),
    };
    const instances = [
      {
        instance: {
          fileContainer: {
            shadowRoot: { querySelector: (sel) => (sel === "pre" ? pre : null) },
          },
        },
      },
    ];

    const cancel = preserveScrollAroundRerender(container, instances, () => {
      sawPinnedHeight = container.style.minHeight;
      sawPrePinnedHeight = pre.style.minHeight;
      sawGuardDuringRebuild = scroller.dataset.bwvScrollGuard;
      // Simulate WebKit bug 308027 clamping scrollTop to 0 during innerHTML swap.
      scroller.scrollTop = 0;
      scroller.scrollLeft = 0;
    });

    assert.equal(sawPinnedHeight, "440px");
    assert.equal(sawPrePinnedHeight, "420px");
    assert.equal(sawGuardDuringRebuild, "true");
    assert.ok(preReadCount >= 2, "must force layout read on pre while pinned");
    assert.equal(container.style.minHeight, "", "minHeight must unpin after rebuild");
    assert.equal(pre.style.minHeight, "", "shadow pre minHeight must unpin after rebuild");
    assert.equal(scroller.scrollTop, 1450, "scrollTop must be restored immediately after rebuild");
    assert.equal(scroller.scrollLeft, 36);

    // Simulate async WebKit layout clamp before the follow-up rAF fires.
    scroller.scrollTop = 0;
    for (const fn of [...rafs.values()]) fn();
    rafs.clear();
    assert.equal(scroller.scrollTop, 1450, "follow-up rAF must defeat async WebKit clamp");
    assert.equal(scroller.dataset.bwvScrollGuard, undefined, "scroll guard must clear after rAF");
    cancel();

    // User wheel input cancels the follow-up rAF restore so we never fight the user.
    scroller.scrollTop = 1450;
    preserveScrollAroundRerender(container, instances, () => {
      scroller.scrollTop = 0;
    });
    assert.equal(scroller.scrollTop, 1450);
    scroller.scrollTop = 200;
    scroller.dispatch("wheel");
    for (const fn of [...rafs.values()]) fn();
    rafs.clear();
    assert.equal(scroller.scrollTop, 200, "user scroll must not be overridden");
  } finally {
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
  }
});

test("scroll-store preserves pending diff anchor through clamped async scroll events and cancels on keyboard input", async () => {
  const { createScrollStore, attachScrollPersistence } = await import("../src/scroll-store.js");
  const prevRO = globalThis.ResizeObserver;
  const prevIO = globalThis.IntersectionObserver;
  const prevMO = globalThis.MutationObserver;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;

  const roCallbacks = [];
  const rafs = new Map();
  let nextRaf = 1;
  globalThis.ResizeObserver = class {
    constructor(cb) {
      roCallbacks.push(cb);
    }
    observe() {}
    disconnect() {}
  };
  globalThis.IntersectionObserver = class {
    observe() {}
    disconnect() {}
  };
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  };
  globalThis.requestAnimationFrame = (fn) => {
    const id = nextRaf++;
    rafs.set(id, fn);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    rafs.delete(id);
  };

  try {
    const map = new Map();
    const storage = {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
    };
    const store = createScrollStore({ storage, storageKey: "test.scroll.pending", debounceMs: 0 });
    store.set("diff:pr", { top: 960, left: 0, anchorPath: "fileB.js", anchorOffset: 40 }, { immediate: true });

    const docListeners = new Map();
    const ownerDocument = {
      addEventListener: (t, fn) => {
        if (!docListeners.has(t)) docListeners.set(t, new Set());
        docListeners.get(t).add(fn);
      },
      removeEventListener: (t, fn) => docListeners.get(t)?.delete(fn),
      dispatch: (t, event) => {
        for (const fn of docListeners.get(t) || []) fn(event);
      },
    };

    const listeners = new Map();
    const scroller = {
      isConnected: true,
      clientHeight: 400,
      scrollHeight: 560, // maxTop = 160 while fileB's patch is still loading
      _scrollTop: 0,
      get scrollTop() {
        return this._scrollTop;
      },
      set scrollTop(v) {
        const max = Math.max(0, this.scrollHeight - this.clientHeight);
        this._scrollTop = Math.max(0, Math.min(max, v));
      },
      scrollLeft: 0,
      dataset: {},
      ownerDocument,
      contains: (node) => node === scroller,
      closest: () => null,
      addEventListener: (t, fn) => {
        if (!listeners.has(t)) listeners.set(t, new Set());
        listeners.get(t).add(fn);
      },
      removeEventListener: (t, fn) => listeners.get(t)?.delete(fn),
      dispatch: (t, event = {}) => {
        for (const fn of listeners.get(t) || []) fn({ target: scroller, currentTarget: scroller, ...event });
      },
    };

    let patchBReady = false;
    const appliedAnchors = [];
    const detach = attachScrollPersistence(scroller, {
      scrollKey: "diff:pr",
      store,
      readAnchor: (el) => ({
        anchorPath: el.scrollTop < 500 ? "fileA.js" : "fileB.js",
        anchorOffset: el.scrollTop < 500 ? el.scrollTop : el.scrollTop - 920,
      }),
      applyAnchor: (el, entry) => {
        appliedAnchors.push(entry.anchorPath);
        el.scrollTop = entry.anchorPath === "fileB.js" ? 920 + (entry.anchorOffset || 0) : entry.anchorOffset || 0;
        return patchBReady ? true : "pending";
      },
    });

    // Initial mount attempt clamped 960 -> 160 while fileB is still pending.
    assert.equal(scroller.scrollTop, 160);
    // Browser delivers the async scroll event at 160px (where fileA is visible).
    scroller.dispatch("scroll");
    assert.equal(store.get("diff:pr")?.anchorPath, "fileB.js", "clamped async scroll must not overwrite saved anchor");
    assert.equal(store.get("diff:pr")?.top, 960, "clamped async scroll must not overwrite saved scrollTop");

    // Typing ArrowDown in an unrelated composer input must NOT cancel the pending restore.
    const composerInput = { tagName: "TEXTAREA", contains: () => false };
    ownerDocument.dispatch("keydown", { key: "ArrowDown", target: composerInput });

    // File B's patch arrives and content expands: ResizeObserver restores fileB at 960px.
    patchBReady = true;
    scroller.scrollHeight = 2000;
    for (const cb of roCallbacks) cb([]);
    assert.equal(scroller.scrollTop, 960);
    assert.deepEqual(appliedAnchors, ["fileB.js", "fileB.js"]);

    // Deliberate keyboard scroll cancels the pending restore and persists the user's new position.
    scroller.dispatch("keydown", { key: "PageDown" });
    scroller.scrollTop = 320;
    scroller.dispatch("scroll");
    assert.equal(store.get("diff:pr")?.top, 320);
    assert.equal(store.get("diff:pr")?.anchorPath, "fileA.js");
    // Further layout growth must not override the user's manual scroll.
    for (const cb of roCallbacks) cb([]);
    assert.equal(scroller.scrollTop, 320);

    detach();
  } finally {
    globalThis.ResizeObserver = prevRO;
    globalThis.IntersectionObserver = prevIO;
    globalThis.MutationObserver = prevMO;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
  }
});

test("DocumentView PDF scroll persistence binds to PdfViewer's .bwv-pdf-canvas-host container", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");
  const docSrc = fs.readFileSync(path.join(srcDir, "ui/DocumentView.js"), "utf8");
  const pdfSrc = fs.readFileSync(path.join(srcDir, "pdf-viewer.js"), "utf8");

  assert.match(pdfSrc, /className:\s*"bwv-pdf-canvas-host"/);
  const selectorMatch = docSrc.match(/selector:\s*"([^"]+)"/);
  assert.ok(selectorMatch, "DocumentView must declare a scroll selector");
  const selectors = selectorMatch[1].split(",").map((s) => s.trim());
  assert.ok(
    selectors.includes(".bwv-pdf-canvas-host"),
    `DocumentView selector (${selectorMatch[1]}) must target .bwv-pdf-canvas-host`,
  );
  assert.ok(
    !selectors.includes(".bwv-pdf-canvas-wrap"),
    "obsolete .bwv-pdf-canvas-wrap selector must be removed",
  );
});
