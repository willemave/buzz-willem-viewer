import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  buildAttachmentTarget,
  buildBrowserTarget,
  buildCommitTarget,
  buildDiffTarget,
  buildFileTarget,
  countPatchFiles,
  opaqueRepoId,
  parseViewerTarget,
} from "../src/targets.js";
import { createGitRunner, discoverChannelRoots, listDiffFiles } from "../src/git.js";
import { createHostSpawn } from "./host-spawn.mjs";

test("built plugin.js: loads cleanly as ESM and registers all Buzz contributions with correct precedence", async (t) => {
  // Minimal browser global expected by pdfjs-dist in WKWebView/Chromium.
  if (typeof globalThis.DOMMatrix === "undefined") {
    globalThis.DOMMatrix = class DOMMatrix {};
  }
  const mod = await import("../plugin.js");
  assert.ok(Array.isArray(mod.inject));
  assert.ok(mod.inject.includes("relay"), "relay must be injected so panel scope, Canvas folders, and composer bridge work");
  assert.equal(typeof mod.apply, "function");

  const panels = [];
  const links = [];
  const inlines = [];
  const accessories = [];
  const attachments = [];
  const tools = [];
  const agentTools = [];
  const instructions = [];
  const settingsCards = [];

  const assertContribution = (entry, label) => {
    assert.ok(typeof entry?.id === "string" && entry.id.trim().length > 0, `${label} needs an id`);
    assert.ok(typeof entry?.title === "string" && entry.title.trim().length > 0, `${label} needs a title`);
    assert.equal(typeof entry?.component, "function", `${label} component must be a plain function (not React.memo)`);
  };

  const mockCtx = {
    react: {
      createElement: (type, props, ...children) => ({ type, props, children }),
      Fragment: Symbol("Fragment"),
      memo: (fn) => ({ $$typeof: Symbol.for("react.memo"), type: fn }),
      useState: (v) => [typeof v === "function" ? v() : v, () => {}],
      useEffect: () => {},
      useLayoutEffect: () => {},
      useMemo: (fn) => fn(),
      useCallback: (fn) => fn,
      useRef: (v) => ({ current: v }),
      useSyncExternalStore: (_s, get) => get(),
    },
    effect: () => () => {},
    panels: {
      register: (p) => {
        assertContribution(p, `panel:${p?.id}`);
        panels.push(p);
      },
      useTabTitle: () => {},
    },
    conversation: {
      registerLink: (l) => {
        assertContribution(l, `link:${l?.id}`);
        links.push(l);
      },
      registerInline: (i) => {
        assertContribution(i, `inline:${i?.id}`);
        inlines.push(i);
      },
      registerAccessory: (a) => {
        assertContribution(a, `accessory:${a?.id}`);
        accessories.push(a);
      },
      registerAttachment: (att) => {
        assertContribution(att, `attachment:${att?.id}`);
        attachments.push(att);
      },
      registerTool: (t) => {
        assertContribution(t, `tool:${t?.id}`);
        tools.push(t);
      },
      ui: {},
    },
    browser: {
      available: true,
      View: () => null,
    },
    host: {
      spawn: createHostSpawn(),
      readFile: async () => new Uint8Array(),
      resolveDirectory: async (p) => p,
      writeClipboardText: async () => {},
    },
    relay: {
      snapshot: () => ({ status: "ready", session: {} }),
      subscribe: () => () => {},
    },
    agents: {
      addInstructions: (inst) => instructions.push(inst),
      addTool: (t) => agentTools.push(t),
    },
    settingsCards: {
      register: (card) => {
        assertContribution(card, `settingsCard:${card?.id}`);
        settingsCards.push(card);
      },
    },
  };

  mod.apply(mockCtx);

  assert.equal(panels.length, 3);
  const viewerPanel = panels.find((p) => p.id === "viewer");
  const commitPanel = panels.find((p) => p.id === "commit");
  const browserPanel = panels.find((p) => p.id === "browser");
  assert.equal(viewerPanel.order, 0);
  assert.equal(viewerPanel.inline, false);
  assert.equal(viewerPanel.keepOpen, true);
  assert.equal(viewerPanel.matches(buildDiffTarget({ mode: "working" })), true);
  assert.equal(viewerPanel.matches(buildCommitTarget({ sha: "50005de88" })), true);
  assert.equal(viewerPanel.matches(buildAttachmentTarget("att-1")), true);
  assert.equal(viewerPanel.matches("./src/index.js"), true);
  assert.equal(viewerPanel.matches("https://example.org"), false);
  assert.equal(viewerPanel.matches("https://github.com/acme/tools/commit/50005de88"), false);

  // Commit panel sits at order -10 to specialize buzz.github's order 0 panel for commits only.
  assert.equal(commitPanel.order, -10);
  assert.equal(commitPanel.inline, false);
  assert.equal(commitPanel.keepOpen, true);
  assert.equal(commitPanel.matches("https://github.com/acme/tools/commit/50005de88"), true);
  assert.equal(commitPanel.matches("https://github.com/acme/tools/pull/11642/commits/50005de88"), true);
  assert.equal(commitPanel.matches("https://github.com/acme/tools/pull/11642"), false);
  assert.equal(commitPanel.matches("https://github.com/acme/tools/issues/11642"), false);
  assert.equal(commitPanel.matches("https://github.com/acme/tools"), false);

  // Browser catch-all sits at order 100 so Docs/GitHub keep winning at order 0.
  assert.equal(browserPanel.matches("https://reports.example.org/sites/report/"), true);
  assert.equal(browserPanel.order, 100);
  assert.equal(browserPanel.inline, false);
  assert.equal(browserPanel.matches("https://diffs.com"), true);
  // GitHub comment links that Buzz's GitHub panel declines open in the signed-in system browser.
  assert.equal(browserPanel.matches("https://github.com/acme/private/pull/7#discussion_r123"), false);
  assert.equal(browserPanel.matches("https://changeset.buzz.changesets.invalid/?turn=1"), false);
  assert.equal(browserPanel.matches(buildBrowserTarget("https://diffs.com")), false);

  assert.equal(links.length, 1);
  assert.deepEqual(links[0].component({ url: "mbcomputer/app/sandbox.go#L911" }).children, ["sandbox.go:L911"]);
  assert.deepEqual(links[0].component({ url: "docs/rollout.md" }).children, ["rollout.md"]);
  assert.deepEqual(links[0].component({ url: buildDiffTarget({ mode: "working" }) }).children, ["View diff"]);
  assert.deepEqual(links[0].component({ url: buildCommitTarget({ sha: "50005de88", repo: "acme/tools" }) }).children, [
    "acme/tools@50005de",
  ]);
  assert.equal(inlines.length, 1);
  // Bare inline paths must render as native inline <a> anchors to preserve WebKit row geometry.
  assert.equal(inlines[0].component({ text: "./src/index.js", open: () => true })?.type, "a");
  assert.equal(accessories.length, 2);
  assert.equal(accessories[0].placement, "message");
  assert.equal(accessories[1].id, "viewer-inline-backticks");
  assert.equal(attachments.length, 1);
  assert.equal(attachments[0].id, "viewer-file-attachment");
  assert.equal(attachments[0].rail, true);
  assert.equal(JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8")).minBuzzVersion, "1.0.16");
  assert.equal(attachments[0].matches({ kind: "file", name: "config.json" }), true);
  assert.equal(
    attachments[0].matches({ kind: "file", name: "VIEWER_SCROLL_AUDIT.md", mime: "application/octet-stream" }),
    true,
  );
  assert.equal(attachments[0].matches({ kind: "file", name: "spec.pdf" }), true);
  assert.equal(attachments[0].matches({ kind: "file", name: "archive.zip" }), true);
  assert.equal(attachments[0].matches({ kind: "file", name: "installer.dmg" }), false);
  assert.equal(attachments[0].matches({ kind: "file", name: "photo.png" }), false);
  assert.equal(tools.length, 1);
  assert.equal(instructions.length, 1);
  assert.ok(Buffer.byteLength(instructions[0].text, "utf8") < 4096);
  assert.equal(agentTools.length, 1);
  assert.equal(agentTools[0].name, "viewer_diff_link");
  const fixture = realpathSync(mkdtempSync(join(tmpdir(), "viewer-link-")));
  try {
    const channel = { channel: "link-test" };
    const onWorkspaceChange = t.mock.fn();
    // The composer subscribes to channel folder changes. Minting a link must not add a folder.
    const observe = t.mock.method(mockCtx.react, "useSyncExternalStore", (subscribe, snapshot) => {
      t.after(subscribe(onWorkspaceChange));
      return snapshot();
    });
    tools[0].component({ channelId: channel.channel, scope: "fixture" });
    observe.mock.restore();
    const call = (repo) => agentTools[0].call({}, channel, { repo, files: ["note.txt"] });
    for (const path of ["~", "/", fixture]) await assert.rejects(() => call(path));
    const checkout = join(fixture, "checkout");
    const nested = join(checkout, "nested");
    mkdirSync(nested, { recursive: true });
    execFileSync("git", ["init", "-q", checkout]);
    writeFileSync(join(checkout, "note.txt"), "worktree fixture");
    const toolReply = JSON.parse(await call(nested));
    await agentTools[0].call({}, { channelId: channel.channel }, { repo: checkout });
    assert.equal(toolReply.ref, opaqueRepoId(checkout));
    assert.equal(onWorkspaceChange.mock.callCount(), 0);
    assert.ok(!toolReply.markdown.includes(fixture));
    const target = parseViewerTarget(toolReply.url);
    assert.equal(target.ref, toolReply.ref);
    assert.equal(target.kind, "diff");
    const git = createGitRunner(mockCtx.host.spawn);
    mockCtx.host.repositoryFolders = async () => [checkout];
    const { matchedRefDir } = await discoverChannelRoots({
      ctx: mockCtx, host: mockCtx.host, git, channelId: channel.channel, scope: "fixture", requestedRef: target.ref,
    });
    assert.equal(matchedRefDir, checkout);
    const listing = await listDiffFiles(git, matchedRefDir, { mode: target.mode, filterFiles: target.files });
    assert.deepEqual(listing.files.map((file) => file.path), ["note.txt"]);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
  // Malformed percent encoding in chat-diff URLs must return null instead of throwing URIError.
  assert.equal(parseViewerTarget("viewer://chat-diff/%E0%A4%A"), null);

  // Fast file counter matches full patch summarization.
  assert.equal(countPatchFiles("diff --git a/x b/x\n--- a/x\n+++ b/x\ndiff --git a/y b/y\n"), 2);
  assert.equal(countPatchFiles("--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n"), 1);

  assert.equal(settingsCards.length, 1);
  // Lazy PDF loader must not install globalThis.pdfjsWorker on plugin import.
  assert.equal(globalThis.pdfjsWorker, undefined);

  const noGit = [];
  mod.apply({ ...mockCtx, host: undefined, agents: { addTool: (tool) => noGit.push(tool), addInstructions() {} } });
  await assert.rejects(() => noGit[0].call({}, {}, { repo: "/fixture" }), /validation is unavailable/);
});

test("built plugin.js: opens a PDF attachment offline via bundled PDF.js and restores globals on unload", async () => {
  const prevDOMMatrix = globalThis.DOMMatrix;
  const prevFetch = globalThis.fetch;
  if (typeof globalThis.DOMMatrix === "undefined") {
    globalThis.DOMMatrix = class DOMMatrix {};
  }
  const minimalPdf = Buffer.from(
    "%PDF-1.4\n1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>endobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \ntrailer<< /Size 4 /Root 1 0 R >>\nstartxref\n190\n%%EOF\n",
  );
  globalThis.fetch = async (url) => {
    if (url !== "blob:https://buzz.local/bundled-pdf-test") {
      throw new Error(`Unexpected fetch URL: ${url}`);
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers({ "content-length": String(minimalPdf.byteLength) }),
      arrayBuffer: async () => minimalPdf.buffer.slice(minimalPdf.byteOffset, minimalPdf.byteOffset + minimalPdf.byteLength),
    };
  };

  const pluginCleanups = [];
  const instances = new Map();
  let currentInst = null;
  let hookIdx = 0;
  let notifyUpdate = null;
  let dirty = false;
  const markDirty = () => {
    dirty = true;
    const wake = notifyUpdate;
    notifyUpdate = null;
    wake?.();
  };
  const Fragment = Symbol("Fragment");
  const react = {
    Fragment,
    createElement: (type, props, ...children) => {
      const flat = children.flat(Infinity);
      const nextProps = flat.length > 0 ? { ...(props || {}), children: flat.length === 1 ? flat[0] : flat } : { ...(props || {}) };
      return { type, props: nextProps, children: flat };
    },
    memo: (fn) => fn,
    useState: (init) => {
      const inst = currentInst;
      const idx = hookIdx++;
      if (!(idx in inst.hooks)) inst.hooks[idx] = typeof init === "function" ? init() : init;
      const setState = (next) => {
        const val = typeof next === "function" ? next(inst.hooks[idx]) : next;
        if (!Object.is(val, inst.hooks[idx])) {
          inst.hooks[idx] = val;
          markDirty();
        }
      };
      return [inst.hooks[idx], setState];
    },
    useRef: (init) => {
      const inst = currentInst;
      const idx = hookIdx++;
      if (!(idx in inst.hooks)) inst.hooks[idx] = { current: init };
      return inst.hooks[idx];
    },
    useMemo: (fn, deps) => {
      const inst = currentInst;
      const idx = hookIdx++;
      const prev = inst.hooks[idx];
      if (!prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]))) {
        inst.hooks[idx] = { value: fn(), deps };
      }
      return inst.hooks[idx].value;
    },
    useCallback: (fn, deps) => react.useMemo(() => fn, deps),
    useEffect: (fn, deps) => {
      const inst = currentInst;
      const idx = hookIdx++;
      const prev = inst.hooks[idx];
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps[i]));
      if (changed) {
        inst.hooks[idx] = { deps, cleanup: prev?.cleanup, pending: fn };
        inst.pendingEffects.push(idx);
      }
    },
    useLayoutEffect: (fn, deps) => react.useEffect(fn, deps),
    useSyncExternalStore: (_sub, get) => get(),
  };

  try {
    const mod = await import("../plugin.js");
    const panels = [];
    const attachments = [];
    mod.apply({
      react,
      effect: (fn) => {
        const cleanup = fn();
        if (typeof cleanup === "function") pluginCleanups.push(cleanup);
      },
      panels: { register: (p) => panels.push(p), useTabTitle: () => {} },
      conversation: {
        registerLink: () => {},
        registerInline: () => {},
        registerAccessory: () => {},
        registerAttachment: (a) => attachments.push(a),
        registerTool: () => {},
        ui: {},
      },
      browser: { available: false, View: () => null },
      host: { spawn: createHostSpawn(), readFile: async () => new Uint8Array(), resolveDirectory: async (p) => p, writeClipboardText: async () => {} },
      relay: { snapshot: () => ({ status: "ready", session: {} }), subscribe: () => () => {} },
      agents: { addInstructions: () => {}, addTool: () => {} },
      settingsCards: { register: () => {} },
    });

    assert.equal(Object.prototype.hasOwnProperty.call(globalThis, "pdfjsWorker"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(globalThis, "pdfjsLib"), false);

    let openedTarget = "";
    const card = attachments[0].component({
      attachment: { kind: "file", name: "sample.pdf", mime: "application/pdf", size: minimalPdf.byteLength },
      source: "blob:https://buzz.local/bundled-pdf-test",
      message: { id: "msg-pdf" },
      FileCard: () => null,
      open: (target) => {
        openedTarget = target;
      },
    });
    card.props.onPreview();
    assert.ok(openedTarget.startsWith("viewer://attachment/"), `expected attachment target, got: ${openedTarget}`);

    const viewerPanel = panels.find((p) => p.id === "viewer");
    const renderNode = (node, keyPath) => {
      if (node == null || typeof node !== "object") return node;
      if (Array.isArray(node)) return node.map((child, i) => renderNode(child, `${keyPath}.${i}`));
      if (node.type === Fragment) return renderNode(node.children, `${keyPath}.F`);
      if (typeof node.type === "function") {
        let inst = instances.get(keyPath);
        if (!inst || inst.fn !== node.type) {
          inst = { fn: node.type, hooks: [], pendingEffects: [] };
          instances.set(keyPath, inst);
        }
        const prevInst = currentInst;
        const prevIdx = hookIdx;
        currentInst = inst;
        hookIdx = 0;
        const rendered = node.type(node.props);
        currentInst = prevInst;
        hookIdx = prevIdx;
        return renderNode(rendered, `${keyPath}/${node.type.name || "fn"}`);
      }
      return { ...node, children: renderNode(node.children, `${keyPath}.${node.type}`) };
    };
    const flushEffects = () => {
      for (const inst of instances.values()) {
        while (inst.pendingEffects.length > 0) {
          const idx = inst.pendingEffects.shift();
          const rec = inst.hooks[idx];
          if (!rec?.pending) continue;
          rec.cleanup?.();
          const fn = rec.pending;
          rec.pending = null;
          rec.cleanup = fn();
        }
      }
    };
    const collectText = (node, out = []) => {
      if (typeof node === "string" || typeof node === "number") out.push(String(node));
      else if (Array.isArray(node)) node.forEach((n) => collectText(n, out));
      else if (node && typeof node === "object" && node.children) collectText(node.children, out);
      return out.join(" ");
    };

    const props = {
      target: openedTarget,
      conversation: { scope: "s", channelId: "c", threadRootId: "" },
      open: () => {},
    };
    let text = "";
    for (let step = 0; step < 30; step++) {
      dirty = false;
      const tree = renderNode({ type: viewerPanel.component, props, children: [] }, "root");
      flushEffects();
      text = collectText(tree);
      if (text.includes("/ 1") || text.includes("Failed") || text.includes("Blocked")) break;
      if (!dirty) {
        let timer;
        try {
          await Promise.race([
            new Promise((resolve) => {
              notifyUpdate = resolve;
            }),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(new Error(`Timed out waiting for bundled PDF render (last text: ${text})`)), 5000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
    }
    assert.match(text, /\/\s*1\b/, `expected bundled PDF viewer to open 1-page PDF, got: ${text}`);
    assert.ok(globalThis.pdfjsWorker, "bundled PDF.js worker should initialize on first PDF open");
  } finally {
    for (const inst of instances.values()) {
      for (const rec of inst.hooks) rec?.cleanup?.();
    }
    for (const cleanup of pluginCleanups) cleanup();
    if (prevFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = prevFetch;
    if (prevDOMMatrix === undefined) delete globalThis.DOMMatrix;
    else globalThis.DOMMatrix = prevDOMMatrix;
  }
  assert.equal(Object.prototype.hasOwnProperty.call(globalThis, "pdfjsWorker"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(globalThis, "pdfjsLib"), false);
});
