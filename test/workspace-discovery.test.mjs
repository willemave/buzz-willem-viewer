import assert from "node:assert/strict";
import { execFileSync, spawn as nodeSpawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { opaqueRepoId } from "../src/targets.js";
import {
  buildUntrackedPatch,
  createGitRunner,
  discoverChannelRoots,
  discoverGitRepos,
  discoverWorktrees,
  findFileInRepos,
  findFileInRepositoryWorktrees,
  findWorktreeByRef,
  getRepositoryFolders,
  listDiffFiles,
  loadFilePatch,
  parseCanvasFolders,
  validateGitRef,
} from "../src/git.js";
import {
  discoverWorkspaceRoots,
  inferRepositoriesRoot,
  resolveSafeFilePath,
  resolveTrustedChannelFolders,
} from "../src/safe-fs.js";
import { createChannelFolderTracker, createRepoRegistry, extractLocalPathsFromText } from "../src/composer-bridge.js";
import { createHostSpawn } from "./host-spawn.mjs";

test("git: discovers linked worktrees and computes staged, unstaged, untracked, rename, binary, and branch diffs", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "bwv-git-test-"));
  const mainRepo = join(sandbox, "main-repo");
  const linkedWt = join(sandbox, "wt-feature");

  const runGit = (cwd, args) =>
    execFileSync("git", args, {
      cwd,
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@local",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@local",
      },
      encoding: "utf8",
    });

  try {
    execFileSync("mkdir", ["-p", mainRepo]);
    runGit(mainRepo, ["init", "-b", "main"]);
    writeFileSync(join(mainRepo, "app.ts"), "export const a = 1;\n");
    writeFileSync(join(mainRepo, "old.txt"), "rename me\n");
    runGit(mainRepo, ["add", "."]);
    const git = createGitRunner(createHostSpawn());
    writeFileSync(join(mainRepo, "old.txt"), "rename me\nworking edit\n");
    const unborn = await listDiffFiles(git, mainRepo, { mode: "working" });
    assert.equal(unborn.files.find((f) => f.path === "old.txt").additions, 2);
    writeFileSync(join(mainRepo, "old.txt"), "rename me\n");
    runGit(mainRepo, ["commit", "-m", "initial"]);

    // Add a linked worktree on a feature branch with a committed change + working edits.
    runGit(mainRepo, ["worktree", "add", "-b", "feature/viewer", linkedWt]);
    writeFileSync(join(linkedWt, "app.ts"), "export const a = 2;\n");
    runGit(linkedWt, ["add", "app.ts"]);
    runGit(linkedWt, ["commit", "-m", "branch edit"]);

    // Staged rename + unstaged edit + untracked file + binary file in linkedWt.
    runGit(linkedWt, ["mv", "old.txt", "renamed.txt"]);
    writeFileSync(join(linkedWt, "app.ts"), "export const a = 3;\n");
    writeFileSync(join(linkedWt, "untracked.md"), "# New note\nLine 2\n");
    writeFileSync(join(linkedWt, "blob.bin"), Buffer.from([0, 1, 2, 3, 0, 255]));

    const worktrees = await discoverWorktrees(git, [mainRepo]);
    assert.equal(worktrees.length, 2);
    assert.ok(worktrees.some((w) => w.branch === "main"));
    assert.ok(worktrees.some((w) => w.branch === "feature/viewer"));

    const wtDir = worktrees.find((w) => w.branch === "feature/viewer").dir;

    const working = await listDiffFiles(git, wtDir, { mode: "working" });
    const paths = working.files.map((f) => f.path).sort();
    assert.deepEqual(paths, ["app.ts", "blob.bin", "renamed.txt", "untracked.md"]);

    const staged = await listDiffFiles(git, wtDir, { mode: "staged" });
    assert.equal(staged.files.length, 1);
    assert.equal(staged.files[0].status, "renamed");
    assert.equal(staged.files[0].path, "renamed.txt");
    assert.equal(staged.files[0].from, "old.txt");
    assert.equal(staged.files[0].additions, 0);
    assert.equal(staged.files[0].deletions, 0);

    const unstaged = await listDiffFiles(git, wtDir, { mode: "unstaged" });
    assert.equal(unstaged.files.length, 1);
    assert.equal(unstaged.files[0].path, "app.ts");
    assert.equal(unstaged.files[0].additions, 1);
    assert.equal(unstaged.files[0].deletions, 1);

    const branch = await listDiffFiles(git, wtDir, { mode: "branch", base: "main", head: "HEAD" });
    assert.equal(branch.files.length, 1);
    assert.equal(branch.files[0].path, "app.ts");

    // The selected branch can move while a reader browses the current file list.
    runGit(wtDir, ["commit", "--only", "-m", "move branch tip", "app.ts"]);
    const listedPatch = await loadFilePatch(git, null, branch.comparison, branch.files[0]);
    assert.match(listedPatch.patch, /\+export const a = 2;/);

    // Large diffs (>1 MB) return a clean truncated state instead of throwing, and `{ full: true }` loads them in full.
    const bigLine = "x".repeat(200) + "\n";
    writeFileSync(join(wtDir, "big.js"), bigLine.repeat(6000));
    runGit(wtDir, ["add", "big.js"]);
    const bigList = await listDiffFiles(git, wtDir, { mode: "staged" });
    const bigFile = bigList.files.find((f) => f.path === "big.js");
    const defaultBig = await loadFilePatch(git, null, bigList.comparison, bigFile);
    assert.equal(defaultBig.truncated, true);
    assert.equal(defaultBig.full, false);
    assert.ok(defaultBig.patch.length > 0 && defaultBig.patch.length <= 64 * 1024);
    const fullBig = await loadFilePatch(git, null, bigList.comparison, bigFile, { full: true });
    assert.equal(fullBig.truncated, false);
    assert.ok(fullBig.patch.length > 1_000_000);

    // Verify synthetic untracked patch & binary detection.
    const hostMock = {
      resolveDirectory: async (p) => realpathSync(p),
      readFile: async (p, { cwd } = {}) => {
        const fs = await import("node:fs/promises");
        return new Uint8Array(await fs.readFile(p.startsWith("/") ? p : join(cwd || "", p)));
      },
    };
    const untrackedFile = working.files.find((f) => f.path === "untracked.md");
    assert.equal(untrackedFile.additions, null);
    assert.equal(untrackedFile.deletions, null);
    const untrackedPatch = await loadFilePatch(git, hostMock, working.comparison, untrackedFile);
    assert.equal(untrackedPatch.binary, false);
    assert.equal(untrackedPatch.additions, 2);
    assert.match(untrackedPatch.patch, /\+# New note/);

    const binaryFile = working.files.find((f) => f.path === "blob.bin");
    const binaryPatch = await loadFilePatch(git, hostMock, working.comparison, binaryFile);
    assert.equal(binaryPatch.binary, true);

    assert.equal(buildUntrackedPatch("bin", new Uint8Array([0, 1, 2])), null);

    // findFileInRepos finds nested files by bare filename and returns shortest match.
    execFileSync("mkdir", ["-p", join(linkedWt, "src/ui"), join(linkedWt, "vendor/deep/ui")]);
    writeFileSync(join(linkedWt, "src/ui/CommentStrip.js"), "export {};\n");
    writeFileSync(join(linkedWt, "vendor/deep/ui/CommentStrip.js"), "export {};\n");
    const foundFile = await findFileInRepos(git, [linkedWt], "CommentStrip.js");
    assert.deepEqual(foundFile, { dir: linkedWt, path: "src/ui/CommentStrip.js" });
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("git: parses workspace folders from Buzz managed Canvas header and markdown", () => {
  const managed = [
    '<!-- buzz-session-workspace:v1 {"folders":["/Users/example/My Repos/app"]} -->',
    "## Project folders",
    "- `/Users/example/.buzz/REPOS/sample-app`",
    "- ~/projects/demo",
    "- ../escape/should-be-ignored",
  ].join("\n");
  assert.deepEqual(parseCanvasFolders(managed), [
    "/Users/example/My Repos/app",
    "/Users/example/.buzz/REPOS/sample-app",
    "~/projects/demo",
  ]);
  assert.equal(validateGitRef("feature/viewer-1"), "feature/viewer-1");
  assert.throws(() => validateGitRef("--output=/tmp/pwn"), /Invalid git ref/);
  assert.throws(() => validateGitRef("main..HEAD"), /Invalid git ref/);
  assert.throws(() => validateGitRef("HEAD@{0}"), /Invalid git ref/);
});


test("channel folder tracker & trust filtering: extracts local paths and gates untrusted non-repo paths", async () => {
  const extracted = extractLocalPathsFromText(
    "Working in `/Users/alice/Development/sample-web-worktrees/eval` and ~/Development/sample-app/src/index.js:42; ignore https://example.com/Users/nope and /Users/alice/../etc/passwd",
  );
  assert.deepEqual(extracted, [
    "/Users/alice/Development/sample-web-worktrees/eval",
    "~/Development/sample-app/src/index.js",
  ]);

  const tracker = createChannelFolderTracker();
  tracker.observeMessage({
    id: "m1",
    channelId: "ch1",
    pubkey: "other-user",
    createdAt: 1000,
    content: "Check /Users/alice/Development/repo-a and /Users/alice/private-secret",
  });
  tracker.observeMessage({
    id: "m2",
    channelId: "ch1",
    pubkey: "owner-pub",
    createdAt: 2000,
    content: "Owner path `/Users/alice/Desktop/notes`",
  });
  tracker.observeMessage({
    id: "m3",
    channelId: "ch2",
    pubkey: "owner-pub",
    createdAt: 3000,
    content: "Other channel `/Users/alice/Development/repo-b`",
  });

  // Channel isolation & newest-first order.
  assert.deepEqual(
    tracker.entries("ch1").map((e) => e.path),
    ["/Users/alice/Desktop/notes", "/Users/alice/Development/repo-a", "/Users/alice/private-secret"],
  );
  assert.deepEqual(
    tracker.entries("ch2").map((e) => e.path),
    ["/Users/alice/Development/repo-b"],
  );

  // inferRepositoriesRoot requires >= 3 path segments and a shared parent.
  assert.equal(
    inferRepositoriesRoot(["/Users/alice/Development/repo-a", "/Users/alice/Development/repo-b"]),
    "/Users/alice/Development",
  );
  assert.equal(inferRepositoriesRoot(["/Users/alice"]), "");
  assert.equal(inferRepositoriesRoot(["/Users/alice/Dev/a", "/Users/alice/Other/b"]), "");

  const existingDirs = new Set([
    "/Users/alice/Development/repo-a",
    "/Users/alice/private-secret",
    "/Users/alice/Desktop/notes",
    "/Users/alice/Development/repo-b",
  ]);
  const stubHost = {
    resolveDirectory: async (dir) => (existingDirs.has(dir) ? dir : ""),
  };

  // Trusts owner-authored path + path inside repositories folder, blocks third-party private path.
  const trusted = await resolveTrustedChannelFolders({
    host: stubHost,
    entries: tracker.entries("ch1"),
    repoFolders: ["/Users/alice/Development/repo-a", "/Users/alice/Development/repo-b"],
    ownerPubkey: "owner-pub",
  });
  assert.deepEqual(trusted, ["/Users/alice/Desktop/notes", "/Users/alice/Development/repo-a"]);

  // Explicit remember() marks trusted and orders first.
  tracker.remember("ch1", "/Users/alice/Development/repo-b");
  assert.equal(tracker.entries("ch1")[0].path, "/Users/alice/Development/repo-b");
  assert.equal(tracker.entries("ch1")[0].trusted, true);
});

test("workspace discovery: finds >64 repository folders, linked worktree-only files, and git repos", async () => {
  // getRepositoryFolders reads past the old 64-folder cap (up to 256) and caches per host + scope.
  let folderCalls = 0;
  const mockHost = {
    repositoryFolders: async () => {
      folderCalls++;
      return Array.from({ length: 120 }, (_, i) => ({ path: `/Users/alice/Development/repo-${i}` }));
    },
  };
  const listed1 = await getRepositoryFolders(mockHost, "community:test");
  const listed2 = await getRepositoryFolders(mockHost, "community:test");
  assert.equal(listed1.length, 120);
  assert.equal(listed1[103], "/Users/alice/Development/repo-103");
  assert.equal(listed2, listed1);
  assert.equal(folderCalls, 1);

  // Real git repo + linked worktree where a file exists ONLY on the linked worktree branch.
  const base = mkdtempSync(join(tmpdir(), "bwv-wt-discovery-"));
  try {
    const devDir = join(base, "Development");
    const mainRepo = join(devDir, "app-repo");
    const wtRoot = join(devDir, "app-repo-worktrees");
    const linkedWt = join(wtRoot, "eval-branch");
    const nonGitDir = join(devDir, "scratch-notes");
    mkdirSync(join(mainRepo, "apps", "core"), { recursive: true });
    mkdirSync(wtRoot, { recursive: true });
    mkdirSync(nonGitDir, { recursive: true });

    const run = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8" });
    run(mainRepo, ["init", "-b", "main"]);
    run(mainRepo, ["config", "user.email", "test@example.com"]);
    run(mainRepo, ["config", "user.name", "Test"]);
    writeFileSync(join(mainRepo, "apps", "core", "index.js"), "export const ok = true;\n");
    run(mainRepo, ["add", "."]);
    run(mainRepo, ["commit", "-m", "init"]);

    run(mainRepo, ["worktree", "add", "-b", "feature/eval", linkedWt]);
    mkdirSync(join(linkedWt, "apps", "evals"), { recursive: true });
    writeFileSync(join(linkedWt, "apps", "evals", "rubric.yaml"), "score: 5\n");
    run(linkedWt, ["add", "."]);
    run(linkedWt, ["commit", "-m", "add rubric on worktree branch"]);

    const realMain = realpathSync(mainRepo);
    const realWt = realpathSync(linkedWt);
    const realNonGit = realpathSync(nonGitDir);
    const git = createGitRunner(createHostSpawn());

    const fsHost = {
      resolveDirectory: async (dir) => {
        try {
          return realpathSync(dir);
        } catch {
          return "";
        }
      },
    };

    // Main repo does not have apps/evals/rubric.yaml, so findFileInRepos returns null there...
    assert.equal(await findFileInRepos(git, [realMain], "apps/evals/rubric.yaml"), null);

    // ...while findFileInRepositoryWorktrees locates it in the linked worktree.
    const foundWt = await findFileInRepositoryWorktrees(git, fsHost, [realMain, realNonGit], "apps/evals/rubric.yaml", {
      excludeDirs: [realMain],
    });
    assert.deepEqual(foundWt, { dir: realWt, path: "apps/evals/rubric.yaml" });

    // discoverWorktrees puts the queried linked worktree first.
    const wtsFromLinked = await discoverWorktrees(git, [realWt]);
    assert.equal(wtsFromLinked[0]?.dir, realWt);
    assert.equal(wtsFromLinked.some((w) => w.dir === realMain), true);

    // discoverGitRepos finds real git repos and skips non-git directories.
    const probedRepos = await discoverGitRepos(git, [realNonGit, realMain]);
    assert.equal(probedRepos.length, 1);
    assert.equal(probedRepos[0].dir, realMain);
    assert.equal(probedRepos[0].branch, "main");

    // discoverWorkspaceRoots trusts repositories inside trustedRoots for worktree discovery.
    const discovered = await discoverWorkspaceRoots({
      host: fsHost,
      git,
      folders: [realWt],
      extraRoots: [],
      trustedRoots: [realMain, realNonGit],
      discoverWorktrees,
    });
    assert.equal(discovered.worktrees[0]?.dir, realWt);
    assert.equal(discovered.worktrees.some((w) => w.dir === realMain), true);

    // resolveSafeFilePath distinguishes missing subdirectory from symlink escape.
    await assert.rejects(
      () => resolveSafeFilePath(fsHost, realMain, "apps/evals/rubric.yaml"),
      /File directory not found/,
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("git discovery: includes exact trusted chat-mentioned and selected checkouts outside repo folders without widening link-supplied subtrees", async () => {
  const sandbox = mkdtempSync(join(tmpdir(), "bwv-trusted-discovery-"));
  const configuredRoot = join(sandbox, "configured-repos");
  const ownerRepo = join(sandbox, "outside", "owner-repo");
  const nestedSubrepo = join(ownerRepo, "nested-subrepo");
  const selectedRepo = join(sandbox, "outside", "selected-repo");
  const strangerRepo = join(sandbox, "outside", "stranger-repo");

  const initRepo = (dir) => {
    execFileSync("mkdir", ["-p", dir]);
    const run = (args) =>
      execFileSync("git", args, {
        cwd: dir,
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
    writeFileSync(join(dir, "README.md"), "# repo\n");
    run(["add", "README.md"]);
    run(["commit", "--no-verify", "-m", "init"]);
  };

  try {
    initRepo(join(configuredRoot, "alpha"));
    initRepo(ownerRepo);
    initRepo(nestedSubrepo);
    initRepo(selectedRepo);
    initRepo(strangerRepo);

    const ownerPubkey = "a".repeat(64);
    const strangerPubkey = "b".repeat(64);
    const gitCalls = [];
    const baseGit = createGitRunner(createHostSpawn());
    const trackingGit = async (args, opts) => {
      gitCalls.push(args);
      return baseGit(args, opts);
    };
    const host = {
      resolveDirectory: async (p) => realpathSync(p),
      repositoryFolders: async () => [realpathSync(join(configuredRoot, "alpha"))],
    };
    const ctx = {
      relay: {
        snapshot: () => ({ viewer: ownerPubkey, session: null }),
      },
    };

    // 1. Fresh channel with no Canvas: owner-mentioned checkout outside repo folders is discovered.
    const ownerFolders = createChannelFolderTracker();
    ownerFolders.observeMessage({
      channelId: "chan-owner",
      pubkey: ownerPubkey,
      content: `Working in ${ownerRepo}`,
      createdAt: 1000,
    });
    const ownerDiscovered = await discoverChannelRoots({
      ctx,
      host,
      git: trackingGit,
      channelId: "chan-owner",
      channelFolders: ownerFolders,
    });
    assert.deepEqual(
      ownerDiscovered.worktrees.map((wt) => wt.dir),
      [realpathSync(ownerRepo)],
    );

    // 2. Explicitly selected checkout outside repo folders is discovered.
    const selectedFolders = createChannelFolderTracker();
    selectedFolders.remember("chan-selected", selectedRepo, { trusted: true });
    const selectedDiscovered = await discoverChannelRoots({
      ctx,
      host,
      git: trackingGit,
      channelId: "chan-selected",
      channelFolders: selectedFolders,
    });
    assert.deepEqual(
      selectedDiscovered.worktrees.map((wt) => wt.dir),
      [realpathSync(selectedRepo)],
    );

    // 3. Unrelated participant mention produces zero Git calls and zero discovered worktrees.
    gitCalls.length = 0;
    const strangerFolders = createChannelFolderTracker();
    strangerFolders.observeMessage({
      channelId: "chan-stranger",
      pubkey: strangerPubkey,
      content: `Check out ${strangerRepo}`,
      createdAt: 1000,
    });
    const strangerDiscovered = await discoverChannelRoots({
      ctx,
      host,
      git: trackingGit,
      channelId: "chan-stranger",
      channelFolders: strangerFolders,
    });
    assert.deepEqual(strangerDiscovered.worktrees, []);
    assert.equal(gitCalls.length, 0);

    // 4. Exact matching does not widen link-supplied nested initialRoot under an owner-mentioned folder.
    const inspectedDirs = [];
    const nestedDiscovered = await discoverWorkspaceRoots({
      host,
      git: trackingGit,
      folders: [ownerRepo],
      extraRoots: [],
      trustedRoots: [realpathSync(join(configuredRoot, "alpha"))],
      exactDiscoveryFolders: [ownerRepo],
      initialRoot: nestedSubrepo,
      discoverWorktrees: async (_git, dirs) => {
        inspectedDirs.push(...dirs);
        return discoverWorktrees(baseGit, dirs);
      },
    });
    assert.deepEqual(inspectedDirs, [realpathSync(ownerRepo)]);
    assert.deepEqual(
      nestedDiscovered.worktrees.map((wt) => wt.dir),
      [realpathSync(ownerRepo)],
    );
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("repoRegistry LRU capacity and findWorktreeByRef resolve linked worktrees without Canvas folders", async () => {
  // 1. Registry retains >100 entries and refreshes recency on lookup so hot refs survive eviction.
  const backing = new Map();
  const storage = {
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => backing.set(k, v),
  };
  const registry = createRepoRegistry(storage);
  const hotRef = registry.refFor("/repos/hot-worktree");
  registry.rememberMany(Array.from({ length: 150 }, (_, i) => `/repos/wt-${i}`));
  assert.equal(registry.lookup(hotRef), "/repos/hot-worktree");
  // Touching hotRef keeps it alive when pushing past the 500-entry cap.
  registry.rememberMany(Array.from({ length: 450 }, (_, i) => `/repos/extra-${i}`));
  assert.equal(registry.lookup(hotRef), "/repos/hot-worktree");

  // 2. Uncached explicit wt_ ref pointing to a linked worktree resolves from trustedRoots (community repos).
  const tmpBase = realpathSync(mkdtempSync(join(tmpdir(), "bwv-wt-ref-")));
  try {
    const repoA = join(tmpBase, "alpha");
    const repoB = join(tmpBase, "beta");
    const wtDir = join(tmpBase, "beta-worktrees", "feature-wrap");
    mkdirSync(repoA, { recursive: true });
    mkdirSync(repoB, { recursive: true });
    mkdirSync(join(tmpBase, "beta-worktrees"), { recursive: true });

    for (const dir of [repoA, repoB]) {
      execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
      execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
      writeFileSync(join(dir, "README.md"), "hello\n");
      execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "ignore" });
      execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
    }
    execFileSync("git", ["worktree", "add", "-b", "art/wrap", wtDir], { cwd: repoB, stdio: "ignore" });

    const targetRef = opaqueRepoId(wtDir);
    const freshRegistry = createRepoRegistry(undefined);
    const hostMock = { resolveDirectory: async (p) => p };
    const git = createGitRunner((_id, opts) => {
      const child = nodeSpawn("/usr/bin/git", opts.args.slice(opts.args.indexOf("-C")), { stdio: ["ignore", "pipe", "pipe"] });
      child.stdout.on("data", (buf) => opts.onStdout?.(buf.toString("utf8")));
      child.stderr.on("data", (buf) => opts.onStderr?.(buf.toString("utf8")));
      return {
        exited: new Promise((resolve) => child.on("close", (code) => resolve(code ?? 1))),
        kill: async () => child.kill(),
      };
    });

    const resolved = await discoverWorkspaceRoots({
      host: hostMock,
      git,
      folders: [],
      extraRoots: [],
      trustedRoots: [repoA, repoB],
      requestedRef: targetRef,
      discoverWorktrees,
      findWorktreeByRef,
      repoRegistry: freshRegistry,
    });
    assert.equal(resolved.matchedRefDir, wtDir);
    assert.equal(resolved.worktrees[0]?.dir, wtDir);
    assert.equal(resolved.worktrees.some((wt) => wt.dir === repoA), false);
    assert.equal(freshRegistry.lookup(targetRef), wtDir);

    // Unknown refs still fail closed without falling back to unrelated repos.
    const unknown = await discoverWorkspaceRoots({
      host: hostMock,
      git,
      folders: [],
      extraRoots: [],
      trustedRoots: [repoA, repoB],
      requestedRef: "wt_deadbeef0000",
      discoverWorktrees,
      findWorktreeByRef,
      repoRegistry: freshRegistry,
    });
    assert.equal(unknown.matchedRefDir, "");
    assert.equal(unknown.worktrees.length, 0);
  } finally {
    rmSync(tmpBase, { recursive: true, force: true });
  }
});


test("owner folder provenance is preserved when an agent mentions the same path first", async () => {
  const tracker = createChannelFolderTracker();
  tracker.observeMessage({
    id: "m-agent",
    channelId: "ch-prov",
    pubkey: "agent-pubkey",
    createdAt: 100,
    content: "Inspecting /Users/alice/private-dir/project",
  });
  tracker.observeMessage({
    id: "m-owner",
    channelId: "ch-prov",
    pubkey: "owner-pubkey",
    createdAt: 200,
    content: "Yes, use /Users/alice/private-dir/project",
  });
  const trustedDirs = await resolveTrustedChannelFolders({
    host: { resolveDirectory: async (d) => d },
    entries: tracker.entries("ch-prov"),
    extraRoots: [],
    repoFolders: [],
    ownerPubkey: "owner-pubkey",
  });
  assert.deepEqual(trustedDirs, ["/Users/alice/private-dir/project"]);
});
