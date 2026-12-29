import assert from "node:assert/strict";
import { execFileSync, spawn as nodeSpawn } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { opaqueRepoId } from "../src/targets.js";
import {
  createGitRunner,
  discoverChannelRoots,
  discoverWorktrees,
  findFileInRepos,
  findWorktreeByRef,
  probeRegularFiles,
} from "../src/git.js";
import {
  assertRegularFile,
  discoverWorkspaceRoots,
  readLocalFile,
  resolveSafeFilePath,
} from "../src/safe-fs.js";
import { createChannelFolderTracker, createRepoRegistry } from "../src/composer-bridge.js";
import { createSettingsStore } from "../src/settings.js";
import { createFilePanel } from "../src/ui/FilePanel.js";
import manifest from "../manifest.json" with { type: "json" };
import { createHostSpawn } from "./host-spawn.mjs";

test("safe-fs: enforces parent containment and blocks leaf symlinks for relative and absolute reads", async () => {
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "bwv-safefs-")));
  const approvedDir = join(sandbox, "approved");
  const outsideDir = join(sandbox, "outside");
  execFileSync("mkdir", ["-p", approvedDir, outsideDir]);

  try {
    mkdirSync(join(approvedDir, "notes"));
    writeFileSync(join(approvedDir, "ok.md"), "# Safe\n");
    writeFileSync(join(outsideDir, "secret.txt"), "top-secret\n");
    symlinkSync(join(outsideDir, "secret.txt"), join(approvedDir, "leaf-link.md"));
    symlinkSync(outsideDir, join(approvedDir, "dir-link"));

    const git = createGitRunner(createHostSpawn());
    let readCount = 0;
    const hostMock = {
      resolveDirectory: async (p) => {
        if (!statSync(p).isDirectory()) throw new Error("Not a directory");
        return realpathSync(p);
      },
      readFile: async (p) => {
        readCount++;
        const fs = await import("node:fs/promises");
        return new Uint8Array(await fs.readFile(p));
      },
    };

    // A folder preview returns the directory without reading file bytes.
    const folderRequest = { host: hostMock, git, rawPath: "notes/", activeRoot: approvedDir, allowDirectory: true };
    const folder = await readLocalFile(folderRequest);
    assert.deepEqual(folder, { status: "folder", path: join(approvedDir, "notes"), rootDir: approvedDir });
    assert.equal(readCount, 0);
    await assert.rejects(
      readLocalFile({ ...folderRequest, rawPath: "dir-link" }),
      /Blocked symlink directory/,
    );

    // Regular relative file reads directly without a folder approval prompt.
    const ok = await readLocalFile({
      host: hostMock,
      git,
      rawPath: "ok.md",
      activeRoot: approvedDir,
      allowDirectory: true,
    });
    assert.equal(ok.status, "ok");
    assert.equal(ok.rootDir, approvedDir);
    assert.equal(new TextDecoder().decode(ok.bytes), "# Safe\n");
    assert.equal(readCount, 1);

    // Regular absolute file reads directly without a folder approval prompt.
    const okAbs = await readLocalFile({
      host: hostMock,
      git,
      rawPath: join(approvedDir, "ok.md"),
    });
    assert.equal(okAbs.status, "ok");
    assert.equal(new TextDecoder().decode(okAbs.bytes), "# Safe\n");
    assert.equal(readCount, 2);

    // Relative leaf symlink blocked before host.readFile.
    await assert.rejects(
      () =>
        readLocalFile({
          host: hostMock,
          git,
          rawPath: "leaf-link.md",
          activeRoot: approvedDir,
        }),
      /Blocked symbolic link/,
    );
    assert.equal(readCount, 2);

    // Absolute leaf symlink blocked before host.readFile.
    await assert.rejects(
      () =>
        readLocalFile({
          host: hostMock,
          git,
          rawPath: join(approvedDir, "leaf-link.md"),
          roots: [{ dir: approvedDir, label: "approved" }],
        }),
      /Blocked symbolic link/,
    );
    assert.equal(readCount, 2);

    // Symlinked parent directory escaping workspace root blocked before host.readFile.
    await assert.rejects(
      () =>
        readLocalFile({
          host: hostMock,
          git,
          rawPath: "dir-link/secret.txt",
          activeRoot: approvedDir,
        }),
      /Blocked symlink directory/,
    );
    assert.equal(readCount, 2);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});

test("safe-fs: unresolved explicit wt_ ref does not silently fall back to another workspace root", async () => {
  const repoA = "/tmp/workspace-alpha";
  const repoB = "/tmp/workspace-beta";
  const registry = createRepoRegistry(undefined);
  const hostMock = { resolveDirectory: async (p) => p };

  const unresolved = await discoverWorkspaceRoots({
    host: hostMock,
    folders: [repoA, repoB],
    extraRoots: [repoA, repoB],
    requestedRef: "wt_000000000000",
    repoRegistry: registry,
  });
  assert.equal(unresolved.roots.length, 2);
  assert.equal(unresolved.matchedRefDir, "");

  const knownRef = opaqueRepoId(repoB);
  const resolved = await discoverWorkspaceRoots({
    host: hostMock,
    folders: [repoA, repoB],
    extraRoots: [repoA, repoB],
    requestedRef: knownRef,
    repoRegistry: registry,
  });
  assert.equal(resolved.matchedRefDir, repoB);
  assert.equal(registry.lookup(knownRef), repoB);
  const directHint = await discoverWorkspaceRoots({
    host: hostMock, folders: [repoB], extraRoots: [repoB], git: {}, requestedRef: knownRef, repoRegistry: registry,
    refOnly: true, discoverWorktrees: () => assert.fail("an authorized hint should not enumerate worktrees"),
  });
  assert.equal(directHint.matchedRefDir, repoB);
  const afterRemoval = await discoverWorkspaceRoots({
    host: hostMock, folders: [repoA], extraRoots: [repoA], requestedRef: knownRef, repoRegistry: registry,
  });
  assert.equal(afterRemoval.matchedRefDir, "");
});


test("FilePanel checks ordered fastRoots before repoIndex fallback, invalidates root-order cache, and negative-caches cold misses", async () => {
  const base = mkdtempSync(join(tmpdir(), "bwv-fp-perf-"));
  try {
    const repoA = join(base, "repo-a");
    const repoB = join(base, "repo-b");
    mkdirSync(join(repoA, "src", "ui"), { recursive: true });
    mkdirSync(join(repoA, "lib", "pkg"), { recursive: true });
    mkdirSync(join(repoA, "a"), { recursive: true });
    mkdirSync(join(repoB, "pkg"), { recursive: true });
    mkdirSync(join(repoB, "src"), { recursive: true });
    writeFileSync(join(repoB, "pkg", "Widget.js"), "export const w = 'from-b';\n");
    const realA = realpathSync(repoA);
    const realB = realpathSync(repoB);

    const fileModeCalls = [];
    const lsFilesCalls = [];
    const git = async (args) => {
      if (args[2] === "file-mode") {
        fileModeCalls.push(`${args[1]}/${args[3]}`);
        const target = join(args[1], args[3]);
        if (statSync(target, { throwIfNoEntry: false })?.isFile()) {
          return `:000000 100644 0000000 1111111 A\t./${args[3]}\n`;
        }
        throw new Error("missing");
      }
      if (args[2] === "ls-files") {
        lsFilesCalls.push(args[1]);
        return "";
      }
      throw new Error(`unexpected ${args.join(" ")}`);
    };
    const host = {
      resolveDirectory: async (p) => (p === "~/.buzz" ? "" : realpathSync(p)),
      repositoryFolders: async () => [realA, realB],
      readFile: async (p) => new Uint8Array(readFileSync(p)),
    };
    const channelFolders = createChannelFolderTracker();
    channelFolders.remember("ch-perf", realA, { trusted: true });
    channelFolders.remember("ch-perf", realB, { trusted: true });

    let indexLookup = {
      dirs: [realA, realB],
      resolveFile: (p) => (p === "Widget.js" ? { dir: realB, path: "pkg/Widget.js" } : null),
    };
    const repoIndex = { lookup: () => indexLookup };

    const settingsStore = createSettingsStore();
    const runFilePanel = async (parsedPath, { channelId = "ch-perf", extraRoots } = {}) => {
      if (extraRoots !== undefined) settingsStore.update({ extraRoots });
      const states = [];
      let stateIdx = 0;
      const refs = [];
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
        settingsStore,
        repoRegistry: createRepoRegistry(),
        repoIndex,
        channelFolders,
        DocumentStage: () => null,
      });
      const render = () => {
        stateIdx = 0;
        refIdx = 0;
        effects = [];
        return FilePanel({
          parsed: { kind: "file", path: parsedPath, fileKind: "code" },
          conversation: { channelId, scope: "community:test" },
          host,
          git,
          open: () => true,
        });
      };
      render();
      for (const fn of effects) fn();
      let props = render().props;
      while (props?.loading) {
        await new Promise((resolve) => { notifyState = resolve; });
        props = render().props;
      }
      return props;
    };

    // 1. Literal hit in preferred first root takes 1 file-mode check (zero probes on repoA).
    const directHit = await runFilePanel("pkg/Widget.js");
    assert.equal(directHit.error, "");
    assert.equal(Buffer.from(directHit.bytes).toString("utf8"), "export const w = 'from-b';\n");
    assert.deepEqual(fileModeCalls, [`${realB}/pkg/Widget.js`]);

    // 2. Bare filename resolves via repoIndex without cold ls-files scan.
    fileModeCalls.length = 0;
    lsFilesCalls.length = 0;
    const bareHit = await runFilePanel("Widget.js");
    assert.equal(bareHit.error, "");
    assert.equal(Buffer.from(bareHit.bytes).toString("utf8"), "export const w = 'from-b';\n");
    assert.deepEqual(lsFilesCalls, []);

    // 3. Precedence regressions (ordered fastRoots before index fallback):
    // 3a. Preferred root A with newly created untracked file beats indexed lower-priority B.
    writeFileSync(join(realA, "src", "NewWidget.tsx"), "export const src = 'from-a';\n");
    writeFileSync(join(realB, "src", "NewWidget.tsx"), "export const src = 'from-b';\n");
    indexLookup = {
      dirs: [realA, realB],
      resolveFile: (p) => (p === "src/NewWidget.tsx" ? { dir: realB, path: "src/NewWidget.tsx" } : null),
    };
    const staleA = await runFilePanel("src/NewWidget.tsx", { channelId: "ch-order", extraRoots: [realA, realB] });
    assert.equal(staleA.error, "");
    assert.equal(Buffer.from(staleA.bytes).toString("utf8"), "export const src = 'from-a';\n");

    // 3b. Indexed preferred root A beats unindexed lower-priority B.
    writeFileSync(join(realA, "src", "Both.tsx"), "export const both = 'from-a';\n");
    writeFileSync(join(realB, "src", "Both.tsx"), "export const both = 'from-b';\n");
    indexLookup = {
      dirs: [realA],
      resolveFile: (p) => (p === "src/Both.tsx" ? { dir: realA, path: "src/Both.tsx" } : null),
    };
    const indexedA = await runFilePanel("src/Both.tsx", { channelId: "ch-order", extraRoots: [realA, realB] });
    assert.equal(indexedA.error, "");
    assert.equal(Buffer.from(indexedA.bytes).toString("utf8"), "export const both = 'from-a';\n");

    // 3c. Exact path in B beats an indexed suffix match in A.
    writeFileSync(join(realA, "lib", "pkg", "Suffix.ts"), "export const suffix = 'from-a-suffix';\n");
    writeFileSync(join(realB, "pkg", "Suffix.ts"), "export const suffix = 'from-b-exact';\n");
    indexLookup = {
      dirs: [realA, realB],
      resolveFile: (p) => (p === "pkg/Suffix.ts" ? { dir: realA, path: "lib/pkg/Suffix.ts" } : null),
    };
    const exactB = await runFilePanel("pkg/Suffix.ts", { channelId: "ch-order", extraRoots: [realA, realB] });
    assert.equal(exactB.error, "");
    assert.equal(Buffer.from(exactB.bytes).toString("utf8"), "export const suffix = 'from-b-exact';\n");

    // 3d. Literal `a/Strip.ts` in A beats an indexed stripped `Strip.ts` in A.
    writeFileSync(join(realA, "Strip.ts"), "export const strip = 'stripped';\n");
    writeFileSync(join(realA, "a", "Strip.ts"), "export const strip = 'literal-a';\n");
    indexLookup = {
      dirs: [realA],
      resolveFile: (p) => (p === "a/Strip.ts" ? { dir: realA, path: "Strip.ts" } : null),
    };
    const literalStrip = await runFilePanel("a/Strip.ts", { channelId: "ch-order", extraRoots: [realA] });
    assert.equal(literalStrip.error, "");
    assert.equal(Buffer.from(literalStrip.bytes).toString("utf8"), "export const strip = 'literal-a';\n");

    // 4. Cache invalidates immediately when workspace roots reorder or change, and expires on fixed 30 s TTL.
    writeFileSync(join(realA, "src", "Reopen.tsx"), "export const reopen = 'from-a';\n");
    writeFileSync(join(realB, "src", "Reopen.tsx"), "export const reopen = 'from-b';\n");
    indexLookup = { dirs: [realA, realB], resolveFile: () => null };
    const openAB = await runFilePanel("src/Reopen.tsx", { channelId: "ch-cache", extraRoots: [realA, realB] });
    assert.equal(Buffer.from(openAB.bytes).toString("utf8"), "export const reopen = 'from-a';\n");
    const openBA = await runFilePanel("src/Reopen.tsx", { channelId: "ch-cache", extraRoots: [realB, realA] });
    assert.equal(Buffer.from(openBA.bytes).toString("utf8"), "export const reopen = 'from-b';\n");

    // Post-remember cache key: index hit that remembers repoB still serves a 1-read cache hit on immediate reopen.
    indexLookup = {
      dirs: [realA, realB],
      resolveFile: (p) => (p === "Widget.js" ? { dir: realB, path: "pkg/Widget.js" } : null),
    };
    const firstRemember = await runFilePanel("Widget.js", { channelId: "ch-remember", extraRoots: [realA] });
    assert.equal(Buffer.from(firstRemember.bytes).toString("utf8"), "export const w = 'from-b';\n");
    fileModeCalls.length = 0;
    const secondRemember = await runFilePanel("Widget.js", { channelId: "ch-remember", extraRoots: [realA] });
    assert.equal(Buffer.from(secondRemember.bytes).toString("utf8"), "export const w = 'from-b';\n");
    assert.deepEqual(fileModeCalls, [`${realB}/pkg/Widget.js`], "reopen after rememberCheckout should hit cache in 1 read");

    // Fixed TTL: reopening at +20 s serves B from cache without sliding TTL, so +40 s picks up a new file in A.
    writeFileSync(join(realB, "src", "Late.tsx"), "export const late = 'from-b';\n");
    const realNow = Date.now;
    let fakeNow = realNow();
    Date.now = () => fakeNow;
    try {
      const t0 = await runFilePanel("src/Late.tsx", { channelId: "ch-ttl", extraRoots: [realA, realB] });
      assert.equal(Buffer.from(t0.bytes).toString("utf8"), "export const late = 'from-b';\n");

      writeFileSync(join(realA, "src", "Late.tsx"), "export const late = 'from-a';\n");
      fakeNow += 20_000;
      fileModeCalls.length = 0;
      const t20 = await runFilePanel("src/Late.tsx", { channelId: "ch-ttl", extraRoots: [realA, realB] });
      assert.equal(Buffer.from(t20.bytes).toString("utf8"), "export const late = 'from-b';\n");
      assert.deepEqual(fileModeCalls, [`${realB}/src/Late.tsx`], "warm cache hit should take 1 read");

      fakeNow += 20_000;
      const t40 = await runFilePanel("src/Late.tsx", { channelId: "ch-ttl", extraRoots: [realA, realB] });
      assert.equal(Buffer.from(t40.bytes).toString("utf8"), "export const late = 'from-a';\n");
    } finally {
      Date.now = realNow;
    }

    // 5. Missing file runs cold scan once, then 60 s negative cache skips all-repo scan on repeat open.
    settingsStore.update({ extraRoots: [] });
    const repoC = join(base, "repo-c");
    mkdirSync(repoC, { recursive: true });
    const realC = realpathSync(repoC);
    host.repositoryFolders = async () => [realA, realB, realC];
    lsFilesCalls.length = 0;
    const miss1 = await runFilePanel("NoSuchFile.js");
    assert.ok(miss1.error);
    assert.ok(lsFilesCalls.includes(realC), "first cold miss should scan unindexed repo-c");

    lsFilesCalls.length = 0;
    const miss2 = await runFilePanel("NoSuchFile.js");
    assert.ok(miss2.error);
    assert.equal(lsFilesCalls.includes(realC), false, "second miss within 60 s should skip all-repo scan for repo-c");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("manifest git-read file-mode and probe enforce security guards and POSIX parity", async () => {
  const spawn = createHostSpawn();
  const git = createGitRunner(spawn);
  const base = mkdtempSync(join(tmpdir(), "bwv-manifest-m123-"));
  try {
    const realBase = realpathSync(base);
    const work = join(realBase, "work");
    const sub = join(work, "sub dir");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(work, "plain.txt"), "hello\n");
    writeFileSync(join(work, "run.sh"), "#!/bin/sh\necho hi\n");
    chmodSync(join(work, "run.sh"), 0o755);
    writeFileSync(join(sub, "spaced file.txt"), "ok\n");
    symlinkSync(join(work, "plain.txt"), join(work, "link.txt"));
    symlinkSync(join(work, "missing-target.txt"), join(work, "broken-link.txt"));

    // M2 file-mode parity: regular 100644, executable 100755, symlink & broken symlink 120000.
    const plainMode = await git(["-C", work, "file-mode", "plain.txt"]);
    assert.match(plainMode, /^:000000 100644 /);
    const execMode = await git(["-C", work, "file-mode", "run.sh"]);
    assert.match(execMode, /^:000000 100755 /);
    const linkMode = await git(["-C", work, "file-mode", "link.txt"]);
    assert.match(linkMode, /^:000000 120000 /);
    const brokenMode = await git(["-C", work, "file-mode", "broken-link.txt"]);
    assert.match(brokenMode, /^:000000 120000 /);

    // assertRegularFile accepts regular & executable files and blocks symlinks (including broken).
    await assertRegularFile(git, join(work, "plain.txt"));
    await assertRegularFile(git, join(work, "run.sh"));
    await assert.rejects(() => assertRegularFile(git, join(work, "link.txt")), /Blocked symbolic link/);
    await assert.rejects(() => assertRegularFile(git, join(work, "broken-link.txt")), /Blocked symbolic link/);

    // file-mode rejects directories, missing files, traversal/slash names, relative $dir, and extra args.
    for (const [args, codes] of [
      [["-C", work, "file-mode", "sub dir"], [65]],
      [["-C", work, "file-mode", "nope.txt"], [65]],
      [["-C", work, "file-mode", "sub dir/spaced file.txt"], [64]],
      [["-C", work, "file-mode", ".."], [64]],
      [["-C", work, "file-mode", "."], [64]],
      [["-C", work, "file-mode", ""], [64]],
      [["-C", work, "file-mode", "plain.txt", "extra"], [64]],
      [["-C", "relative/dir", "file-mode", "plain.txt"], [64]],
    ]) {
      const child = await spawn("git-read", { args });
      assert.ok(codes.includes(await child.exited), `file-mode expected ${codes} for ${args.join(" ")}`);
    }

    // M3 probe: returns regular non-symlink files (including spaces), ignores traversal/symlinks/dirs.
    const probeIn = [
      "plain.txt",
      "run.sh",
      "sub dir/spaced file.txt",
      "link.txt",
      "broken-link.txt",
      "sub dir",
      "missing.txt",
      "",
      "/etc/hosts",
      "..",
      "../work/plain.txt",
      "sub dir/../plain.txt",
      ".",
      "./plain.txt",
      "sub dir/./spaced file.txt",
    ].join("\n") + "\n";
    const probeOut = await git(["-C", work, "probe"], { stdin: probeIn });
    assert.deepEqual(probeOut.trim().split("\n"), ["plain.txt", "run.sh", "sub dir/spaced file.txt"]);

    // M3 probe rejects shallow/relative/traversal/double-slash dirs, extra args, and nonexistent dirs.
    for (const [args, codes] of [
      [["-C", "/", "probe"], [64]],
      [["-C", "/tmp", "probe"], [64]],
      [["-C", "relative/dir", "probe"], [64]],
      [["-C", `${realBase}/work/../work`, "probe"], [64]],
      [["-C", `${realBase}/work/.`, "probe"], [64]],
      [["-C", `${realBase}//work`, "probe"], [64]],
      [["-C", work, "probe", "extra"], [64]],
      [["-C", join(realBase, "does-not-exist"), "probe"], [65]],
    ]) {
      const child = await spawn("git-read", { args });
      await child.end("plain.txt\n");
      assert.ok(codes.includes(await child.exited), `probe expected ${codes} for ${args.join(" ")}`);
    }

    // M3 probe caps stdin at 256 lines (line 257 is ignored even when it exists).
    const lines257 = [...Array.from({ length: 256 }, (_, i) => `miss-${i}.txt`), "plain.txt"];
    const cappedOut = await git(["-C", work, "probe"], { stdin: `${lines257.join("\n")}\n` });
    assert.equal(cappedOut, "");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("probeRegularFiles batches sibling repos into one spawn and FilePanel finds non-git/gitignored files via probe", async () => {
  const realSpawn = createHostSpawn();
  const calls = [];
  const countingSpawn = async (program, options = {}) => {
    calls.push(options.args || []);
    return realSpawn(program, options);
  };
  const git = createGitRunner(countingSpawn);
  const base = mkdtempSync(join(tmpdir(), "bwv-probe-fp-"));
  try {
    const realBase = realpathSync(base);
    const dirs = [];
    for (let i = 0; i < 12; i++) {
      const d = join(realBase, `repo-${String(i).padStart(2, "0")}`);
      mkdirSync(join(d, "notes"), { recursive: true });
      dirs.push(d);
    }
    // Place a regular file in repo-09 (non-git!) and a symlink in repo-03.
    writeFileSync(join(dirs[9], "notes", "plan.md"), "# Plan\n");
    symlinkSync(join(dirs[9], "notes", "plan.md"), join(dirs[3], "notes", "plan.md"));

    // 1. probeRegularFiles collapses all 12 sibling repos into 1 single spawn and skips the symlink in repo-03.
    calls.length = 0;
    const probed = await probeRegularFiles(
      git,
      dirs.map((dir) => ({ dir, path: "notes/plan.md" })),
    );
    assert.deepEqual(probed, [{ dir: dirs[9], path: "notes/plan.md" }]);
    assert.equal(calls.length, 1, `expected 1 probe spawn across 12 repos, got ${calls.length}`);
    assert.deepEqual(calls[0], ["-C", realBase, "probe"]);

    // 2. probeRegularFiles returns null gracefully when git does not support probe.
    const oldGit = async () => {
      throw new Error("git exited with code 64");
    };
    assert.equal(await probeRegularFiles(oldGit, [{ dir: dirs[9], path: "notes/plan.md" }]), null);

    // 3. FilePanel finds the non-git multi-segment file across repositoryFolders via 1 probe spawn (zero ls-files).
    calls.length = 0;
    const host = {
      resolveDirectory: async (p) => (p === "~/.buzz" ? "" : realpathSync(p)),
      repositoryFolders: async () => dirs,
      readFile: async (p) => new Uint8Array(readFileSync(p)),
    };
    const states = [];
    let stateIdx = 0;
    const refs = [];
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
      repoIndex: { lookup: () => null },
      channelFolders: createChannelFolderTracker(),
      DocumentStage: () => null,
    });
    const render = () => {
      stateIdx = 0;
      refIdx = 0;
      effects = [];
      return FilePanel({
        parsed: { kind: "file", path: "notes/plan.md", fileKind: "markdown" },
        conversation: { channelId: "ch-probe", scope: "community:test" },
        host,
        git,
        open: () => true,
      });
    };
    render();
    for (const fn of effects) fn();
    let props = render().props;
    while (props?.loading) {
      await new Promise((resolve) => { notifyState = resolve; });
      props = render().props;
    }
    assert.equal(props.error, "");
    assert.equal(Buffer.from(props.bytes).toString("utf8"), "# Plan\n");
    const ops = calls.map((a) => a[2]);
    assert.ok(ops.includes("probe"), `expected probe op, got ${ops}`);
    assert.equal(ops.includes("ls-files"), false, `should not spawn ls-files when probe hits (ops: ${ops})`);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
