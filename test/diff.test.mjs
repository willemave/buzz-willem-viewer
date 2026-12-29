import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { splitPatchByFile, summarizePatchFiles } from "../src/targets.js";
import { createPatchQueue } from "../src/patch-queue.js";
import { createGitRunner, listDiffFiles } from "../src/git.js";
import { createComposerBridge } from "../src/composer-bridge.js";
import { createSettingsStore } from "../src/settings.js";
import { findDiffLineElement } from "../src/pierre.js";
import { isTestDiffFile, isTestFilePath } from "../src/test-files.js";
import { isImmutableComparison, resolveWorktreeSelector } from "../src/ui/DiffPanel.js";
import { createDiffWorkspace } from "../src/ui/DiffWorkspace.js";
import { VIEWER_CSS } from "../src/ui/styles.js";
import { createHostSpawn } from "./host-spawn.mjs";

test("diff-panel: caches only immutable commit ranges and resolves ?repo=branch selectors", () => {
  const shaA = "a".repeat(40);
  const shaB = "b".repeat(40);
  assert.equal(isImmutableComparison({ dir: "/repo", refArgs: [`${shaA}...${shaB}`] }), true);
  assert.equal(isImmutableComparison({ dir: "/repo", refArgs: [`${shaA}..${shaB}`] }), true);
  assert.equal(isImmutableComparison({ dir: "/repo", refArgs: [shaA] }), false);
  assert.equal(isImmutableComparison({ dir: "/repo", refArgs: ["--cached"] }), false);
  assert.equal(isImmutableComparison({ dir: "/repo", refArgs: [] }), false);

  const wts = [
    { dir: "/repos/app", name: "app", branch: "main", label: "app (main)" },
    { dir: "/repos/app-topic", name: "app-topic", branch: "topic", label: "app-topic (topic)" },
  ];
  assert.equal(resolveWorktreeSelector("topic", wts), "/repos/app-topic");
  assert.equal(resolveWorktreeSelector("app", wts), "/repos/app");
  assert.equal(resolveWorktreeSelector("/repos/app-topic", wts), "/repos/app-topic");
  assert.equal(resolveWorktreeSelector("missing", wts), "");
});

test("diff-workspace: shows all changed files expanded by default with per-file and bulk expand/collapse", () => {
  // Minimal stateful React stub to exercise DiffWorkspace render & state transitions in Node.
  const states = [];
  let cursor = 0;
  const mockReact = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    Fragment: Symbol("Fragment"),
    memo: (fn) => fn,
    useState: (init) => {
      const idx = cursor++;
      if (!(idx in states)) states[idx] = typeof init === "function" ? init() : init;
      return [
        states[idx],
        (val) => {
          states[idx] = typeof val === "function" ? val(states[idx]) : val;
        },
      ];
    },
    useEffect: () => {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useRef: (init) => {
      const idx = cursor++;
      if (!(idx in states)) states[idx] = { current: init };
      return states[idx];
    },
    useSyncExternalStore: (_sub, get) => get(),
  };

  const DiffWorkspace = createDiffWorkspace(mockReact, {});
  const files = [
    { path: "src/a.js", status: "modified", additions: 3, deletions: 1, binary: false },
    { path: "src/b.js", status: "added", additions: 5, deletions: 0, binary: false },
  ];
  const patchesByPath = new Map([
    ["src/a.js", { kind: "ready", patch: "--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-old\n+new\n" }],
    ["src/b.js", { kind: "ready", patch: "--- /dev/null\n+++ b/src/b.js\n@@ -0,0 +1 @@\n+added\n" }],
  ]);

  const walk = (node, visit) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, visit);
      return;
    }
    visit(node);
    if (node.children) walk(node.children, visit);
  };

  const cancelledBatches = [];
  const requestedPatches = [];

  const renderTree = () => {
    cursor = 0;
    const tree = DiffWorkspace({
      headerControls: null,
      shareableLink: "viewer://diff?ref=wt_test&file=src%2Fa.js",
      linkForFile: (filePath) => `viewer://diff?ref=wt_test&file=${encodeURIComponent(filePath)}`,
      commentScope: "test-scope",
      compareLabel: "Working tree",
      files,
      activeFile: "src/a.js",
      onSelectFile: () => {},
      loadingFiles: false,
      bodyOverride: null,
      patchesByPath,
      onRequestPatch: (file, opts) => requestedPatches.push({ path: file.path, opts }),
      onCancelPatches: (paths) => cancelledBatches.push(paths),
      defaultDiffStyle: "unified",
      conversation: { scope: "s", channelId: "c", threadRootId: "" },
      composerBridge: createComposerBridge(),
      host: null,
    });
    const sections = [];
    const buttons = new Map();
    walk(tree, (el) => {
      if (typeof el.type === "function" && el.props?.file) {
        sections.push(el.props);
      }
      if (el.type === "button") {
        const label = el.children.filter((c) => typeof c === "string").join("");
        if (label) buttons.set(label, el.props);
      }
    });
    return { sections, buttons };
  };

  // Default: all files shown in main view and expanded.
  let view = renderTree();
  assert.equal(view.sections.length, 2);
  assert.equal(view.sections[0].collapsed, false);
  assert.equal(view.sections[1].collapsed, false);
  assert.equal(view.buttons.get("Expand all")?.disabled, true);
  assert.equal(view.buttons.get("Collapse all")?.disabled, false);

  // Collapse all collapses every file section and cancels queued patches.
  view.buttons.get("Collapse all").onClick();
  view = renderTree();
  assert.equal(view.sections[0].collapsed, true);
  assert.equal(view.sections[1].collapsed, true);
  assert.equal(view.buttons.get("Expand all")?.disabled, false);
  assert.equal(view.buttons.get("Collapse all")?.disabled, true);
  assert.deepEqual(cancelledBatches.at(-1), ["src/a.js", "src/b.js"]);

  // Toggling a single file expands only that file.
  view.sections[1].onToggle("src/b.js");
  view = renderTree();
  assert.equal(view.sections[0].collapsed, true);
  assert.equal(view.sections[1].collapsed, false);
  assert.equal(view.buttons.get("Expand all")?.disabled, false);
  assert.equal(view.buttons.get("Collapse all")?.disabled, false);

  // Expand all restores every file section.
  view.buttons.get("Expand all").onClick();
  view = renderTree();
  assert.equal(view.sections[0].collapsed, false);
  assert.equal(view.sections[1].collapsed, false);
  assert.equal(view.buttons.get("Expand all")?.disabled, true);

  // Wrap toggle switches overflow between scroll and wrap across all diff sections.
  assert.equal(view.buttons.get("Wrap")?.["aria-pressed"], false);
  assert.equal(view.sections[0].overflow, "scroll");
  assert.equal(view.sections[1].overflow, "scroll");
  view.buttons.get("Wrap").onClick();
  view = renderTree();
  assert.equal(view.buttons.get("Wrap")?.["aria-pressed"], true);
  assert.equal(view.sections[0].overflow, "wrap");
  assert.equal(view.sections[1].overflow, "wrap");
  view.buttons.get("Wrap").onClick();
  view = renderTree();
  assert.equal(view.buttons.get("Wrap")?.["aria-pressed"], false);
  assert.equal(view.sections[0].overflow, "scroll");

  // Controlled wrap state forwards changes to the settings store callback.
  const store = createSettingsStore({ getItem: () => null, setItem: () => {} });
  const renderControlled = () => {
    cursor = 0;
    const tree = DiffWorkspace({
      headerControls: null,
      shareableLink: "viewer://diff?ref=wt_test&file=src%2Fa.js",
      commentScope: "test-scope",
      compareLabel: "Working tree",
      files,
      activeFile: "src/a.js",
      onSelectFile: () => {},
      loadingFiles: false,
      bodyOverride: null,
      patchesByPath,
      defaultDiffStyle: "split",
      wrapDiffLines: store.snapshot().wrapDiffLines,
      onWrapDiffLinesChange: (next) => store.update({ wrapDiffLines: next }),
      conversation: { scope: "s", channelId: "c", threadRootId: "" },
      composerBridge: createComposerBridge(),
      host: null,
    });
    const sections = [];
    const buttons = new Map();
    walk(tree, (el) => {
      if (typeof el.type === "function" && el.props?.file) sections.push(el.props);
      if (el.type === "button") {
        const label = el.children.filter((c) => typeof c === "string").join("");
        if (label) buttons.set(label, el.props);
      }
    });
    return { sections, buttons };
  };
  let controlled = renderControlled();
  assert.equal(controlled.sections[0].overflow, "scroll");
  controlled.buttons.get("Wrap").onClick();
  assert.equal(store.snapshot().wrapDiffLines, true);
  controlled = renderControlled();
  assert.equal(controlled.buttons.get("Wrap")?.["aria-pressed"], true);
  assert.equal(controlled.sections[0].overflow, "wrap");
});


test("diff-workspace: untracked files omit placeholder counts until loaded and update picker, headers, tree, and totals", async () => {
  const repoDir = mkdtempSync(join(tmpdir(), "bwv-untracked-counts-"));
  try {
    const run = (args) =>
      execFileSync("git", args, {
        cwd: repoDir,
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
        encoding: "utf8",
      });
    run(["init", "-b", "main"]);
    writeFileSync(join(repoDir, "tracked.js"), "const a = 1;\n");
    run(["add", "tracked.js"]);
    run(["commit", "--no-verify", "-m", "initial"]);

    writeFileSync(join(repoDir, "tracked.js"), "const a = 2;\n");
    writeFileSync(join(repoDir, "notes.txt"), "one\ntwo\nthree\n");
    writeFileSync(join(repoDir, "empty.txt"), "");
    writeFileSync(join(repoDir, "raw.bin"), Buffer.from([0, 1, 2, 3]));

    const git = createGitRunner(createHostSpawn());
    const hostMock = {
      resolveDirectory: async (p) => realpathSync(p),
      readFile: async (p, { cwd } = {}) => {
        const fs = await import("node:fs/promises");
        return new Uint8Array(await fs.readFile(p.startsWith("/") ? p : join(cwd || "", p)));
      },
    };

    const listing = await listDiffFiles(git, repoDir, { mode: "working" });
    const untrackedNotes = listing.files.find((f) => f.path === "notes.txt");
    const untrackedEmpty = listing.files.find((f) => f.path === "empty.txt");
    const untrackedBin = listing.files.find((f) => f.path === "raw.bin");
    assert.equal(untrackedNotes.untracked, true);
    assert.equal(untrackedNotes.additions, null);

    let patchesByPath = new Map();
    const pathWaiters = new Map();
    const notifyPathState = (filePath, nextState) => {
      if (!nextState || nextState.kind === "loading" || nextState.kind === "idle") return;
      const waiters = pathWaiters.get(filePath);
      if (!waiters) return;
      pathWaiters.delete(filePath);
      for (const resolve of waiters) resolve(nextState);
    };
    const queue = createPatchQueue({
      onBatchState: (entries) => {
        const next = new Map(patchesByPath);
        for (const [filePath, nextState] of entries) next.set(filePath, nextState);
        patchesByPath = next;
        for (const [filePath, nextState] of entries) notifyPathState(filePath, nextState);
      },
    });
    queue.setRuntime(git, hostMock);
    queue.reset(listing.comparison);

    const states = [];
    let cursor = 0;
    const mockReact = {
      Fragment: Symbol("Fragment"),
      createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
      memo: (fn) => fn,
      useState: (init) => {
        const idx = cursor++;
        if (!(idx in states)) states[idx] = typeof init === "function" ? init() : init;
        return [
          states[idx],
          (val) => {
            states[idx] = typeof val === "function" ? val(states[idx]) : val;
          },
        ];
      },
      useRef: (init) => {
        const idx = cursor++;
        if (!(idx in states)) states[idx] = { current: init };
        return states[idx];
      },
      useMemo: (fn) => fn(),
      useCallback: (fn) => fn,
      useEffect: () => {},
      useSyncExternalStore: (_sub, get) => get(),
    };
    const DiffWorkspace = createDiffWorkspace(mockReact, {});

    const collectText = (node) => {
      if (node == null || typeof node === "boolean") return "";
      if (typeof node === "string" || typeof node === "number") return String(node);
      if (Array.isArray(node)) return node.map(collectText).join(" ").replace(/\s+/g, " ").trim();
      if (typeof node === "object") return collectText(node.children);
      return "";
    };

    const expandAndWalk = (node, visit) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const item of node) expandAndWalk(item, visit);
        return;
      }
      if (typeof node.type === "function") {
        // Render DiffFileSection headers without mounting PierreDiffView.
        if (node.type.name === "DiffFileSectionInner") {
          expandAndWalk(node.type(node.props), visit);
          return;
        }
        if (node.children) expandAndWalk(node.children, visit);
        return;
      }
      visit(node);
      if (node.children) expandAndWalk(node.children, visit);
    };

    const inspectWorkspace = (files, patches) => {
      const renderOnce = () => {
        cursor = 0;
        return DiffWorkspace({
          headerControls: null,
          shareableLink: "viewer://diff?ref=wt_test",
          linkForFile: (filePath) => `viewer://diff?ref=wt_test&file=${encodeURIComponent(filePath)}`,
          commentScope: "untracked-test",
          compareLabel: "Working tree",
          files,
          activeFile: files[0]?.path || "",
          onSelectFile: () => {},
          loadingFiles: false,
          bodyOverride: null,
          patchesByPath: patches,
          defaultDiffStyle: "unified",
          conversation: { scope: "s", channelId: "c", threadRootId: "" },
          composerBridge: createComposerBridge(),
          host: null,
        });
      };

      let tree = renderOnce();
      // Open the file tree drawer once so tree items are rendered and checked alongside picker & headers.
      let drawerBtn = null;
      expandAndWalk(tree, (el) => {
        if (el.type === "button" && collectText(el).startsWith("Files (")) {
          drawerBtn = el;
        }
      });
      if (drawerBtn && !String(drawerBtn.props?.className || "").includes("bwv-btn-active")) {
        drawerBtn.props.onClick();
        tree = renderOnce();
      }

      const pickerOptions = new Map();
      const treeItems = new Map();
      const fileHeaders = new Map();
      let toolbarStats = "";
      let toolbarTitle = "";

      expandAndWalk(tree, (el) => {
        if (el.type === "option" && el.props?.value) {
          pickerOptions.set(el.props.value, collectText(el));
        }
        if (el.type === "button" && el.props?.className === "bwv-tree-item") {
          treeItems.set(el.props.title, collectText(el));
        }
        if (el.type === "button" && el.props?.className === "bwv-diff-file-toggle") {
          fileHeaders.set(el.props.title, collectText(el));
        }
        if (el.type === "span" && typeof el.props?.className === "string" && el.props.className.includes("bwv-diff-toolbar-stats")) {
          toolbarStats = collectText(el);
          toolbarTitle = el.props.title || "";
        }
      });

      return { pickerOptions, treeItems, fileHeaders, toolbarStats, toolbarTitle };
    };

    const waitForPath = (filePath) => {
      const st = patchesByPath.get(filePath);
      if (st && st.kind !== "loading" && st.kind !== "idle") return Promise.resolve(st);
      return new Promise((resolve) => {
        const list = pathWaiters.get(filePath) || [];
        list.push(resolve);
        pathWaiters.set(filePath, list);
      });
    };

    // 1. Before untracked patches load: omit placeholder counts and mark aggregate totals partial.
    const before = inspectWorkspace(listing.files, patchesByPath);
    assert.equal(before.pickerOptions.get("tracked.js"), "tracked.js (+1 -1)");
    assert.equal(before.pickerOptions.get("notes.txt"), "notes.txt");
    assert.equal(before.pickerOptions.get("empty.txt"), "empty.txt");
    assert.equal(before.pickerOptions.get("raw.bin"), "raw.bin");
    assert.equal(before.treeItems.get("notes.txt"), "A notes.txt");
    assert.equal(before.fileHeaders.get("notes.txt"), "A notes.txt");
    assert.equal(before.toolbarStats, "+1 -1 (partial)");
    assert.match(before.toolbarTitle, /untracked/i);

    // 2. Load 3-line untracked file through patch queue: picker, header, tree, and total update to +3 / +4.
    queue.request(untrackedNotes, { priority: true });
    const notesState = await waitForPath("notes.txt");
    assert.equal(notesState.kind, "ready");
    assert.equal(notesState.additions, 3);

    const afterNotes = inspectWorkspace(listing.files, patchesByPath);
    assert.equal(afterNotes.pickerOptions.get("notes.txt"), "notes.txt (+3 -0)");
    assert.equal(afterNotes.treeItems.get("notes.txt"), "A notes.txt +3");
    assert.equal(afterNotes.fileHeaders.get("notes.txt"), "A notes.txt +3");
    assert.equal(afterNotes.toolbarStats, "+4 -1 (partial)");

    // 3. Load empty untracked file (known count 0) and binary untracked file: partial clears.
    queue.request(untrackedEmpty, { priority: true });
    queue.request(untrackedBin, { priority: true });
    const emptyState = await waitForPath("empty.txt");
    const binState = await waitForPath("raw.bin");
    assert.equal(emptyState.kind, "ready");
    assert.equal(emptyState.additions, 0);
    assert.equal(binState.kind, "binary");

    const afterAll = inspectWorkspace(listing.files, patchesByPath);
    assert.equal(afterAll.pickerOptions.get("empty.txt"), "empty.txt (+0 -0)");
    assert.equal(afterAll.pickerOptions.get("raw.bin"), "raw.bin (binary)");
    assert.equal(afterAll.treeItems.get("raw.bin"), "A raw.bin binary");
    assert.equal(afterAll.fileHeaders.get("raw.bin"), "A raw.bin binary");
    assert.equal(afterAll.toolbarStats, "+4 -1");
    assert.equal(afterAll.toolbarTitle, "");

    // 4. Failed and truncated untracked files omit counts and keep aggregate partial.
    const edgeFiles = [
      { path: "tracked.js", status: "modified", additions: 1, deletions: 1, binary: false, untracked: false },
      { path: "broken.txt", status: "added", additions: null, deletions: null, binary: false, untracked: true },
      { path: "huge.txt", status: "added", additions: null, deletions: null, binary: false, untracked: true },
    ];
    const edgePatches = new Map([
      ["broken.txt", { kind: "error", patch: "", error: "EACCES" }],
      ["huge.txt", { kind: "truncated", patch: "preview", limitBytes: 1024, full: false, error: "" }],
    ]);
    const edgeView = inspectWorkspace(edgeFiles, edgePatches);
    assert.equal(edgeView.pickerOptions.get("broken.txt"), "broken.txt");
    assert.equal(edgeView.pickerOptions.get("huge.txt"), "huge.txt");
    assert.equal(edgeView.treeItems.get("broken.txt"), "A broken.txt");
    assert.equal(edgeView.treeItems.get("huge.txt"), "A huge.txt");
    assert.equal(edgeView.fileHeaders.get("broken.txt"), "A broken.txt");
    assert.equal(edgeView.fileHeaders.get("huge.txt"), "A huge.txt");
    assert.equal(edgeView.toolbarStats, "+1 -1 (partial)");

    queue.dispose();
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});


test("isTestFilePath classifies multi-language test paths accurately without substring false positives", () => {
  const shouldBeTest = [
    // Go
    "pkg/payments/charge_test.go",
    "pkg/payments/testdata/fixture.json",
    // JS / TS
    "src/Button.test.tsx",
    "src/api.spec.ts",
    "src/checkout.e2e.ts",
    "src/checkout.e2e-spec.ts",
    "src/foo.test.integration.ts",
    "src/__tests__/app.js",
    "src/__mocks__/fs.js",
    "src/__snapshots__/Button.test.tsx.snap",
    "e2e/login.ts",
    "src/setupTests.ts",
    // Python
    "tests/test_billing.py",
    "billing/test_charge.py",
    "billing/charge_test.py",
    "billing/conftest.py",
    // Ruby
    "spec/models/user_spec.rb",
    "spec/support/auth_helpers.rb",
    "test/models/user_test.rb",
    "spec/spec_helper.rb",
    // Java / Kotlin / Scala
    "src/test/java/com/sq/App.java",
    "src/androidTest/kotlin/com/sq/Ui.kt",
    "src/commonTest/kotlin/com/sq/Shared.kt",
    "app/CheckoutTest.java",
    "app/CheckoutTests.kt",
    "app/CheckoutIT.java",
    "app/TestCheckout.java",
    "app/APITest.java",
    "app/RouterSpec.scala",
    // Swift / Obj-C
    "CheckoutTests/Card.swift",
    "AppUITests/Flow.swift",
    "Sources/CardTests.swift",
    "Sources/CardTests.m",
    // Rust / C / C++ / C# / PHP / Elixir / Dart / Terraform / Bash
    "tests/integration.rs",
    "src/parser_test.rs",
    "src/parser_test.cc",
    "src/parser_unittest.cpp",
    "src/ParserTest.cpp",
    "MyApp.Tests/Auth.cs",
    "src/AuthTests.cs",
    "src/AuthTest.php",
    "src/AuthTestCase.php",
    "lib/user_test.exs",
    "lib/cart_test.dart",
    "infra/main.tftest.hcl",
    "scripts/cli.bats",
  ];
  for (const p of shouldBeTest) {
    assert.equal(isTestFilePath(p), true, `expected test file: ${p}`);
  }

  const shouldNotBeTest = [
    "src/latest.ts",
    "pkg/contest.go",
    "src/attestation.java",
    "lib/protest.rb",
    "src/Testimonial.java",
    "src/Testament.swift",
    "src/components/SpeedTest.tsx",
    "src/ab_test/allocator.go",
    "src/ab-tests/bucket.ts",
    "src/ab_test_service.py",
    "ios/ABTestManager.swift",
    "api/openapi.spec.yaml",
    "docs/specs/payment.md",
    "Example.podspec",
    "src/LayoutSpec.kt",
    "src/PodSpec.java",
    "src/AUDIT.java",
    "jest.config.ts",
    "src/context.go",
    ".testrc",
  ];
  for (const p of shouldNotBeTest) {
    assert.equal(isTestFilePath(p), false, `expected non-test file: ${p}`);
  }

  // Rename handling: test->test is hidden, prod<->test stays visible
  assert.equal(isTestDiffFile({ path: "src/foo_test.go", from: "src/bar_test.go" }), true);
  assert.equal(isTestDiffFile({ path: "tests/foo.go", from: "src/foo.go" }), false);
  assert.equal(isTestDiffFile({ path: "src/foo.go", from: "tests/foo.go" }), false);

  // Patch-sourced renames/copies preserve `from` (including paths with spaces and ` b/`,
  // and duplicate-file blocks where an edit precedes the rename) so Hide tests keeps prod moves visible.
  const renamePatch = [
    "diff --git a/src/old name.js b/tests/new b/foo with space.js",
    "similarity index 95%",
    "rename from src/old name.js",
    "rename to tests/new b/foo with space.js",
    "--- a/src/old name.js",
    "+++ b/tests/new b/foo with space.js",
    "@@ -1 +1 @@",
    "-old",
    "+new",
    "diff --git a/tests/alpha.test.js b/tests/beta.test.js",
    "similarity index 100%",
    "rename from tests/alpha.test.js",
    "rename to tests/beta.test.js",
    "diff --git a/src/copied.js b/tests/copied.test.js",
    "similarity index 100%",
    "copy from src/copied.js",
    "copy to tests/copied.test.js",
    "diff --git a/tests/merged.test.js b/tests/merged.test.js",
    "--- a/tests/merged.test.js",
    "+++ b/tests/merged.test.js",
    "@@ -1 +1 @@",
    "-a",
    "+b",
    "diff --git a/src/merged.js b/tests/merged.test.js",
    "similarity index 90%",
    "rename from src/merged.js",
    "rename to tests/merged.test.js",
    "--- a/src/merged.js",
    "+++ b/tests/merged.test.js",
    "@@ -2 +2 @@",
    "-c",
    "+d",
  ].join("\n");
  const summarized = summarizePatchFiles(renamePatch);
  assert.equal(summarized.length, 4);
  assert.equal(summarized[0].from, "src/old name.js");
  assert.equal(summarized[0].path, "tests/new b/foo with space.js");
  assert.equal(isTestDiffFile(summarized[0]), false);
  assert.equal(summarized[1].from, "tests/alpha.test.js");
  assert.equal(isTestDiffFile(summarized[1]), true);
  assert.equal(summarized[2].from, "src/copied.js");
  assert.equal(summarized[2].status, "copied");
  assert.equal(isTestDiffFile(summarized[2]), false);
  assert.equal(summarized[3].from, "src/merged.js");
  assert.equal(summarized[3].status, "renamed");
  assert.equal(summarized[3].additions, 2);
  assert.equal(isTestDiffFile(summarized[3]), false);
});

test("DiffWorkspace hideTestFiles filters test diffs, updates totals, cancels patches, and keeps deep-linked test files visible", () => {
  function flattenText(node) {
    if (node == null || typeof node === "boolean") return "";
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(flattenText).join(" ");
    return flattenText(node.children);
  }
  function findNodes(node, pred, out = []) {
    if (!node || typeof node !== "object") return out;
    if (Array.isArray(node)) {
      for (const item of node) findNodes(item, pred, out);
      return out;
    }
    if (pred(node)) out.push(node);
    if (node.children) findNodes(node.children, pred, out);
    return out;
  }

  let states = [];
  let refs = [];
  let stateIdx = 0;
  let refIdx = 0;
  let effects = [];
  const stubReact = {
    Fragment: Symbol("Fragment"),
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    memo: (fn) => fn,
    useState: (init) => {
      const i = stateIdx++;
      if (!(i in states)) states[i] = typeof init === "function" ? init() : init;
      return [states[i], (next) => { states[i] = typeof next === "function" ? next(states[i]) : next; }];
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
    useDeferredValue: (v) => v,
  };

  const DiffWorkspace = createDiffWorkspace(stubReact);
  const sampleFiles = [
    { path: "src/app.ts", status: "modified", additions: 10, deletions: 2 },
    { path: "src/app.test.ts", status: "modified", additions: 40, deletions: 5 },
    { path: "pkg/charge_test.go", status: "added", additions: 80, deletions: 0 },
  ];

  const renderWorkspace = (overrides = {}) => {
    stateIdx = 0;
    refIdx = 0;
    effects = [];
    const tree = DiffWorkspace({
      headerControls: null,
      compareLabel: "working tree",
      files: sampleFiles,
      activeFile: "src/app.ts",
      onSelectFile: () => {},
      loadingFiles: false,
      patchesByPath: new Map(),
      defaultDiffStyle: "unified",
      conversation: { scope: "test" },
      composerBridge: { deliver: async () => ({ ok: true }) },
      host: {},
      ...overrides,
    });
    for (const fn of effects) fn();
    return tree;
  };

  // 1. With hideTestFiles enabled, only src/app.ts is visible, totals are +10 -2, and hidden test patches are cancelled.
  const cancelled = [];
  let toggledTo = null;
  const hiddenTree = renderWorkspace({
    hideTestFiles: true,
    onHideTestFilesChange: (next) => { toggledTo = next; },
    onCancelPatches: (paths) => cancelled.push(...paths),
  });
  const optionValues = findNodes(hiddenTree, (n) => n.type === "option").map((n) => n.props.value);
  assert.deepEqual(optionValues, ["src/app.ts"]);
  assert.deepEqual(cancelled, ["src/app.test.ts", "pkg/charge_test.go"]);
  const statsSpan = findNodes(hiddenTree, (n) => n.props?.className === "bwv-row bwv-diff-toolbar-stats")[0];
  assert.match(flattenText(statsSpan), /\+10/);
  assert.match(flattenText(statsSpan), /-2/);
  const hideBtn = findNodes(
    hiddenTree,
    (n) => n.type === "button" && n.props?.["aria-pressed"] === true && flattenText(n).includes("tests hidden"),
  )[0];
  assert.ok(hideBtn, "expected active '2 tests hidden' button");
  assert.equal(flattenText(hideBtn), "2 tests hidden");
  hideBtn.props.onClick();
  assert.equal(toggledTo, false);

  // 2. When all changed files are tests, show the dedicated empty state with a Show button (not 'Clean — 0 changed files').
  states = [];
  refs = [];
  const onlyTestsTree = renderWorkspace({
    files: sampleFiles.slice(1),
    hideTestFiles: true,
    onHideTestFilesChange: (next) => { toggledTo = next; },
  });
  const text = flattenText(onlyTestsTree);
  assert.match(text, /All 2 changed files are test files\./);
  assert.match(text, /Show 2 test files/);
  assert.doesNotMatch(text, /Clean — 0 changed files/);

  // 3. When deep-linked to a specific test file, keep that linked test file visible while hiding other test files.
  states = [];
  refs = [];
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  try {
    const deepLinkedTree = renderWorkspace({
      hideTestFiles: true,
      initialScrollFile: "src/app.test.ts",
      onHideTestFilesChange: () => {},
    });
    const deepLinkedOptions = findNodes(deepLinkedTree, (n) => n.type === "option").map((n) => n.props.value);
    assert.deepEqual(deepLinkedOptions, ["src/app.ts", "src/app.test.ts"]);
  } finally {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancelRaf;
  }

  // 4. Docked rail supports width prop, resizer keyboard/double-click controls, collapse toggle, and filename/dir split.
  states = [];
  refs = [];
  const origRO = globalThis.ResizeObserver;
  let roCb = null;
  globalThis.ResizeObserver = class {
    constructor(cb) { roCb = cb; }
    observe() {}
    disconnect() {}
  };
  try {
    let savedWidth = 310;
    let savedCollapsed = false;
    const renderWide = () =>
      renderWorkspace({
        diffRailWidth: savedWidth,
        onDiffRailWidthChange: (w) => { savedWidth = w; },
        diffRailCollapsed: savedCollapsed,
        onDiffRailCollapsedChange: (c) => { savedCollapsed = c; },
      });
    renderWide();
    refs[0].current = { clientWidth: 1100 };
    roCb?.([{ contentRect: { width: 1100 } }]);
    // Simulate ResizeObserver firing on first render where panelRef was populated.
    states[0] = 2;
    const wideTree = renderWide();
    const rail = findNodes(wideTree, (n) => n.props?.className === "bwv-tree-rail")[0];
    assert.ok(rail, "expected docked rail on wide panel");
    assert.equal(rail.props.style?.width, "310px");
    const treeNames = findNodes(rail, (n) => n.props?.className === "bwv-tree-name").map(flattenText);
    const treeDirs = findNodes(rail, (n) => n.props?.className === "bwv-tree-dir").map(flattenText);
    assert.deepEqual(treeNames, ["app.ts", "app.test.ts", "charge_test.go"]);
    assert.equal(treeDirs[0].replace(/\u200E/g, ""), "src");

    const resizer = findNodes(wideTree, (n) => n.props?.className === "bwv-rail-resizer")[0];
    assert.ok(resizer, "expected rail resizer handle");
    resizer.props.onKeyDown({ key: "ArrowRight", preventDefault() {} });
    assert.equal(savedWidth, 330);
    resizer.props.onDoubleClick();
    assert.equal(savedWidth, 220);

    const filesBtn = findNodes(
      wideTree,
      (n) => n.type === "button" && flattenText(n).startsWith("Files ("),
    )[0];
    assert.ok(filesBtn, "expected Files toggle button even when rail is docked");
    filesBtn.props.onClick();
    assert.equal(savedCollapsed, true);

    const collapsedTree = renderWide();
    assert.equal(findNodes(collapsedTree, (n) => n.props?.className === "bwv-tree-rail").length, 0);
  } finally {
    globalThis.ResizeObserver = origRO;
  }

  // Primary filenames in the file rail wrap so suffixes stay distinguishable; secondary dir keeps ellipsis.
  const nameRule = VIEWER_CSS.match(/\.bwv-tree-name\s*\{([^}]*)\}/)?.[1] || "";
  const dirRule = VIEWER_CSS.match(/\.bwv-tree-dir\s*\{([^}]*)\}/)?.[1] || "";
  assert.match(nameRule, /white-space:\s*normal/);
  assert.match(nameRule, /overflow-wrap:\s*anywhere/);
  assert.doesNotMatch(nameRule, /white-space:\s*nowrap/);
  assert.doesNotMatch(nameRule, /text-overflow:\s*ellipsis/);
  assert.match(dirRule, /text-overflow:\s*ellipsis/);
});

test("findDiffLineElement picks deletions vs additions in split and unified shadow DOM", () => {
  const delEl = { id: "del-42" };
  const addEl = { id: "add-42" };
  const splitShadow = {
    querySelector: (sel) => {
      if (sel === '[data-deletions] [data-line="42"]') return delEl;
      if (sel === '[data-additions] [data-line="42"]') return addEl;
      return null;
    },
  };
  const splitHost = { querySelector: () => null, querySelectorAll: () => [{ shadowRoot: splitShadow }] };
  assert.equal(findDiffLineElement(splitHost, 42, "deletions"), delEl);
  assert.equal(findDiffLineElement(splitHost, 42, "additions"), addEl);

  const unifiedShadow = {
    querySelector: (sel) => {
      if (sel === '[data-line="42"][data-line-type="change-deletion"]') return delEl;
      if (sel === '[data-line="42"]:not([data-line-type="change-deletion"])') return addEl;
      return null;
    },
  };
  const unifiedHost = { querySelector: () => null, querySelectorAll: () => [{ shadowRoot: unifiedShadow }] };
  assert.equal(findDiffLineElement(unifiedHost, 42, "deletions"), delEl);
  assert.equal(findDiffLineElement(unifiedHost, 42, "additions"), addEl);
});

test("DiffWorkspace hides Clean empty state when bodyOverride is shown", () => {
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
    Fragment: Symbol("Fragment"),
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (init) => [typeof init === "function" ? init() : init, () => {}],
    useRef: (init) => ({ current: init }),
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useEffect: () => {},
    useSyncExternalStore: (_sub, get) => get(),
    memo: (c) => c,
  };
  const DiffWorkspace = createDiffWorkspace(stubReact);
  const errTree = DiffWorkspace({
    headerControls: null,
    shareableLink: "",
    commentScope: "err-scope",
    compareLabel: "",
    files: [],
    activeFile: "",
    onSelectFile: () => {},
    loadingFiles: false,
    bodyOverride: { type: "div", props: { className: "bwv-error" }, children: ["Scan failed"] },
    patchesByPath: new Map(),
    defaultDiffStyle: "unified",
    conversation: { scope: "s", channelId: "c", threadRootId: "" },
    composerBridge: createComposerBridge(),
    host: null,
  });
  let sawClean = false;
  walkNodes(errTree, (el) => {
    for (const ch of el.children || []) {
      if (typeof ch === "string" && ch.includes("Clean — 0 changed files")) sawClean = true;
    }
  });
  assert.equal(sawClean, false);
});
