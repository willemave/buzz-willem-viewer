import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  buildCommitTarget,
  commitShaTarget,
  parseViewerTarget,
  resolveBacktickTarget,
  splitPatchByFile,
} from "../src/targets.js";
import {
  buildGitHubFileEntry,
  GITHUB_COMMIT_FILES_PAGE_LIMIT,
  loadCommit,
  loadLocalCommit,
  parseGitHubCommitResponse,
  parseGitShowOutput,
} from "../src/commit.js";
import { createPatchQueue } from "../src/patch-queue.js";
import { createGitRunner, listDiffFiles, loadFilePatch } from "../src/git.js";
import { createChannelFolderTracker, createComposerBridge, createRepoRegistry } from "../src/composer-bridge.js";
import { createSettingsStore } from "../src/settings.js";
import { isImmutableComparison } from "../src/ui/DiffPanel.js";
import { createCommitPanel } from "../src/ui/CommitPanel.js";
import { createHostSpawn } from "./host-spawn.mjs";
import { createPanelRenderer } from "./panel-renderer.mjs";

test("patch-queue: batches modified diffs, preserves trailing blank context lines, isolates non-modified & truncated fallbacks", async () => {
  const samplePatch = (p, body = "+line\n \n") =>
    `diff --git a/${p} b/${p}\n--- a/${p}\n+++ b/${p}\n@@ -1,2 +1,3 @@\n old\n${body}`;

  // 1. Coalesces 4 queued modified files into 1 git spawn and preserves trailing blank context lines byte-for-byte.
  const calls = [];
  const states = new Map();
  const fakeGit = async (args, opts) => {
    calls.push({ args, opts });
    const sep = args.indexOf("--");
    const reqPaths = (sep >= 0 ? args.slice(sep + 1) : []).map((s) => s.replace(/^:\(top,literal\)/, ""));
    return {
      exitCode: 0,
      stdout: reqPaths.map((p) => samplePatch(p)).join(""),
      stderr: "",
      truncated: false,
    };
  };
  let readyBatchCalls = 0;
  let resolveBatchDone = null;
  const batchDone = new Promise((resolve) => { resolveBatchDone = resolve; });
  const queue = createPatchQueue({
    onBatchState: (entries) => {
      if (entries.every(([, st]) => st.kind === "ready")) readyBatchCalls++;
      for (const [p, st] of entries) states.set(p, st);
      if (["a.js", "b.js", "c.js", "d.js"].every((p) => states.get(p)?.kind === "ready")) {
        resolveBatchDone?.();
      }
    },
  });
  queue.setRuntime(fakeGit, {});
  queue.reset({
    dir: "/repo",
    mode: "working",
    cacheKey: "working|/repo|HEAD",
    immutable: false,
    refArgs: ["HEAD"],
  });

  queue.request({ path: "a.js", status: "modified", untracked: false, binary: false });
  queue.request({ path: "b.js", status: "modified", untracked: false, binary: false });
  queue.request({ path: "c.js", status: "modified", untracked: false, binary: false });
  queue.request({ path: "d.js", status: "modified", untracked: false, binary: false });

  await batchDone;
  assert.equal(calls.length, 1, "4 queued modified files should coalesce into 1 git spawn");
  assert.equal(readyBatchCalls, 1, "batched completions should flush in 1 onBatchState call");
  assert.ok(calls[0].args.includes("--no-renames"), "batch diff must disable rename folding");
  assert.deepEqual(
    ["a.js", "b.js", "c.js", "d.js"].map((p) => states.get(p)?.kind),
    ["ready", "ready", "ready", "ready"],
  );
  assert.equal(states.get("d.js").patch, samplePatch("d.js"), "trailing blank context line must be preserved verbatim");

  // splitPatchByFile must also preserve trailing blank context line.
  const splitTrailing = splitPatchByFile(samplePatch("trail.js", "+added\n "));
  assert.ok(splitTrailing[0].patch.endsWith("\n "), "splitPatchByFile must not trim trailing blank context line");

  // 2. Truncated or quoted/missing batch section falls back ONCE per file without looping or caching empty.
  const truncCalls = [];
  const truncStates = new Map();
  const truncGit = async (args) => {
    const sep = args.indexOf("--");
    const reqPaths = (sep >= 0 ? args.slice(sep + 1) : []).map((s) => s.replace(/^:\(top,literal\)/, ""));
    truncCalls.push(reqPaths);
    if (reqPaths.length > 1) {
      return {
        exitCode: 0,
        stdout: `${samplePatch("small.js")}diff --git "a/tab\tname.js" "b/tab\tname.js"\n+truncated...`,
        stderr: "",
        truncated: true,
      };
    }
    if (reqPaths[0] === "huge.js") {
      return { exitCode: 0, stdout: "diff --git a/huge.js b/huge.js\n+huge", stderr: "", truncated: true };
    }
    return { exitCode: 0, stdout: samplePatch(reqPaths[0]), stderr: "", truncated: false };
  };
  let resolveTruncDone = null;
  const truncDone = new Promise((resolve) => { resolveTruncDone = resolve; });
  const isSettled = (st) => Boolean(st && st.kind !== "loading" && st.kind !== "idle");
  const truncQueue = createPatchQueue({
    onState: (p, st) => {
      truncStates.set(p, st);
      if (["small.js", "tab\tname.js", "huge.js"].every((name) => isSettled(truncStates.get(name)))) {
        resolveTruncDone?.();
      }
    },
  });
  truncQueue.setRuntime(truncGit, {});
  truncQueue.reset({
    dir: "/repo",
    mode: "working",
    cacheKey: "working|/repo|HEAD",
    immutable: false,
    refArgs: ["HEAD"],
  });
  truncQueue.request({ path: "small.js", status: "modified", untracked: false, binary: false });
  truncQueue.request({ path: "tab\tname.js", status: "modified", untracked: false, binary: false });
  truncQueue.request({ path: "huge.js", status: "modified", untracked: false, binary: false });

  await truncDone;
  assert.equal(truncStates.get("small.js")?.kind, "ready");
  assert.equal(truncStates.get("tab\tname.js")?.kind, "ready");
  assert.equal(truncStates.get("huge.js")?.kind, "truncated");
  assert.equal(truncCalls.length, 3, "1 batch call + 2 single-file fallback calls (no retry loop)");

  // 3. Tracked added/deleted/modified files batch together (up to 16), while renamed, copied, and priority-promoted files run individually.
  const statusCalls = [];
  const statusStates = new Map();
  const statusGit = async (args) => {
    const sep = args.indexOf("--");
    const reqPaths = (sep >= 0 ? args.slice(sep + 1) : []).map((s) => s.replace(/^:\(top,literal\)/, ""));
    statusCalls.push(reqPaths);
    return { exitCode: 0, stdout: reqPaths.map((p) => samplePatch(p)).join(""), stderr: "", truncated: false };
  };
  let resolveStatusDone = null;
  const statusDone = new Promise((resolve) => { resolveStatusDone = resolve; });
  const statusQueue = createPatchQueue({
    onState: (p, st) => {
      statusStates.set(p, st);
      if (["new.js", "old.js", "moved.js", "urgent.js", "normal.js"].every((name) => isSettled(statusStates.get(name)))) {
        resolveStatusDone?.();
      }
    },
  });
  statusQueue.setRuntime(statusGit, {});
  statusQueue.reset({
    dir: "/repo",
    mode: "working",
    cacheKey: "working|/repo|HEAD",
    immutable: false,
    refArgs: ["HEAD"],
  });
  statusQueue.request({ path: "new.js", status: "added", untracked: false, binary: false });
  statusQueue.request({ path: "old.js", status: "deleted", untracked: false, binary: false });
  statusQueue.request({ path: "moved.js", from: "prev.js", status: "renamed", untracked: false, binary: false });
  statusQueue.request({ path: "urgent.js", status: "modified", untracked: false, binary: false });
  statusQueue.request({ path: "urgent.js", status: "modified", untracked: false, binary: false }, { priority: true });
  statusQueue.request({ path: "normal.js", status: "modified", untracked: false, binary: false });

  await statusDone;
  assert.ok(
    statusCalls.some((paths) => paths.length === 2 && paths.includes("new.js") && paths.includes("old.js")),
    `tracked added and deleted files should batch together (got ${JSON.stringify(statusCalls)})`,
  );
  assert.ok(
    statusCalls.some((paths) => paths.length === 1 && paths[0] === "urgent.js"),
    `priority-promoted file should run individually (got ${JSON.stringify(statusCalls)})`,
  );
  assert.ok(
    statusCalls.some((paths) => paths.includes("moved.js") && paths.includes("prev.js")),
    `renamed file should run via single-file loadFilePatch with origin path (got ${JSON.stringify(statusCalls)})`,
  );

  queue.dispose();
  truncQueue.dispose();
  statusQueue.dispose();
});

test("commit loader: local Git root + normal commits (with rename/delete) and GitHub API fallback", async () => {
  const spawn = createHostSpawn();
  const git = createGitRunner(spawn);
  const root = mkdtempSync(join(tmpdir(), "viewer-commit-"));
  try {
    const run = (...args) =>
      execFileSync("git", ["-C", root, ...args], {
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_AUTHOR_NAME: "Willem Ave",
          GIT_AUTHOR_EMAIL: "willem@example.com",
          GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
          GIT_COMMITTER_NAME: "Willem Ave",
          GIT_COMMITTER_EMAIL: "willem@example.com",
          GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
        },
      }).trim();

    run("init", "-b", "main");
    run("remote", "add", "origin", "org-12345678@github.com:acme/tools.git");
    writeFileSync(join(root, "hello.txt"), "line 1\nline 2\n");
    writeFileSync(join(root, "drop.txt"), "bye\n");
    run("add", ".");
    run("commit", "-m", "Initial commit\n\nRoot commit body.");
    const rootSha = run("rev-parse", "HEAD");

    writeFileSync(join(root, "hello.txt"), "line 1\nline 2 updated\nline 3\n");
    rmSync(join(root, "drop.txt"));
    run("add", "-A");
    run("commit", "-m", "Update hello and remove drop");
    const headSha = run("rev-parse", "HEAD");

    // 1. Root commit diff (no parent -> diffs against empty tree) and immutable cache recognition.
    const rootCommit = await loadLocalCommit(git, root, rootSha.slice(0, 9));
    assert.equal(rootCommit.source, "local");
    assert.equal(rootCommit.sha, rootSha);
    assert.deepEqual(rootCommit.parents, []);
    assert.equal(rootCommit.subject, "Initial commit");
    assert.equal(rootCommit.body, "Root commit body.");
    assert.equal(rootCommit.repo, "acme/tools");
    assert.equal(rootCommit.url, `https://github.com/acme/tools/commit/${rootSha}`);
    assert.deepEqual(
      rootCommit.files.map((f) => [f.path, f.status, f.additions]),
      [
        ["drop.txt", "added", 1],
        ["hello.txt", "added", 2],
      ],
    );
    assert.equal(isImmutableComparison(rootCommit.comparison), true);

    // 2. Normal commit diff loads through local Git first and produces patches via loadFilePatch.
    const headCommit = await loadCommit({
      sha: headSha.slice(0, 8),
      repo: "acme/tools",
      candidateDirs: [root],
      git,
      host: { spawn },
    });
    assert.equal(headCommit.source, "local");
    assert.equal(headCommit.sha, headSha);
    assert.deepEqual(headCommit.parents, [rootSha]);
    assert.equal(headCommit.files.length, 2);
    const patchRes = await loadFilePatch(git, null, headCommit.comparison, headCommit.files.find((f) => f.path === "hello.txt"));
    assert.match(patchRes.patch, /\+line 2 updated/);

    // 3. GitHub API fallback when SHA is absent from local git.
    const fakeSha = "1234567890abcdef1234567890abcdef12345678";
    const parentSha = "abcdef1234567890abcdef1234567890abcdef12";
    let spawnedArgs = null;
    const mockHost = {
      spawn: async (id, opts) => {
        assert.equal(id, "github-reference");
        spawnedArgs = opts.args;
        opts.onStdout(
          JSON.stringify({
            sha: fakeSha,
            html_url: `https://github.com/acme/app/commit/${fakeSha}`,
            parents: [{ sha: parentSha }],
            author: { login: "willemave" },
            commit: {
              message: "Add commit viewer\n\nSecond paragraph.",
              author: { name: "Willem Ave", email: "willem@example.com", date: "2026-11-30T22:45:00Z" },
            },
            files: [
              { filename: "src/a.js", status: "modified", additions: 2, deletions: 1, changes: 3, patch: "@@ -1 +1,2 @@\n-old\n+new\n+more" },
              { filename: "src/new.js", status: "added", additions: 1, deletions: 0, changes: 1, patch: "@@ -0,0 +1 @@\n+hi" },
              { filename: "src/big.js", status: "modified", additions: 500, deletions: 100, changes: 600 },
              { filename: "img/logo.png", status: "added", additions: 0, deletions: 0, changes: 0 },
            ],
          }),
        );
        return { exited: Promise.resolve(0), kill: async () => {} };
      },
    };
    const remoteCommit = await loadCommit({
      sha: fakeSha.slice(0, 9),
      repo: "acme/app",
      candidateDirs: [root],
      git,
      host: mockHost,
    });
    assert.deepEqual(spawnedArgs, ["commit", "acme/app", fakeSha.slice(0, 9)]);
    assert.equal(remoteCommit.source, "github");
    assert.equal(remoteCommit.subject, "Add commit viewer");
    assert.equal(remoteCommit.body, "Second paragraph.");
    assert.equal(remoteCommit.authorLogin, "willemave");
    assert.equal(remoteCommit.files.length, 4);
    assert.match(remoteCommit.patchesByPath.get("src/a.js").patch, /^diff --git a\/src\/a\.js b\/src\/a\.js\n--- a\/src\/a\.js\n\+\+\+ b\/src\/a\.js\n@@/);
    assert.match(remoteCommit.patchesByPath.get("src/new.js").patch, /--- \/dev\/null\n\+\+\+ b\/src\/new\.js/);
    assert.equal(remoteCommit.patchesByPath.get("src/big.js").kind, "truncated");
    assert.equal(remoteCommit.patchesByPath.get("img/logo.png").kind, "binary");

    // 4. Bare SHA (`repo: ""`) finds a commit across fallbackDirs (e.g. ~/Development/*) in parallel.
    const emptyDir = mkdtempSync(join(tmpdir(), "viewer-nonrepo-"));
    try {
      const bareHit = await loadCommit({
        sha: headSha.slice(0, 7),
        repo: "",
        candidateDirs: [],
        fallbackDirs: [emptyDir, root],
        git,
        host: { spawn },
      });
      assert.equal(bareHit.source, "local");
      assert.equal(bareHit.sha, headSha);
      assert.equal(bareHit.repo, "acme/tools");
      assert.equal(bareHit.url, `https://github.com/acme/tools/commit/${headSha}`);

      // 5. Mismatched channel `repo` whose GitHub lookup fails falls back to remaining local repos
      //    and stamps the actual matching repo/url (never the wrong channel repo).
      const failingGitHubHost = {
        spawn: async (_id, opts) => {
          opts.onStderr("gh: No commit found for SHA (HTTP 422)\n");
          return { exited: Promise.resolve(1), kill: async () => {} };
        },
      };
      const crossRepoHit = await loadCommit({
        sha: headSha.slice(0, 7),
        repo: "acme/other-repo",
        candidateDirs: [emptyDir],
        fallbackDirs: [root],
        git,
        host: failingGitHubHost,
        urlHint: `https://github.com/acme/other-repo/commit/${headSha.slice(0, 7)}`,
      });
      assert.equal(crossRepoHit.source, "local");
      assert.equal(crossRepoHit.repo, "acme/tools");
      assert.equal(crossRepoHit.url, `https://github.com/acme/tools/commit/${headSha}`);

      // 6. Bare SHA not found locally infers `origin` from channel checkout and falls back to GitHub.
      spawnedArgs = null;
      const inferredRemote = await loadCommit({
        sha: fakeSha.slice(0, 9),
        repo: "",
        candidateDirs: [root],
        fallbackDirs: [emptyDir],
        git,
        host: mockHost,
      });
      assert.deepEqual(spawnedArgs, ["commit", "acme/tools", fakeSha.slice(0, 9)]);
      assert.equal(inferredRemote.source, "github");

      // 7. Missing commit with no repo reports a clear error (without stale "approved" wording).
      await assert.rejects(
        loadCommit({ sha: "dead123", repo: "", candidateDirs: [], fallbackDirs: [emptyDir], git, host: { spawn } }),
        (err) => /was not found in your local repositories/i.test(err.message) && !/approved/i.test(err.message),
      );
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }

    // Direct unit checks on pure parsers.
    assert.equal(
      parseGitShowOutput([rootSha, "", "Alice", "a@b", "2026-11-30T00:00:00Z", "Title", "Body"].join("\0")).parents.length,
      0,
    );
    assert.equal(buildGitHubFileEntry({ filename: "old.js", status: "removed", additions: 0, deletions: 1, changes: 1, patch: "@@ -1 +0,0 @@\n-x" }).file.status, "deleted");
    assert.throws(() => parseGitHubCommitResponse({ sha: "not-a-sha" }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});


test("commit attribution: bare chat SHAs derive repo and links from matched checkout, preserve explicit URLs, fall back to channel repo on GitHub, and use local refs without origin", async () => {
  const walkNodes = (node, visit) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walkNodes(item, visit);
      return;
    }
    visit(node);
    if (node.children) walkNodes(node.children, visit);
  };
  const spawn = createHostSpawn();
  const git = createGitRunner(spawn);
  const tmpBase = mkdtempSync(join(tmpdir(), "viewer-commit-attr-"));

  const makeRepo = (name, originUrl = "") => {
    const dir = join(tmpBase, name);
    mkdirSync(dir, { recursive: true });
    const run = (...args) =>
      execFileSync("git", ["-C", dir, ...args], {
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_AUTHOR_NAME: "Willem Ave",
          GIT_AUTHOR_EMAIL: "willem@example.com",
          GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
          GIT_COMMITTER_NAME: "Willem Ave",
          GIT_COMMITTER_EMAIL: "willem@example.com",
          GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
        },
      }).trim();
    run("init", "-b", "main");
    if (originUrl) run("remote", "add", "origin", originUrl);
    return { dir: realpathSync(dir), run };
  };

  const renderCommitPanelToReady = async ({
    target,
    repoIndexLookup,
    repoRegistry = createRepoRegistry(null),
    extraRoots = [],
    hostOverrides = {},
    open = () => {},
  }) => {
    const parsed = parseViewerTarget(target);
    assert.ok(parsed && parsed.kind === "commit", `expected commit target for ${target}`);

    const renderer = createPanelRenderer();
    const settingsStore = createSettingsStore(null);
    if (extraRoots.length > 0) settingsStore.update({ extraRoots });

    const CommitPanel = createCommitPanel(renderer.react, {
      ctx: {},
      settingsStore,
      composerBridge: createComposerBridge(),
      repoRegistry,
      repoIndex: { lookup: () => repoIndexLookup },
      channelFolders: createChannelFolderTracker(),
    });

    const host = {
      spawn,
      resolveDirectory: async (d) => realpathSync(d),
      repositoryFolders: async () => [],
      ...hostOverrides,
    };

    const props = {
      target,
      parsed,
      conversation: { scope: "channel:test", channelId: "ch-1", threadRootId: "" },
      host,
      git,
      open,
    };
    let workspaceProps;
    try {
      const tree = await renderer.renderUntil(() => CommitPanel(props), (tree) => {
        walkNodes(tree, (el) => {
          if (el.type?.name === "DiffWorkspace") workspaceProps = el.props;
        });
        walkNodes(workspaceProps?.bodyOverride, (el) => {
          if (el.props?.role === "alert") throw new Error(`CommitPanel errored for ${target}: ${el.children}`);
        });
        return workspaceProps && !workspaceProps.bodyOverride;
      });
      return { tree, workspaceProps, cleanup: renderer.cleanup };
    } catch (err) {
      renderer.cleanup();
      throw err;
    }
  };

  try {
    const primary = makeRepo("sample-app", "git@github.com:acme/app.git");
    writeFileSync(join(primary.dir, "app.txt"), "sample-app\n");
    primary.run("add", ".");
    primary.run("commit", "-m", "Primary repo commit");

    const secondary = makeRepo("agents", "org-12345678@github.com:acme/tools.git");
    writeFileSync(join(secondary.dir, "agent.txt"), "v1\n");
    secondary.run("add", ".");
    secondary.run("commit", "-m", "Secondary parent commit");
    const secondaryParentSha = secondary.run("rev-parse", "HEAD");
    writeFileSync(join(secondary.dir, "agent.txt"), "v2\n");
    secondary.run("add", ".");
    secondary.run("commit", "-m", "Secondary child commit");
    const secondarySha = secondary.run("rev-parse", "HEAD");
    const secondaryShort = secondarySha.slice(0, 9);

    const localOnly = makeRepo("local-scratch");
    writeFileSync(join(localOnly.dir, "notes.txt"), "v1\n");
    localOnly.run("add", ".");
    localOnly.run("commit", "-m", "Local parent");
    const localParentSha = localOnly.run("rev-parse", "HEAD");
    writeFileSync(join(localOnly.dir, "notes.txt"), "v2\n");
    localOnly.run("add", ".");
    localOnly.run("commit", "-m", "Local child");
    const localSha = localOnly.run("rev-parse", "HEAD");
    const localShort = localSha.slice(0, 9);

    // 1. End-to-end from bare chat token (prose + backtick) -> fastDirs lookup in secondary checkout.
    const fastIndex = {
      primaryGitHubRepo: "acme/app",
      dirs: [primary.dir, secondary.dir],
      dirForGitHubRepo: (r) => (r === "acme/app" ? primary.dir : r === "acme/tools" ? secondary.dir : ""),
    };
    const proseTarget = commitShaTarget(secondaryShort, { repoIndex: fastIndex });
    const backtickTarget = resolveBacktickTarget(secondaryShort, { repoIndex: fastIndex })?.target;
    assert.equal(proseTarget, `viewer://commit?sha=${secondaryShort}`);
    assert.equal(backtickTarget, `viewer://commit?sha=${secondaryShort}`);

    const openedFast = [];
    const fastRes = await renderCommitPanelToReady({
      target: proseTarget,
      repoIndexLookup: fastIndex,
      open: (t) => openedFast.push(t),
    });
    try {
      const titles = [];
      const hrefs = [];
      walkNodes(fastRes.workspaceProps.headerControls, (el) => {
        if (el.props?.className === "bwv-title") titles.push(...el.children);
        if (el.type === "a" && el.props?.href) hrefs.push(el.props.href);
      });
      assert.deepEqual(titles, ["acme/tools"]);
      assert.deepEqual(hrefs, [`https://github.com/acme/tools/commit/${secondarySha}`]);
      assert.equal(fastRes.workspaceProps.shareableLink, `https://github.com/acme/tools/commit/${secondarySha}`);

      let parentBtn = null;
      walkNodes(fastRes.workspaceProps.summaryBanner, (el) => {
        if (el.type === "button" && el.props?.className === "bwv-commit-parent") parentBtn = el;
      });
      assert.ok(parentBtn, "expected parent button");
      parentBtn.props.onClick();
      assert.deepEqual(openedFast, [`https://github.com/acme/tools/commit/${secondaryParentSha}`]);
    } finally {
      fastRes.cleanup();
    }

    // 2. Discovered secondary checkout via fallbackDirs (not in channel index) also derives acme/tools.
    const discoveredIndex = {
      primaryGitHubRepo: "acme/app",
      dirs: [primary.dir],
      dirForGitHubRepo: (r) => (r === "acme/app" ? primary.dir : ""),
    };
    const discoveredRes = await renderCommitPanelToReady({
      target: `viewer://commit?sha=${secondaryShort}`,
      repoIndexLookup: discoveredIndex,
      hostOverrides: {
        repositoryFolders: async () => [primary.dir, secondary.dir],
      },
    });
    try {
      const titles = [];
      const hrefs = [];
      walkNodes(discoveredRes.workspaceProps.headerControls, (el) => {
        if (el.props?.className === "bwv-title") titles.push(...el.children);
        if (el.type === "a" && el.props?.href) hrefs.push(el.props.href);
      });
      assert.deepEqual(titles, ["acme/tools"]);
      assert.deepEqual(hrefs, [`https://github.com/acme/tools/commit/${secondarySha}`]);
      assert.equal(discoveredRes.workspaceProps.shareableLink, `https://github.com/acme/tools/commit/${secondarySha}`);
    } finally {
      discoveredRes.cleanup();
    }

    // 3. Checkout without a GitHub origin omits GitHub link and uses local ref for Copy link and parent navigation.
    const localRegistry = createRepoRegistry(null);
    const expectedLocalRef = localRegistry.refFor(localOnly.dir);
    const openedLocal = [];
    const localRes = await renderCommitPanelToReady({
      target: `viewer://commit?sha=${localShort}`,
      repoIndexLookup: {
        primaryGitHubRepo: "acme/app",
        dirs: [primary.dir, localOnly.dir],
        dirForGitHubRepo: (r) => (r === "acme/app" ? primary.dir : ""),
      },
      repoRegistry: localRegistry,
      open: (t) => openedLocal.push(t),
    });
    try {
      const titles = [];
      const hrefs = [];
      walkNodes(localRes.workspaceProps.headerControls, (el) => {
        if (el.props?.className === "bwv-title") titles.push(...el.children);
        if (el.type === "a" && el.props?.href) hrefs.push(el.props.href);
      });
      assert.deepEqual(titles, []);
      assert.deepEqual(hrefs, []);
      assert.equal(
        localRes.workspaceProps.shareableLink,
        buildCommitTarget({ sha: localSha, ref: expectedLocalRef }),
      );

      let parentBtn = null;
      walkNodes(localRes.workspaceProps.summaryBanner, (el) => {
        if (el.type === "button" && el.props?.className === "bwv-commit-parent") parentBtn = el;
      });
      assert.ok(parentBtn, "expected parent button on local-only commit");
      parentBtn.props.onClick();
      assert.deepEqual(openedLocal, [buildCommitTarget({ sha: localParentSha, ref: expectedLocalRef })]);
    } finally {
      localRes.cleanup();
    }

    // 4. Explicit PR commit URL preserves the supplied repo and PR commit URL.
    const prCommitUrl = `https://github.com/acme/tools/pull/11642/commits/${secondarySha}`;
    const prRes = await renderCommitPanelToReady({
      target: prCommitUrl,
      repoIndexLookup: fastIndex,
    });
    try {
      const hrefs = [];
      walkNodes(prRes.workspaceProps.headerControls, (el) => {
        if (el.type === "a" && el.props?.href) hrefs.push(el.props.href);
      });
      assert.deepEqual(hrefs, [prCommitUrl]);
      assert.equal(prRes.workspaceProps.shareableLink, prCommitUrl);
    } finally {
      prRes.cleanup();
    }

    // 5. Bare SHA absent from all local checkouts falls back to GitHub API using the channel's primaryGitHubRepo.
    const remoteOnlySha = "dead0123456789abcdef0123456789abcdef0123";
    let ghArgs = null;
    const ghRes = await renderCommitPanelToReady({
      target: `viewer://commit?sha=${remoteOnlySha.slice(0, 9)}`,
      repoIndexLookup: discoveredIndex,
      hostOverrides: {
        spawn: async (id, opts) => {
          if (id === "github-reference") {
            ghArgs = opts.args;
            opts.onStdout(
              JSON.stringify({
                sha: remoteOnlySha,
                html_url: `https://github.com/acme/app/commit/${remoteOnlySha}`,
                parents: [],
                commit: {
                  message: "Remote only commit",
                  author: { name: "Willem", date: "2026-12-01T00:00:00Z" },
                },
                files: [{ filename: "a.txt", status: "added", additions: 1, deletions: 0, changes: 1, patch: "@@ -0,0 +1 @@\n+x" }],
              }),
            );
            return { exited: Promise.resolve(0), kill: async () => {} };
          }
          return spawn(id, opts);
        },
      },
    });
    try {
      assert.deepEqual(ghArgs, ["commit", "acme/app", remoteOnlySha.slice(0, 9)]);
      assert.equal(ghRes.workspaceProps.shareableLink, `https://github.com/acme/app/commit/${remoteOnlySha}`);
    } finally {
      ghRes.cleanup();
    }
  } finally {
    rmSync(tmpBase, { recursive: true, force: true });
  }
});


test("listDiffFiles propagates git ls-files untracked failures instead of returning a clean working tree", async () => {
  const failingGit = async (args) => {
    if (args.includes("rev-parse")) return "abc123\n";
    if (args.includes("ls-files")) throw new Error("ls-files output limit exceeded");
    return "";
  };
  await assert.rejects(() => listDiffFiles(failingGit, "/tmp/repo", { mode: "working" }), /ls-files output limit exceeded/);
});

test("GitHub commit 300-file truncation flag and CommitPanel copySha pass host to clipboard", async () => {
  function walkNodes(node, visit) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) walkNodes(child, visit);
      return;
    }
    visit(node);
    if (node.children) walkNodes(node.children, visit);
  }
  const sha = "a".repeat(40);
  const threeHundredFiles = Array.from({ length: GITHUB_COMMIT_FILES_PAGE_LIMIT }, (_, i) => ({
    filename: `src/file-${i}.js`,
    status: "modified",
    additions: 1,
    deletions: 0,
    changes: 1,
    patch: "@@ -1 +1,2 @@\n a\n+b",
  }));
  const fullCommit = parseGitHubCommitResponse({
    sha,
    html_url: `https://github.com/acme/tools/commit/${sha}`,
    parents: [],
    commit: { message: "Big commit", author: { name: "Willem", date: "2026-12-01T00:00:00Z" } },
    files: threeHundredFiles,
  });
  assert.equal(fullCommit.filesMayBeTruncated, true);

  const smallCommit = parseGitHubCommitResponse({
    sha,
    html_url: `https://github.com/acme/tools/commit/${sha}`,
    parents: [],
    commit: { message: "Small commit", author: { name: "Willem", date: "2026-12-01T00:00:00Z" } },
    files: threeHundredFiles.slice(0, 2),
  });
  assert.equal(smallCommit.filesMayBeTruncated, false);

  // Render CommitPanel with ready 300-file commit and invoke SHA copy button.
  const stateVals = [
    { kind: "ready", commit: fullCommit, error: "" }, // state
    "src/file-0.js", // activeFile
    fullCommit.patchesByPath, // patchesByPath
    false, // bodyExpanded
    0, // retryTick
    "", // systemOpenError
    false, // copiedSha (inside useCopyFeedback)
  ];
  let idx = 0;
  const stubReact = {
    Fragment: Symbol("Fragment"),
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: () => [stateVals[idx++], () => {}],
    useRef: (init) => ({ current: init }),
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useEffect: () => {},
    useSyncExternalStore: (_sub, get) => get(),
    memo: (c) => c,
  };
  const CommitPanel = createCommitPanel(stubReact, {
    ctx: {},
    settingsStore: createSettingsStore(null),
    composerBridge: createComposerBridge(),
    repoRegistry: createRepoRegistry(null),
    channelFolders: createChannelFolderTracker(),
  });
  const written = [];
  const host = { writeClipboardText: async (text) => written.push(text) };
  const panelTree = CommitPanel({
    target: `https://github.com/acme/tools/commit/${sha}`,
    parsed: { kind: "commit", sha, repo: "acme/tools", url: `https://github.com/acme/tools/commit/${sha}` },
    conversation: { scope: "s", channelId: "c", threadRootId: "" },
    host,
    git: null,
    open: null,
  });
  let shaCopyBtn = null;
  let workspaceProps = null;
  walkNodes(panelTree, (el) => {
    if (typeof el.type === "function" && el.type.name === "DiffWorkspace") workspaceProps = el.props;
  });
  walkNodes(workspaceProps?.headerControls, (el) => {
    if (el.type === "button" && typeof el.props?.title === "string" && el.props.title.startsWith("Copy full SHA")) {
      shaCopyBtn = el;
    }
  });
  assert.ok(shaCopyBtn, "expected Copy full SHA button");
  await shaCopyBtn.props.onClick();
  assert.deepEqual(written, [sha]);
  assert.equal(workspaceProps.filesMayBeTruncated, true);

  let sawTruncationNotice = false;
  walkNodes(workspaceProps.summaryBanner, (el) => {
    for (const ch of el.children || []) {
      if (typeof ch === "string" && ch.includes("Showing 300 files. This commit may contain more")) {
        sawTruncationNotice = true;
      }
    }
  });
  assert.equal(sawTruncationNotice, true);
});
