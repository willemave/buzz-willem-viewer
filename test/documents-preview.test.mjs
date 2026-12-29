import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildFileTarget, opaqueRepoId } from "../src/targets.js";
import { createGitRunner, discoverWorktrees, findWorktreeByRef, findFileInRepos } from "../src/git.js";
import { discoverWorkspaceRoots } from "../src/safe-fs.js";
import { createChannelFolderTracker, createComposerBridge, createRepoRegistry, openInSystemApp } from "../src/composer-bridge.js";
import { createSettingsStore } from "../src/settings.js";
import { disposeHighlighter, getCachedCodeTokens, highlightCodeLines, resolveSupportedLang } from "../src/pierre.js";
import { cleanupPdfWorker, createPdfPageTextController, createPdfViewer, loadPdfJs } from "../src/pdf-viewer.js";
import { computeCodeWindow, findMatchingLines } from "../src/ui/CodeView.js";
import { clearAllCommentStores, commentStore } from "../src/ui/comments.js";
import { createFilePanel, resolveDocumentLink } from "../src/ui/FilePanel.js";
import { createDocumentStage, sanitizeHtmlForSandbox } from "../src/ui/DocumentView.js";
import { createHostSpawn } from "./host-spawn.mjs";

test("preview: virtualized code window jumps to far #L anchor and stays bounded", () => {
  const win = computeCodeWindow({
    totalLines: 100_001,
    viewportHeight: 600,
    anchorLine: 90_000,
    hasScrolled: false,
  });
  assert.ok(win.start <= 89_999 && win.end > 89_999, "anchor line 90,000 must be inside mounted window");
  assert.ok(win.end - win.start <= 100, `expected <= 100 mounted rows, got ${win.end - win.start}`);
  assert.ok(win.topHeight > 0 && win.bottomHeight > 0);

  const tail = computeCodeWindow({
    totalLines: 100_001,
    scrollTop: 100_000 * 20,
    viewportHeight: 600,
    hasScrolled: true,
  });
  assert.equal(tail.end, 100_001);
  assert.equal(tail.bottomHeight, 0);
});

test("preview: Shiki normalizes language aliases and returns highlighted tokens", async () => {
  const samples = [
    ["app.ts", "tsx", "export const count: number = 42;"],
    ["app.js", "tsx", "function greet(name) { return `hi ${name}`; }"],
    ["app.jsx", "tsx", "export const Card = () => <div className='x'>ok</div>;"],
    ["style.scss", "css", "$fg: #111; .box { color: $fg; }"],
    ["doc.xml", "xml", "<root><item id='1'>ok</item></root>"],
    ["Dockerfile", "docker", "FROM node:22-alpine"],
    ["tsconfig.json", "jsonc", "{ /* strict */ \"strict\": true }"],
    ["page.html", "html", "<html><body><script>const n = 1;</script></body></html>"],
  ];
  for (const [file, expectedLang, code] of samples) {
    assert.equal(resolveSupportedLang(file), expectedLang);
    const tokens = await highlightCodeLines(code, file, "dark");
    assert.ok(Array.isArray(tokens) && tokens.length === 1, `expected tokenized output for ${file}`);
    assert.ok(tokens[0].some((tok) => Boolean(tok.color)), `expected colored tokens for ${file}`);
  }

  // Multi-chunk highlighting preserves multiline template string grammar state across chunk boundaries.
  const padLines = Array.from({ length: 125 }, (_, i) => `const v${i} = ${i};`);
  const chunkedSrc = [
    ...padLines.slice(0, 118),
    "const tpl = `multiline start",
    "still inside template line 120",
    "still inside template across boundary",
    "template end`; const after = 42;",
    ...padLines.slice(118),
  ].join("\n");
  let progressCalls = 0;
  const chunkedTokens = await highlightCodeLines(chunkedSrc, "big.ts", "dark", {
    onProgress: () => {
      progressCalls++;
    },
  });
  assert.ok(progressCalls >= 1, "expected chunked highlighting to emit progressive updates");
  assert.equal(chunkedTokens.length, chunkedSrc.split("\n").length);
  const line120 = chunkedTokens[119];
  const line121 = chunkedTokens[120];
  assert.equal(line120[0].color, line121[0].color, "template string color must carry across chunk boundary");

  // Traversal in findFileInRepos is rejected before spawning git.
  assert.equal(await findFileInRepos(async () => { throw new Error("should not run"); }, ["/tmp"], "a/../secret.js"), null);

  // Comment store stays shared across multiple subscribers and only prunes when empty with zero subscribers.
  const storeA = commentStore("test:shared");
  const unsub1 = storeA.subscribe(() => {});
  const unsub2 = storeA.subscribe(() => {});
  unsub1();
  assert.equal(commentStore("test:shared"), storeA, "store must stay alive while another subscriber exists");
  const id1 = storeA.add({ kind: "lines", lines: [1, 1] });
  const id2 = storeA.add({ kind: "lines", lines: [2, 2] });
  // Empty draft id1 is pruned when switching to id2; written notes are kept.
  assert.deepEqual(storeA.snapshot().comments.map((c) => c.id), [id2]);
  storeA.update(id2, { note: "keep me" });
  storeA.setActive(null);
  assert.equal(storeA.snapshot().comments.length, 1);
  storeA.remove(id2);
  unsub2();
  assert.notEqual(commentStore("test:shared"), storeA, "empty store with zero subscribers should be pruned");
  clearAllCommentStores();
});

test("preview: PDF page-text controller caches across zoom and rejects stale page text on fast switch", async () => {
  const ctrl = createPdfPageTextController();
  const extractCalls = { 1: 0, 2: 0 };
  let resolvePage1;
  let resolvePage2;
  const mockDoc = {
    getPage: async (n) => ({
      getTextContent: () => {
        extractCalls[n]++;
        return new Promise((resolve) => {
          if (n === 1) resolvePage1 = () => resolve({ items: [{ str: "Page one text" }] });
          if (n === 2) resolvePage2 = () => resolve({ items: [{ str: "Page two text" }] });
        });
      },
    }),
  };

  // Start page 1 extraction, then switch to page 2 before page 1 resolves.
  const p1Promise = ctrl.loadPageText(mockDoc, 1);
  const p2Promise = ctrl.loadPageText(mockDoc, 2);
  // Wait a microtask for mockDoc.getPage to register resolvers.
  await Promise.resolve();
  resolvePage2();
  const p2 = await p2Promise;
  assert.equal(p2.current, true);
  assert.equal(p2.pageNum, 2);
  assert.equal(p2.text, "Page two text");

  // Late page 1 completion must NOT overwrite page 2.
  resolvePage1();
  const p1 = await p1Promise;
  assert.equal(p1.current, false);
  assert.equal(p1.pageNum, 1);

  // Revisiting page 2 (or zooming) hits the cache without re-running getTextContent.
  const p2Again = await ctrl.loadPageText(mockDoc, 2);
  assert.equal(p2Again.current, true);
  assert.equal(p2Again.text, "Page two text");
  assert.equal(extractCalls[2], 1);
});

test("pdfjs-dist: lazy-loads, parses offline, restores both globals on unload, and preserves foreign worker", async () => {
  if (typeof globalThis.DOMMatrix === "undefined") {
    globalThis.DOMMatrix = class DOMMatrix {};
  }
  assert.equal(Object.prototype.hasOwnProperty.call(globalThis, "pdfjsWorker"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(globalThis, "pdfjsLib"), false);
  const pdfjs = await loadPdfJs();
  const minimalPdf = Buffer.from(
    "%PDF-1.4\n1 0 obj<< /Type /Catalog /Pages 2 0 R >>endobj\n2 0 obj<< /Type /Pages /Kids [3 0 R] /Count 1 >>endobj\n3 0 obj<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>endobj\nxref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \ntrailer<< /Size 4 /Root 1 0 R >>\nstartxref\n190\n%%EOF\n",
  );
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(minimalPdf),
    useWorkerFetch: false,
    isEvalSupported: false,
  }).promise;
  try {
    assert.equal(doc.numPages, 1);
    const page = await doc.getPage(1);
    assert.deepEqual(page.view, [0, 0, 200, 200]);
  } finally {
    await doc.destroy();
    cleanupPdfWorker();
  }
  assert.equal(Object.prototype.hasOwnProperty.call(globalThis, "pdfjsWorker"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(globalThis, "pdfjsLib"), false);

  // Reload race: start load 1, unload, immediately start load 2 — load 2 must keep its worker and open a PDF.
  const retiredLoad = loadPdfJs();
  cleanupPdfWorker();
  const freshLoad = loadPdfJs();
  await assert.rejects(() => retiredLoad, /PDF viewer unloaded/);
  const pdfjsReloaded = await freshLoad;
  const reloadedDoc = await pdfjsReloaded.getDocument({
    data: new Uint8Array(minimalPdf),
    useWorkerFetch: false,
    isEvalSupported: false,
  }).promise;
  try {
    assert.equal(reloadedDoc.numPages, 1);
  } finally {
    await reloadedDoc.destroy();
    cleanupPdfWorker();
  }
  assert.equal(Object.prototype.hasOwnProperty.call(globalThis, "pdfjsWorker"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(globalThis, "pdfjsLib"), false);

  // If another consumer installs its own pdfjsWorker before unload, cleanupPdfWorker must preserve it.
  await loadPdfJs();
  const foreignWorker = { foreign: true };
  globalThis.pdfjsWorker = foreignWorker;
  cleanupPdfWorker();
  assert.equal(globalThis.pdfjsWorker, foreignWorker);
  delete globalThis.pdfjsWorker;
});

test("pierre + code-view: caches syntax tokens across reopens and finds matching lines", async () => {
  disposeHighlighter();
  const sample = "export function greet(name) {\n  return `Hello, ${name}!`;\n}\n";
  assert.equal(getCachedCodeTokens(sample, "greet.ts", "light"), null);

  const first = await highlightCodeLines(sample, "greet.ts", "light");
  assert.ok(Array.isArray(first) && first.length === 4);

  // Synchronous cache hit returns the exact cached token array.
  const syncHit = getCachedCodeTokens(sample, "greet.ts", "light");
  assert.strictEqual(syncHit, first);

  // Async highlightCodeLines hits cache without re-highlighting.
  let secondProgress = 0;
  const second = await highlightCodeLines(sample, "greet.ts", "light", {
    onProgress: () => {
      secondProgress++;
    },
  });
  assert.strictEqual(second, first);
  assert.equal(secondProgress, 0);

  // Verify Go comment rules remain intact (never stripped as metadata).
  const goTokens = await highlightCodeLines("package main\n// func return 42\n", "main.go", "dark");
  assert.equal(goTokens[1].length, 1, "Go line comment must tokenize as a single comment token");
  assert.equal(goTokens[1][0].content, "// func return 42");

  // disposeHighlighter clears the token cache.
  disposeHighlighter();
  assert.equal(getCachedCodeTokens(sample, "greet.ts", "light"), null);

  // findMatchingLines: case-insensitive, 1-based line numbers, bounded, and empty-safe.
  const lines = ["Alpha beta", "gamma", "BETA delta", "beta epsilon"];
  assert.deepEqual(findMatchingLines(lines, ""), []);
  assert.deepEqual(findMatchingLines(lines, "beta"), [1, 3, 4]);
  assert.deepEqual(findMatchingLines(lines, "BETA", 2), [1, 3]);
});


test("html loading: sanitizeHtmlForSandbox fast path skips huge body while enforcing CSP/meta/base safety, and FilePanel resolves ~/.buzz before scanning repos", async () => {
  // 1. Verify sanitizeHtmlForSandbox head-only fast path vs full-document fallback with a stub DOMParser.
  const prevDomParser = globalThis.DOMParser;
  const parsedInputs = [];
  class FakeDomParser {
    parseFromString(html) {
      parsedInputs.push(html);
      const removed = [];
      const prepended = [];
      const hasRefresh = /http-equiv\s*=\s*["']?refresh/i.test(html);
      const hasBase = /<base\b/i.test(html);
      const lastCommentOpen = html.lastIndexOf("<!--");
      const hasUnclosedComment = lastCommentOpen !== -1 && html.indexOf("-->", lastCommentOpen + 4) === -1;
      const hasSentinel = html.includes('<body id="__bwv_sentinel"></body>') && !hasUnclosedComment;
      const makeEl = (tag) => {
        const attrs = {};
        return {
          tag,
          setAttribute(k, v) { attrs[k] = v; },
          getAttribute(k) { return attrs[k] || ""; },
          remove() { removed.push(tag); },
          toHtml() {
            const pair = Object.entries(attrs).map(([k, v]) => `${k}="${v}"`).join(" ");
            return `<${tag}${pair ? " " + pair : ""}>`;
          },
        };
      };
      const head = {
        firstChild: null,
        querySelectorAll(sel) {
          if (sel === "meta[http-equiv]" && hasRefresh) {
            const m = makeEl("meta");
            m.setAttribute("http-equiv", "refresh");
            return [m];
          }
          if (sel === "base" && hasBase) return [makeEl("base")];
          return [];
        },
        insertBefore(el) {
          prepended.push(el);
        },
        get outerHTML() {
          const clean = html
            .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh[^>]*>/gi, "")
            .replace(/<base\b[^>]*>/gi, "");
          const inner = /<head[^>]*>([\s\S]*?)<\/head>/i.exec(clean)?.[1] || "";
          const injected = prepended.map((el) => el.toHtml()).join("");
          return `<head>${injected}${inner}</head>`;
        },
      };
      const doc = {
        head,
        body: { id: hasSentinel ? "__bwv_sentinel" : "", childNodes: [] },
        documentElement: {
          cloneNode() {
            const m = /<html\b[^>]*>/i.exec(html);
            return { outerHTML: `${m ? m[0] : "<html>"}</html>` };
          },
          get outerHTML() {
            const cleanBody = /<body[\s\S]*$/i.exec(html)?.[0]
              ?.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh[^>]*>/gi, "")
              ?.replace(/<base\b[^>]*>/gi, "") || "<body></body></html>";
            return `<html>${head.outerHTML}${cleanBody}`;
          },
        },
        createElement: makeEl,
        querySelectorAll: (sel) => head.querySelectorAll(sel),
      };
      return doc;
    }
  }
  globalThis.DOMParser = FakeDomParser;
  try {
    const bigBody = `<body><main>${"<p>row</p>".repeat(9000)}</main></body></html>`;
    const cleanLarge = `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=https://evil.test"><base href="https://evil.test/"><title>Eval</title></head>${bigBody}`;
    const fastOut = sanitizeHtmlForSandbox(cleanLarge);
    assert.equal(parsedInputs.length, 1);
    assert.ok(parsedInputs[0].length < 2000, "fast path should parse only <head> + sentinel, not the large body");
    assert.ok(fastOut.startsWith('<!DOCTYPE html>\n<html lang="en"><head><meta http-equiv="Content-Security-Policy"'));
    assert.ok(!/http-equiv\s*=\s*["']?refresh/i.test(fastOut));
    assert.ok(!/<base\b/i.test(fastOut));
    assert.ok(fastOut.endsWith(bigBody));

    // When <body> contains <meta> or <base>, fast path declines and full DOMParser runs instead.
    parsedInputs.length = 0;
    const bodyMetaLarge = `<!doctype html>\n<html><head><title>Bad</title></head><body>${"<p>x</p>".repeat(9000)}<meta http-equiv="refresh" content="0;url=https://evil.test"></body></html>`;
    const fallbackOut = sanitizeHtmlForSandbox(bodyMetaLarge);
    assert.equal(parsedInputs.length, 1);
    assert.equal(parsedInputs[0].length, bodyMetaLarge.length);
    assert.ok(!/http-equiv\s*=\s*["']?refresh/i.test(fallbackOut));

    // Unclosed comment before <head> also falls back to full DOMParser.
    parsedInputs.length = 0;
    const badPrefixLarge = `<!-- unclosed <head><title>X</title></head>${bigBody}`;
    sanitizeHtmlForSandbox(badPrefixLarge);
    assert.equal(parsedInputs.length, 1);
    assert.equal(parsedInputs[0].length, badPrefixLarge.length);

    // Valid leading comment stays on the fast path; nested comment opener falls back to full DOMParser.
    parsedInputs.length = 0;
    const commentedLarge = `<!-- generated -->\n<!doctype html>\n<html><head><title>Ok</title></head>${bigBody}`;
    sanitizeHtmlForSandbox(commentedLarge);
    assert.equal(parsedInputs.length, 1);
    assert.ok(parsedInputs[0].length < 2000);

    parsedInputs.length = 0;
    const spoofedPrefixLarge = `<!<!---->--><html lang="en"><head><title>Spoof</title></head>${bigBody}`;
    sanitizeHtmlForSandbox(spoofedPrefixLarge);
    assert.equal(parsedInputs.length, 1);
    assert.equal(parsedInputs[0].length, spoofedPrefixLarge.length);
  } finally {
    if (prevDomParser === undefined) delete globalThis.DOMParser;
    else globalThis.DOMParser = prevDomParser;
  }

  // 2. Verify FilePanel checks ~/.buzz before scanning community repositories, and discoverWorkspaceRoots resolves ~/.buzz refs.
  const base = mkdtempSync(join(tmpdir(), "bwv-buzz-home-"));
  try {
    const fakeBuzz = join(base, ".buzz");
    const reportDir = join(fakeBuzz, "RESEARCH", "EVAL_2026");
    mkdirSync(reportDir, { recursive: true });
    const reportHtml = "<!doctype html><html><head><title>Report</title></head><body><h1>OK</h1></body></html>";
    writeFileSync(join(reportDir, "index.html"), reportHtml);
    const realBuzz = realpathSync(fakeBuzz);
    const git = createGitRunner(createHostSpawn());

    let repoFoldersCalled = 0;
    const resolveCalls = [];
    const host = {
      resolveDirectory: async (dir) => {
        resolveCalls.push(dir);
        const mapped = dir === "~/.buzz" ? realBuzz : dir;
        try {
          return realpathSync(mapped);
        } catch {
          return "";
        }
      },
      readFile: async (path) => new Uint8Array(readFileSync(path)),
      repositoryFolders: async () => {
        repoFoldersCalled++;
        return [];
      },
    };

    // discoverWorkspaceRoots resolves an uncached wt_ ref matching ~/.buzz.
    const buzzRef = opaqueRepoId(realBuzz);
    const discovered = await discoverWorkspaceRoots({
      host,
      git,
      folders: [],
      requestedRef: buzzRef,
      discoverWorktrees,
      findWorktreeByRef,
    });
    assert.equal(discovered.matchedRefDir, realBuzz);

    // findFileInRepos checks leading segment before deep parent so missing repos share the cached first-segment check.
    const missingRepo = join(base, "repo-no-research");
    mkdirSync(missingRepo, { recursive: true });
    const realMissingRepo = realpathSync(missingRepo);
    resolveCalls.length = 0;
    const miss = await findFileInRepos(git, [realMissingRepo], "RESEARCH/EVAL_2026/index.html", {
      host,
      exactOnly: true,
    });
    assert.equal(miss, null);
    assert.deepEqual(resolveCalls, [`${realMissingRepo}/RESEARCH`]);

    // FilePanel loads RESEARCH/EVAL_2026/index.html from ~/.buzz without calling repositoryFolders.
    let states = [];
    let stateIdx = 0;
    let refs = [];
    let refIdx = 0;
    let effects = [];
    const stubReact = {
      Fragment: Symbol("Fragment"),
      createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
      memo: (fn) => fn,
      useState: (init) => {
        const i = stateIdx++;
        if (!(i in states)) states[i] = typeof init === "function" ? init() : init;
        return [states[i], (next) => {
          states[i] = typeof next === "function" ? next(states[i]) : next;
          if (notifyState) {
            const resolve = notifyState;
            notifyState = null;
            resolve();
          }
        }];
      },
      useRef: (init) => {
        const i = refIdx++;
        if (!(i in refs)) refs[i] = { current: init };
        return refs[i];
      },
      useCallback: (fn) => fn,
      useMemo: (fn) => fn(),
      useSyncExternalStore: (_sub, get) => get(),
      useEffect: (fn) => { effects.push(fn); },
    };
    let notifyState = null;

    const FilePanel = createFilePanel(stubReact, {
      ctx: { relay: { snapshot: () => ({ viewer: "", session: null }) } },
      settingsStore: createSettingsStore(),
      repoRegistry: createRepoRegistry(),
      repoIndex: null,
      channelFolders: createChannelFolderTracker(),
      DocumentStage: () => null,
    });

    const renderPanel = () => {
      stateIdx = 0;
      refIdx = 0;
      effects = [];
      return FilePanel({
        parsed: { kind: "file", path: "RESEARCH/EVAL_2026/index.html", fileKind: "html" },
        conversation: { channelId: "ch-eval", scope: "community:test" },
        host,
        git,
        open: () => true,
      });
    };

    renderPanel();
    for (const fn of effects) fn();
    let stageProps = renderPanel().props;
    while (stageProps?.loading) {
      await new Promise((resolve) => { notifyState = resolve; });
      stageProps = renderPanel().props;
    }
    assert.equal(stageProps?.loading, false);
    assert.equal(stageProps?.error, "");
    assert.equal(Buffer.from(stageProps?.bytes || []).toString("utf8"), reportHtml);
    assert.equal(stageProps?.subtitle, ".buzz/RESEARCH/EVAL_2026/index.html");
    assert.equal(repoFoldersCalled, 0, "FilePanel should not scan all community repos when ~/.buzz matches");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("relative Markdown links resolve against displayed file directory and retain checkout ref", () => {
  const registry = createRepoRegistry(null);
  const checkoutB = "/Users/alice/Development/repo-checkout-b";
  const expectedRef = registry.refFor(checkoutB);
  const siblingResolved = resolveDocumentLink("guide.md#L25", {
    activeRepoRoot: checkoutB,
    activeRelPath: "docs/README.md",
    isAbs: false,
    repoRegistry: registry,
  });
  assert.equal(siblingResolved, buildFileTarget({ path: "docs/guide.md", ref: expectedRef, line: 25 }));
  const parentResolved = resolveDocumentLink("../src/app.js#L10-L15", {
    activeRepoRoot: checkoutB,
    activeRelPath: "docs/README.md",
    isAbs: false,
    repoRegistry: registry,
  });
  assert.equal(parentResolved, buildFileTarget({ path: "src/app.js", ref: expectedRef, line: 10, endLine: 15 }));
  assert.equal(
    resolveDocumentLink("https://example.com/docs", { activeRepoRoot: checkoutB, activeRelPath: "docs/README.md", repoRegistry: registry }),
    "https://example.com/docs",
  );
  assert.equal(
    resolveDocumentLink("../../outside.txt", { activeRepoRoot: checkoutB, activeRelPath: "docs/README.md", repoRegistry: registry }),
    "../../outside.txt",
  );
});

test("line-qualified Markdown opens in Source mode including same-file anchor navigation", () => {
  function walkNodes(node, visit) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) walkNodes(child, visit);
      return;
    }
    visit(node);
    if (node.children) walkNodes(node.children, visit);
  }
  const states = [];
  const effects = [];
  let cursor = 0;
  const fakeReact = {
    Fragment: Symbol("Fragment"),
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (init) => {
      const idx = cursor++;
      if (!(idx in states)) states[idx] = typeof init === "function" ? init() : init;
      return [states[idx], (next) => { states[idx] = typeof next === "function" ? next(states[idx]) : next; }];
    },
    useRef: (init) => {
      const idx = cursor++;
      if (!(idx in states)) states[idx] = { current: init };
      return states[idx];
    },
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useEffect: (fn) => effects.push(fn),
    useSyncExternalStore: (_sub, get) => get(),
    memo: (c) => c,
  };
  const DocumentStage = createDocumentStage(fakeReact, {
    ctx: { conversation: { ui: { Markdown: function HostMarkdown() { return null; } } } },
    composerBridge: createComposerBridge(),
  });
  const mdBytes = new TextEncoder().encode("# Title\n\nLine 3\n");
  const baseProps = {
    title: "README.md",
    fileName: "README.md",
    fileKind: "markdown",
    bytes: mdBytes,
    commentKey: "file:/repo|README.md",
    conversation: { scope: "s", channelId: "c", threadRootId: "" },
    host: null,
  };
  // Initial render without anchorLine -> Preview (HostMarkdown).
  cursor = 0;
  effects.length = 0;
  let tree = DocumentStage(baseProps);
  let sawMarkdown = false;
  let sawCode = false;
  walkNodes(tree, (el) => {
    if (el.type?.name === "HostMarkdown") sawMarkdown = true;
    if (el.type?.name === "CodeViewInner") sawCode = true;
  });
  assert.equal(sawMarkdown, true);
  assert.equal(sawCode, false);
  // Navigate to same file with anchorLine: 3 -> switches to Source (CodeView).
  cursor = 0;
  effects.length = 0;
  DocumentStage({ ...baseProps, anchorLine: 3 });
  for (const eff of effects) eff();
  cursor = 0;
  tree = DocumentStage({ ...baseProps, anchorLine: 3 });
  sawMarkdown = false;
  sawCode = false;
  walkNodes(tree, (el) => {
    if (el.type?.name === "HostMarkdown") sawMarkdown = true;
    if (el.type?.name === "CodeViewInner") sawCode = true;
  });
  assert.equal(sawMarkdown, false);
  assert.equal(sawCode, true);
});

test("PdfViewer keeps canvas mounted while displaying a page error", () => {
  function walkNodes(node, visit) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) walkNodes(child, visit);
      return;
    }
    visit(node);
    if (node.children) walkNodes(node.children, visit);
  }
  const stateVals = [
    { numPages: 2 }, // doc
    1, // pageNum
    "1", // pageInput
    2, // numPages
    1.25, // scale
    { pageNum: 0, text: "", ready: false }, // textState
    false, // showText
    "Corrupt page 1", // error
    false, // loading
  ];
  let idx = 0;
  const stubReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: () => [stateVals[idx++], () => {}],
    useRef: (init) => ({ current: init }),
    useEffect: () => {},
  };
  const PdfViewer = createPdfViewer(stubReact);
  const tree = PdfViewer({ bytes: new Uint8Array([1, 2, 3]), fileName: "doc.pdf" });
  let sawError = false;
  let sawCanvas = false;
  walkNodes(tree, (el) => {
    if (el.props?.className === "bwv-error") sawError = true;
    if (el.type === "canvas") sawCanvas = true;
  });
  assert.equal(sawError, true);
  assert.equal(sawCanvas, true);
});
