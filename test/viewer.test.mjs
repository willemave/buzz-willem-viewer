import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  browserDestination,
  buildAttachmentTarget,
  buildBrowserTarget,
  buildCommitTarget,
  buildDiffTarget,
  buildFileTarget,
  countPatchFiles,
  isPathInsideRoot,
  opaqueRepoId,
  parseViewerTarget,
  resolveBacktickTarget,
  resolveInsideRoot,
  splitPatchByFile,
  stripLineAnchor,
  summarizePatchFiles,
} from "../src/targets.js";
import { parseTrailingLineRef } from "../src/inline-links.js";
import { parseGitHubCommitResponse } from "../src/commit.js";
import { parseGitHubRemote, createRepoIndex } from "../src/repo-index.js";
import { parseTarEntries, parseZipEntries } from "../src/archive.js";
import { createCommentStrip } from "../src/ui/CommentStrip.js";
import { createPatchQueue } from "../src/patch-queue.js";
import { parseKvEntries } from "../src/ui/RichViews.js";
import { parseCsvDetailed, parseJsonContent, stripJsonComments } from "../src/ui/StructuredViews.js";
import { createGitRunner, discoverChannelRoots, listDiffFiles } from "../src/git.js";
import {
  createComposerBridge,
  createRepoRegistry,
  formatCommentBlock,
} from "../src/composer-bridge.js";
import { createSettingsStore, normalizeSettings, SETTINGS_KEY } from "../src/settings.js";
import { clearAllCommentStores, commentStore, conversationCommentKey } from "../src/ui/comments.js";
import { createBrowserPanel } from "../src/ui/BrowserPanel.js";
import manifest from "../manifest.json" with { type: "json" };
import { createHostSpawn } from "./host-spawn.mjs";

test("process declarations fit the Buzz desktop installer limits", () => {
  for (const { id, args } of manifest.host.processes) {
    assert.ok(args.length <= 16, id);
    for (const arg of args) {
      assert.ok(Buffer.byteLength(arg) <= 1024 && !arg.includes("\0"), id);
    }
  }
});

test("grouped permissions reject unsupported operations and mismatched open targets", async () => {
  const spawn = createHostSpawn();
  const folder = mkdtempSync(join(tmpdir(), "viewer-grants-"));
  try {
    const file = join(folder, "report.txt");
    writeFileSync(file, "fixture");
    for (const [grant, args] of [
      ["git-read", ["-C", folder, "init"]],
      ["git-read", ["-C", folder, "ls-files", "--stage"]],
      ["git-read", ["-C", folder, "show", "--version"]],
      ["git-read", ["-C", folder, "show", "HEAD~1"]],
      ["open-local", ["file", folder]],
      ["open-local", ["folder", file]],
      ["open-local", ["other", file]],
      ["github-reference", ["commit", "../evil", "50005de88"]],
      ["github-reference", ["commit", "acme/..", "50005de88"]],
      ["github-reference", ["commit", "acme/tools", "50005de88?foo=1"]],
      ["github-reference", ["commit", "acme/tools", "50005"]],
      ["github-reference", ["delete", "acme/tools", "50005de88"]],
    ]) {
      const child = await spawn(grant, { args });
      assert.ok([64, 65].includes(await child.exited), `Expected rejection for ${grant} ${args.join(" ")}`);
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test("composer-bridge: strictly enforces session scope and thread isolation, strips credentials", async () => {
  const bridge = createComposerBridge();
  const calls = [];
  bridge.register("scope-a", "chan-1", "", {
    disabled: false,
    insertText: (text) => {
      calls.push(["channel", text]);
      return true;
    },
    focus: () => calls.push(["focus-channel"]),
  });
  const offThread1 = bridge.register("scope-a", "chan-1", "root-1", {
    disabled: false,
    insertText: (text) => {
      calls.push(["thread-1", text]);
      return true;
    },
    focus: () => calls.push(["focus-thread-1"]),
  });

  const block = formatCommentBlock({
    kind: "browser",
    title: "[Docs] Guide",
    url: "https://alice:secret@diffs.com/docs",
    quote: "Line A\nLine B",
    note: "Can we check this?",
  });
  assert.ok(!block.includes("secret"));
  assert.match(block, /\*\*Comment on \[Docs Guide\]\(https:\/\/diffs\.com\/docs\)\*\*/);
  assert.match(block, /> Line A\n> Line B/);

  // Missing scope must NEVER cross into another session's composer.
  let copied = "";
  const noScope = await bridge.deliver({
    channelId: "chan-1",
    threadRootId: "root-1",
    text: block,
    host: { writeClipboardText: async (t) => (copied = t) },
  });
  assert.equal(noScope.mode, "clipboard");
  assert.equal(copied, block);

  // Exact (scope, channel, thread) delivers to thread-1.
  const exact = await bridge.deliver({
    scope: "scope-a",
    channelId: "chan-1",
    threadRootId: "root-1",
    text: block,
  });
  assert.equal(exact.mode, "composer");
  assert.equal(exact.destination, "thread");
  assert.equal(calls[0][0], "thread-1");

  // Closing the ONLY thread composer MUST NOT fall back into the channel composer,
  // even after 505 additional threads mount and close in the same session.
  offThread1();
  for (let i = 0; i < 505; i++) {
    const offOther = bridge.register("scope-a", "chan-1", `other-thread-${i}`, {
      disabled: false,
      insertText: () => true,
      focus: () => {},
    });
    offOther();
  }
  const closedOnlyThread = await bridge.deliver({
    scope: "scope-a",
    channelId: "chan-1",
    threadRootId: "root-1",
    text: block,
    host: { writeClipboardText: async (t) => (copied = t) },
  });
  assert.equal(closedOnlyThread.mode, "clipboard");

  // An unseen/unconfirmed threadRootId MUST NOT fall back to the channel composer (clipboard instead).
  const unseenThreadLink = await bridge.deliver({
    scope: "scope-a",
    channelId: "chan-1",
    threadRootId: "never-mounted-thread-id",
    text: block,
    host: { writeClipboardText: async (t) => (copied = t) },
  });
  assert.equal(unseenThreadLink.mode, "clipboard");

  // A positively observed top-level channel/Solo message (no thread replies) routes to the active channel draft.
  bridge.observeMessage({
    scope: "scope-a",
    channelId: "chan-1",
    message: { id: "top-level-message-id", replyCount: 0 },
  });
  const topLevelMessageLink = await bridge.deliver({
    scope: "scope-a",
    channelId: "chan-1",
    threadRootId: "top-level-message-id",
    text: block,
    host: { writeClipboardText: async (t) => (copied = t) },
  });
  assert.equal(topLevelMessageLink.mode, "composer");
  assert.equal(topLevelMessageLink.destination, "channel");

  // Explicit thread context never falls back to the channel composer even for an observed message ID.
  const explicitThreadUnmounted = await bridge.deliver({
    scope: "scope-a",
    channelId: "chan-1",
    threadRootId: "top-level-message-id",
    explicitThread: true,
    text: block,
    host: { writeClipboardText: async (t) => (copied = t) },
  });
  assert.equal(explicitThreadUnmounted.mode, "clipboard");

  // Once a top-level message gains thread replies, it stops falling back to the channel composer.
  bridge.observeMessage({
    scope: "scope-a",
    channelId: "chan-1",
    message: { id: "top-level-message-id", replyCount: 1 },
  });
  const becameThread = await bridge.deliver({
    scope: "scope-a",
    channelId: "chan-1",
    threadRootId: "top-level-message-id",
    text: block,
    host: { writeClipboardText: async (t) => (copied = t) },
  });
  assert.equal(becameThread.mode, "clipboard");

  // Confirmed top-level channel destination (empty threadRootId) reaches channel draft.
  const topLevel = await bridge.deliver({
    scope: "scope-a",
    channelId: "chan-1",
    threadRootId: "",
    text: block,
  });
  assert.equal(topLevel.mode, "composer");
  assert.equal(topLevel.destination, "channel");

  // File target with opaque ref never leaks absolute paths.
  const fileUrl = buildFileTarget({ path: "src/app.ts", ref: opaqueRepoId("/Users/example/repo"), line: 10 });
  assert.ok(!fileUrl.includes("/Users/example"));
  assert.equal(parseViewerTarget(fileUrl).ref, opaqueRepoId("/Users/example/repo"));

  // Different scope never matches scope-a.
  const wrongScope = await bridge.deliver({
    scope: "scope-b",
    channelId: "chan-1",
    text: block,
    host: { writeClipboardText: async (t) => (copied = t) },
  });
  assert.equal(wrongScope.mode, "clipboard");
});

test("viewer restores saved preferences and resolves existing opaque links", () => {
  const dir = "/Users/example/Development/repo";
  const ref = opaqueRepoId(dir);
  const saved = new Map([
    ["buzz-willem-viewer.settings.v1", JSON.stringify({ defaultDiffStyle: "split", approvedRoots: [dir] })],
    ["buzz-willem-viewer.repo-refs.v1", JSON.stringify({ [ref]: dir })],
  ]);
  const storage = {
    getItem: (key) => saved.get(key) ?? null,
    setItem: (key, value) => saved.set(key, value),
  };
  const settings = createSettingsStore(storage);
  assert.equal("approvedRoots" in settings.snapshot(), false);
  assert.equal(settings.snapshot().defaultDiffStyle, "split");
  settings.update({ defaultDiffStyle: "unified" });
  assert.equal(createSettingsStore(storage).snapshot().defaultDiffStyle, "unified");
  assert.equal(createRepoRegistry(storage).lookup(ref), dir);
});

test("settings: persists, normalizes, and resets defaults", () => {
  const backing = new Map();
  const storage = {
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => backing.set(k, v),
  };
  const store = createSettingsStore(storage);
  assert.equal(store.snapshot().openWebLinksInViewer, true);
  assert.deepEqual(store.snapshot().systemBrowserHosts, []);
  store.update({ systemBrowserHosts: [" *.EXAMPLE.com. ", "internal.test", "internal.test", ""] });
  const hosts = createSettingsStore(storage).snapshot().systemBrowserHosts;
  assert.deepEqual(hosts, ["*.example.com", "internal.test"]);
  assert.equal(browserDestination("https://www.example.com./page#section", hosts), "system");
  assert.equal(browserDestination("https://example.com", hosts), "viewer");
  assert.equal(browserDestination("https://notexample.com", hosts), "viewer");
  store.update({ systemBrowserHosts: ["*.münich.example"] });
  assert.equal(browserDestination("https://www.münich.example/page", store.snapshot().systemBrowserHosts), "system");
  assert.equal(browserDestination("https://internal.test", hosts), "system");
  assert.equal(browserDestination("https://user:pass@internal.test", hosts), null);
  assert.equal(browserDestination("file://internal.test/path", hosts), null);
  store.update({ systemBrowserHosts: [] });
  assert.deepEqual(createSettingsStore(storage).snapshot().systemBrowserHosts, []);
  store.update({
    openWebLinksInViewer: false,
    defaultDiffStyle: "split",
    wrapDiffLines: true,
    extraRoots: ["  ~/repo  ", ""],
  });
  assert.equal(store.snapshot().openWebLinksInViewer, false);
  assert.equal(store.snapshot().defaultDiffStyle, "split");
  assert.equal(store.snapshot().wrapDiffLines, true);
  assert.equal(createSettingsStore(storage).snapshot().wrapDiffLines, true);
  assert.deepEqual(store.snapshot().extraRoots, ["~/repo"]);
  store.reset();
  assert.deepEqual(store.snapshot().systemBrowserHosts, []);
  assert.equal(store.snapshot().openWebLinksInViewer, true);
  assert.equal(store.snapshot().defaultDiffStyle, "auto");
  assert.equal(store.snapshot().wrapDiffLines, false);
});

test("overhaul: security fixes, root containment, and anchor/inline-link matching", () => {
  // formatCommentBlock strips URL credentials for file/diff kinds too.
  const block = formatCommentBlock({
    kind: "file",
    filePath: "secret.ts",
    url: "https://alice:topsecret@example.test/secret.ts",
    note: "check this",
  });
  assert.ok(!block.includes("topsecret"), "credential must be stripped from file comment block");
  assert.ok(block.includes("https://example.test/secret.ts"));

  // Root `/` containment and joining.
  assert.equal(isPathInsideRoot("/", "/"), true);
  assert.equal(isPathInsideRoot("/etc/hosts", "/"), true);
  assert.equal(resolveInsideRoot("/", "etc/hosts"), "/etc/hosts");

  // Extended line anchors and trailing `(line N)` references.
  assert.deepEqual(stripLineAnchor("src/app.ts:L10-L24"), { path: "src/app.ts", line: 10, endLine: 24 });
  assert.deepEqual(stripLineAnchor("src/app.ts:42:10-48:2"), { path: "src/app.ts", line: 42, endLine: 48 });
  assert.deepEqual(stripLineAnchor("src/app.ts#L42C5-L55C10"), { path: "src/app.ts", line: 42, endLine: 55 });
  assert.deepEqual(stripLineAnchor("src/app.ts:10–20"), { path: "src/app.ts", line: 10, endLine: 20 });
  assert.deepEqual(stripLineAnchor("src/app.ts (line 42)"), { path: "src/app.ts", line: 42, endLine: undefined });
  assert.deepEqual(parseTrailingLineRef(" (lines 12-18) here"), { line: 12, endLine: 18 });

  // False-positive rejections for code idioms, numeric ratios, slash pairs, and branch prefixes.
  for (const reject of [
    "console.log",
    "process.env",
    "res.json",
    "docs.rs",
    "next.js",
    "2026/04",
    "yes/no",
    "read/write",
    "ui/ux",
    "public/private",
    "build/deploy",
    "w/",
    "e.g./",
    "12/",
    "feat/foo#12",
  ]) {
    assert.equal(resolveBacktickTarget(reject), null, `expected ${reject} to stay plain code`);
  }

  // Known extensionless basenames, full GitHub PR/commit refs, trailing line refs, and repo-index PR #N.
  assert.equal(resolveBacktickTarget("Makefile")?.kind, "file");
  assert.equal(resolveBacktickTarget(".gitignore")?.kind, "file");
  assert.equal(
    resolveBacktickTarget("src/app.ts", { afterText: " (line 42)" })?.parsed?.line,
    42,
  );
  assert.equal(
    resolveBacktickTarget("acme/demo-repo/pull/12")?.target,
    "https://github.com/acme/demo-repo/pull/12",
  );
  const mockIndex = {
    hasFile: (p) => p === "src/index.js",
    isLocalBranch: () => false,
    primaryGitHubRepo: "acme/demo-repo",
  };
  assert.equal(
    resolveBacktickTarget("PR #42", { repoIndex: mockIndex })?.target,
    "https://github.com/acme/demo-repo/pull/42",
  );
  assert.equal(resolveBacktickTarget("PR #42"), null);
  // Unknown bare filename rejected when repo index is ready and doesn't contain it.
  assert.equal(resolveBacktickTarget("nonexistent.ts", { repoIndex: mockIndex }), null);
});

test("overhaul: patch SQL split, JSONC/JSONL, CSV quoting, KV, ZIP, GitHub remote, PatchQueue, settings ref stability", async () => {
  // SQL `-- ` comment deletion must not split a unified diff into a bogus second file.
  const sqlPatch = [
    "diff --git a/query.sql b/query.sql",
    "--- a/query.sql",
    "+++ b/query.sql",
    "@@ -1,3 +1,2 @@",
    "--- old sql comment",
    " SELECT 1;",
    "+SELECT 2;",
  ].join("\n");
  const split = splitPatchByFile(sqlPatch);
  assert.equal(split.length, 1);
  assert.equal(split[0].path, "query.sql");

  // Duplicate file sections in a multi-block chat diff merge stats instead of producing duplicate keys.
  const dupPatch = [
    "diff --git a/a.js b/a.js",
    "--- a/a.js",
    "+++ b/a.js",
    "@@ -1 +1 @@",
    "-one",
    "+two",
    "diff --git a/a.js b/a.js",
    "--- a/a.js",
    "+++ b/a.js",
    "@@ -5 +5 @@",
    "-old",
    "+new",
  ].join("\n");
  const summary = summarizePatchFiles(dupPatch);
  assert.equal(summary.length, 1);
  assert.equal(summary[0].additions, 2);
  assert.equal(summary[0].deletions, 2);

  // JSONC comments and trailing commas + tolerant JSONL with malformed lines.
  const jsonc = parseJsonContent('{ // comment\n  "url": "https://a.test/x",\n  /* block */ "ok": true,\n}', "tsconfig.json");
  assert.equal(jsonc.ok, true);
  assert.equal(jsonc.format, "json");
  assert.equal(jsonc.data.url, "https://a.test/x");
  assert.equal(stripJsonComments('"http://x" // tail'), '"http://x" ');

  const mixedJsonl = parseJsonContent('{"a":1}\nnot json\n{"a":2}\n', "events.jsonl");
  assert.equal(mixedJsonl.ok, true);
  assert.equal(mixedJsonl.format, "jsonl");
  assert.equal(mixedJsonl.data.length, 3);
  assert.deepEqual(mixedJsonl.data[1], { _raw: "not json" });

  // CSV mid-cell quotes and row truncation reporting.
  const csv = parseCsvDetailed('name,note\nfoo,bar"baz\n"a,b","say ""hi"""\n', ",");
  assert.deepEqual(csv.rows[0], ["name", "note"]);
  assert.deepEqual(csv.rows[1], ["foo", 'bar"baz']);
  assert.deepEqual(csv.rows[2], ["a,b", 'say "hi"']);
  assert.equal(csv.truncated, false);

  // KV (.env / .ini) parser.
  const kv = parseKvEntries("# comment\nexport API_KEY=\"secret123\"\nPORT=8080\n[server]\nhost = localhost\n", ".env");
  assert.equal(kv.length, 3);
  assert.deepEqual(kv[0], { line: 2, section: "", key: "API_KEY", value: "secret123" });
  assert.deepEqual(kv[2], { line: 5, section: "server", key: "host", value: "localhost" });

  // GitHub remote parsing.
  assert.equal(parseGitHubRemote("git@github.com:acme/demo-repo.git"), "acme/demo-repo");
  assert.equal(parseGitHubRemote("https://github.com/acme/demo-repo.git"), "acme/demo-repo");
  assert.equal(parseGitHubRemote("ssh://git@github.com/acme/demo-repo"), "acme/demo-repo");
  assert.equal(parseGitHubRemote("https://gitlab.com/org/repo.git"), "");

  // Minimal stored (method 0) ZIP parser verification.
  const nameBytes = Buffer.from("hello.txt", "utf8");
  const dataBytes = Buffer.from("hi archive", "utf8");
  const localHdr = Buffer.alloc(30 + nameBytes.length);
  localHdr.writeUInt32LE(0x04034b50, 0);
  localHdr.writeUInt16LE(20, 4);
  localHdr.writeUInt16LE(0, 8); // stored
  localHdr.writeUInt32LE(dataBytes.length, 18);
  localHdr.writeUInt32LE(dataBytes.length, 22);
  localHdr.writeUInt16LE(nameBytes.length, 26);
  nameBytes.copy(localHdr, 30);
  const cdOffset = localHdr.length + dataBytes.length;
  const cdHdr = Buffer.alloc(46 + nameBytes.length);
  cdHdr.writeUInt32LE(0x02014b50, 0);
  cdHdr.writeUInt16LE(20, 4);
  cdHdr.writeUInt16LE(20, 6);
  cdHdr.writeUInt16LE(0, 10);
  cdHdr.writeUInt32LE(dataBytes.length, 20);
  cdHdr.writeUInt32LE(dataBytes.length, 24);
  cdHdr.writeUInt16LE(nameBytes.length, 28);
  cdHdr.writeUInt32LE(0, 42);
  nameBytes.copy(cdHdr, 46);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdHdr.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  const zipBuf = Buffer.concat([localHdr, dataBytes, cdHdr, eocd]);
  const entries = parseZipEntries(new Uint8Array(zipBuf));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].name, "hello.txt");
  assert.equal(Buffer.from(await entries[0].loadBytes()).toString("utf8"), "hi archive");

  // PatchQueue aborts in-flight work on cancel/reset.
  let aborted = false;
  const states = [];
  const queue = createPatchQueue({
    loadPatch: async (_git, _host, _cmp, _file, { signal }) =>
      new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          resolve({ patch: "", binary: false, truncated: false });
        });
      }),
    onState: (path, st) => states.push([path, st]),
  });
  queue.setRuntime(() => Promise.resolve(""), null);
  queue.reset({ dir: "/tmp/repo", mode: "working", refArgs: [] });
  queue.request({ path: "a.js" });
  queue.cancel(["a.js"]);
  assert.equal(aborted, true);
  assert.equal(states[0][0], "a.js");
  assert.equal(states[0][1].kind, "loading");

  // Settings store keeps unchanged extraRoots array references across unrelated updates.
  const store = createSettingsStore({
    getItem: () => JSON.stringify({ extraRoots: ["/tmp/a"] }),
    setItem: () => {},
  });
  const snap1 = store.snapshot();
  store.update({ showChatDiffCards: false });
  const snap2 = store.snapshot();
  assert.equal(snap2.extraRoots, snap1.extraRoots);

  // Crafted TAR with negative octal size and PAX header must terminate cleanly without hanging.
  const badTar = new Uint8Array(1024);
  badTar.set(Buffer.from("pax.header", "utf8"), 0);
  badTar.set(Buffer.from("-1000\0", "utf8"), 124);
  badTar[156] = "x".charCodeAt(0);
  const tarEntries = await parseTarEntries(badTar);
  assert.deepEqual(tarEntries, []);

  // Trailing (line N) after viewer://file?...&ref=... preserves viewer:// and ref.
  const viewerRefHit = resolveBacktickTarget("viewer://file?path=src%2Findex.js&ref=wt_abc123", {
    afterText: " (line 42)",
  });
  assert.equal(viewerRefHit?.target, "viewer://file?path=src%2Findex.js&ref=wt_abc123&line=42");

  // repoIndex.warm refuses to spawn git in folders outside Canvas, extraRoots, and Buzz repositories.
  let gitCalled = 0;
  const idx = createRepoIndex();
  const warmRes = await idx.warm({
    channelId: "ch1",
    ctx: {},
    git: async () => {
      gitCalled++;
      return "";
    },
    host: { resolveDirectory: async (d) => d },
    extraRoots: [],
    repoRegistry: { dirs: () => ["/tmp/untrusted"] },
  });
  assert.equal(warmRes, null);
  assert.equal(gitCalled, 0);

  // CommentStrip renders cleanly with createComposerBridge (uses destinationKind, not missing describe).
  const stubReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (init) => [typeof init === "function" ? init() : init, () => {}],
    useRef: (init) => ({ current: init }),
    useEffect: () => {},
    useSyncExternalStore: (_sub, get) => get(),
  };
  const CommentStrip = createCommentStrip(stubReact);
  const stripTree = CommentStrip({
    url: "https://example.test",
    scope: "s",
    channelId: "c",
    threadRootId: "",
    composerBridge: createComposerBridge(),
    host: null,
  });
  assert.ok(stripTree && stripTree.props.className === "bwv-comment-dock");
});


test("draft comment stores are scoped per (scope, channelId, threadRootId)", () => {
  clearAllCommentStores();
  const keyChanA = conversationCommentKey({ scope: "s1", channelId: "ch-a", threadRootId: "" }, "file:/repo|README.md");
  const keyChanB = conversationCommentKey({ scope: "s1", channelId: "ch-b", threadRootId: "" }, "file:/repo|README.md");
  const keyThread = conversationCommentKey({ scope: "s1", channelId: "ch-a", threadRootId: "t1" }, "file:/repo|README.md");
  commentStore(keyChanA).add({ kind: "lines", lines: [1, 1] });
  assert.equal(commentStore(keyChanA).snapshot().comments.length, 1);
  assert.equal(commentStore(keyChanB).snapshot().comments.length, 0);
  assert.equal(commentStore(keyThread).snapshot().comments.length, 0);
  clearAllCommentStores();
});

test("BrowserPanel labels embedded actions as targeting the original link", () => {
  function walkNodes(node, visit) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) walkNodes(child, visit);
      return;
    }
    visit(node);
    if (node.children) walkNodes(node.children, visit);
  }
  const stubReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (init) => [typeof init === "function" ? init() : init, () => {}],
    useRef: (init) => ({ current: init }),
    useMemo: (fn) => fn(),
    useEffect: () => {},
    useSyncExternalStore: (_sub, get) => get(),
  };
  const BrowserPanel = createBrowserPanel(stubReact, {
    composerBridge: createComposerBridge(),
    settingsStore: createSettingsStore(null),
  });
  const tree = BrowserPanel({
    parsed: { kind: "browser", url: "https://example.com/start" },
    conversation: { scope: "s", channelId: "c", threadRootId: "" },
    browser: { available: true, View: () => null },
    host: null,
  });
  let stripProps = null;
  walkNodes(tree, (el) => {
    if (typeof el.type === "function" && el.type.name === "CommentStrip") stripProps = el.props;
  });
  assert.equal(stripProps?.actionLabel, "Comment on original link");
  const openLinkText = stripProps?.extraActions?.children?.filter((c) => typeof c === "string").join("");
  assert.equal(openLinkText, "Open original link");
});

test("hideTestFiles setting defaults to false and persists cleanly", () => {
  const map = new Map();
  const storage = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, v),
  };
  const store = createSettingsStore(storage);
  assert.equal(store.snapshot().hideTestFiles, false);
  store.update({ hideTestFiles: true });
  assert.equal(store.snapshot().hideTestFiles, true);

  const reloaded = createSettingsStore(storage);
  assert.equal(reloaded.snapshot().hideTestFiles, true);
  assert.equal(normalizeSettings({ hideTestFiles: "yes" }).hideTestFiles, false);

  assert.equal(store.snapshot().diffRailWidth, 220);
  assert.equal(store.snapshot().diffRailCollapsed, false);
  store.update({ diffRailWidth: 340, diffRailCollapsed: true });
  assert.equal(createSettingsStore(storage).snapshot().diffRailWidth, 340);
  assert.equal(createSettingsStore(storage).snapshot().diffRailCollapsed, true);
  assert.equal(normalizeSettings({ diffRailWidth: 50 }).diffRailWidth, 140);
  assert.equal(normalizeSettings({ diffRailWidth: 900 }).diffRailWidth, 520);
  assert.equal(normalizeSettings({ diffRailWidth: "wide" }).diffRailWidth, 220);
});
