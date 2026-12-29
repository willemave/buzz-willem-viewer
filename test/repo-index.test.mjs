import assert from "node:assert/strict";
import test from "node:test";
import { createGitRunner, findFileInRepos, getRepositoryFolders, getWorkspaceFolders, isKnownNonGitDir, watchWorkspaceFolders } from "../src/git.js";
import { createChannelFolderTracker, createRepoRegistry, extractMessageFileHints, extractViewerRefsFromText } from "../src/composer-bridge.js";
import { discoverWorkspaceRoots, resolveDirCached, resolveSafeFilePath } from "../src/safe-fs.js";
import { opaqueRepoId, parseViewerTarget } from "../src/targets.js";
import { findInlinePathRanges, resolveBacktickTarget, resolveGitHubNumber } from "../src/inline-links.js";
import { enrichFileTargetFromMessage } from "../src/link-activation.js";
import { createPatchQueue } from "../src/patch-queue.js";
import { createRepoIndex } from "../src/repo-index.js";
import { repoPrefixMatches } from "../src/ui/FilePanel.js";

test("a shorthand opens the canonical GitHub object while explicit issue links keep their destination", async () => {
  const shorthand = resolveBacktickTarget("acme/java#520860");
  const issue = "https://github.com/acme/java/issues/520860";
  const pull = "https://github.com/acme/java/pull/520860";
  assert.ok(shorthand.numberedReference);
  assert.ok(!resolveBacktickTarget(issue).numberedReference);
  assert.ok(!resolveBacktickTarget("acme/java/issues/520860").numberedReference);
  let calls = 0;
  const host = { spawn: async (id, { args, onStdout }) => {
    calls++;
    assert.equal(id, "github-reference");
    assert.deepEqual(args, [issue]);
    onStdout(pull + "\n");
    return { exited: Promise.resolve(0) };
  }};
  const github = { prState: () => undefined };
  assert.equal(await resolveGitHubNumber(issue, null, host), issue);
  assert.equal(await resolveGitHubNumber(issue, { prState: () => ({ state: "open" }) }, host), pull);
  assert.equal(calls, 0);
  assert.deepEqual(await Promise.all([1, 2].map(() => resolveGitHubNumber(issue, github, host))), [pull, pull]);
  assert.equal(calls, 1);
});

test("the worktree picker uses Git's paths and can still open an older ref for an aliased checkout", async () => {
  const calls = [];
  const host = { resolveDirectory: async (dir) => {
    calls.push(dir);
    return dir.replace("/alias", "/physical");
  }};
  const worktrees = [{ dir: "/repo" }, { dir: "/alias" }];
  const options = { host, git: {}, folders: ["/repo"], extraRoots: ["/repo"], discoverWorktrees: async () => worktrees };
  const picker = await discoverWorkspaceRoots(options);
  assert.deepEqual(picker.worktrees, worktrees);
  assert.deepEqual(calls, ["/repo"]);
  const legacy = await discoverWorkspaceRoots({ ...options, requestedRef: opaqueRepoId("/physical") });
  assert.equal(legacy.matchedRefDir, "/physical");
  assert.ok(legacy.roots.some(({ dir }) => dir === "/physical"));

  calls.length = 0;
  assert.equal((await resolveSafeFilePath(host, "/repo", "src/index.js")).canonicalRoot, "/repo");
  assert.deepEqual(calls, ["/repo/src"]);
  assert.equal((await resolveSafeFilePath(host, "/alias", "src/index.js")).canonicalRoot, "/physical");
});

test("chat-open warming shares large checkout filenames and refreshes a switched branch", async () => {
  const dir = "/Users/test/Development/backend";
  const host = { resolveDirectory: async (path) => path, repositoryFolders: async () => [dir] };
  let head = "main";
  let scans = 0;
  const git = async (args) => {
    switch (args[2]) {
      case "rev-parse":
        return dir + "\n" + head + "\n";
      case "ls-files": {
        assert.ok(args.includes("--cached"), "large worktrees should not be walked for untracked files");
        scans++;
        const paths = Array.from({ length: 64_000 }, (_, i) => `api/${i}/types.go`);
        paths.push(`src/${head}/opus.go`, "literal\\component.js");
        return { stdout: paths.join("\0") + "\0", truncated: false };
      }
      case "for-each-ref":
        return "refs/feature\n";
      case "remote":
        return "https://github.com/test/backend.git\n";
      default:
        throw Error("Unexpected command " + args[2]);
    }
  };
  const index = createRepoIndex();
  const warm = (channelId) => index.warm({ channelId, scope: "community", git, host, repoRegistry: { dirs: () => [dir] } });
  const first = await warm("one");
  assert.deepEqual(first.resolveFile("src/main/opus.go"), { dir, path: "src/main/opus.go" });
  assert.equal(first.hasFile("types.go"), true);
  assert.equal(first.hasFile("api/missing/types.go"), false);
  assert.equal(first.hasFile("component.js"), false);
  assert.equal(first.hasDir("src/main/"), true);
  assert.equal(first.hasDir("api/0"), true);
  assert.equal(first.hasDir("w/"), false);
  assert.equal(first.primaryGitHubRepo, "", "a previously opened checkout is not the chat's PR repository");
  assert.equal(first.complete, false);
  assert.equal((await warm("two")).resolveFile("opus.go").path, "src/main/opus.go");
  assert.equal(scans, 1);
  head = "feature";
  const next = await warm("three");
  assert.equal(next.resolveFile("src/main/opus.go"), null);
  assert.equal(next.resolveFile("opus.go").path, "src/feature/opus.go");
  assert.equal(scans, 2);
});

test("overlapping directory requests share work, honor each caller's failure mode, and retry a miss", async () => {
  let probes = 0;
  const host = {
    async resolveDirectory(path) {
      if (++probes === 1) throw new Error("directory unavailable");
      return path;
    },
  };
  const path = "/repos/a";
  const [tolerant, strict] = await Promise.allSettled([
    resolveDirCached(host, path, { allowMissing: true }), resolveDirCached(host, path),
  ]);
  assert.equal(tolerant.value, "");
  assert.match(strict.reason.message, /unavailable/);
  assert.equal(probes, 1);
  assert.equal(await resolveDirCached(host, path), path);
  assert.equal(probes, 2);
  let listings = 0;
  host.repositoryFolders = async ({ scope }) => { listings++; return [scope]; };
  assert.deepEqual(await Promise.all(["a", "a", "b"].map((scope) => getRepositoryFolders(host, scope))),
    [["a"], ["a"], ["b"]]);
  assert.equal(listings, 2);
});

test("the active checkout only refreshes the index when selection, trust, or observed paths change", () => {
  const tracker = createChannelFolderTracker();
  let updates = 0;
  tracker.subscribe(() => updates++);
  const message = { id: "m", channelId: "chat", pubkey: "owner", createdAt: 1, content: "See /tmp/one" };
  tracker.observeMessage(message);
  const firstRoot = tracker.accessKeyFor("chat", "owner");
  tracker.observeMessage({ ...message, content: "See /tmp/two" });
  const bothRoots = tracker.accessKeyFor("chat", "owner");
  assert.notEqual(firstRoot, bothRoots);
  tracker.remember("chat", "/tmp/one");
  tracker.remember("chat", "/tmp/one/");
  assert.equal(updates, 3);
  tracker.remember("chat", "/tmp/two");
  tracker.remember("chat", "/tmp/one");
  assert.equal(updates, 5);
  assert.equal(tracker.accessKeyFor("chat", "owner"), bothRoots);
  assert.equal(tracker.accessKeyFor("chat", "other"), bothRoots);
  assert.deepEqual(tracker.entries("chat").map(({ path, trusted }) => [path, trusted]),
    [["/tmp/one", true], ["/tmp/two", true]]);
});

test("an exact path in a later worktree wins before fuzzy searches and leaves later batches untouched", async () => {
  const dirs = Array.from({ length: 80 }, (_, i) => "/repos/wt-" + i);
  const path = "area/opus.go";
  const probes = [];
  const git = async (args, { signal }) => {
    assert.equal(args.at(-1), ":(top,literal)" + path);
    if (args[1] === dirs[31]) {
      return new Promise((resolve) => signal.addEventListener("abort", () => resolve("")));
    }
    probes.push(args[1]);
    return args[1] === dirs[30] ? path + "\0" : "";
  };
  const hit = await findFileInRepos(git, dirs, path, { exactOnly: true });
  assert.deepEqual(hit, { dir: dirs[30], path });
  assert.ok(probes.length < dirs.length);
});


test("the chat warmer and a click share a Canvas read and honor live changes, author and session", async () => {
  let receive;
  let doc = null;
  let reads = 0;
  const session = {
    canvas: { async read() { reads++; return doc; } },
    subscribeLive(fn) {
      receive = fn;
      return () => { receive = null; };
    },
  };
  const ctx = { relay: { snapshot: () => ({ session, viewer: "owner" }) } };
  const changes = [];
  const stop = watchWorkspaceFolders(session, (id) => changes.push(id));
  const read = () => getWorkspaceFolders(ctx, "chat");
  const change = () => receive({ events: [{ kind: 40100, tags: [["h", "chat"]] }] });
  assert.deepEqual(await Promise.all([read(), read()]), [[], []]);
  assert.equal(reads, 1);
  doc = { content: "- /project", pubkey: "owner" };
  change();
  assert.deepEqual(await read(), ["/project"]);
  doc = { content: "- /different", pubkey: "someone-else" };
  change();
  assert.deepEqual(await read(), []);
  assert.deepEqual(changes, ["chat", "chat"]);
  stop();
  assert.equal(receive, null);
  doc = null;
  await read();
  assert.equal(reads, 4);
});

test("repo-index raises large-repo cap, dedupes subdirs by toplevel, skips unrelated previous dirs and non-context metadata, and strips repo prefix", async () => {
  const repoA = "/Users/test/Development/java";
  const repoB = "/Users/test/Development/toolkit";
  const unrelated = "/Users/test/Development/unrelated";
  const host = {
    resolveDirectory: async (p) => p,
    repositoryFolders: async () => [repoA, repoB, unrelated],
  };
  const calls = [];
  const git = async (args, opts) => {
    calls.push({ dir: args[1], op: args[2], limit: opts?.limit });
    const dir = args[1];
    const top = dir.startsWith(repoA) ? repoA : dir.startsWith(repoB) ? repoB : unrelated;
    switch (args[2]) {
      case "rev-parse":
        return `${top}\nabcdef1\n`;
      case "ls-files": {
        assert.equal(opts.limit, 32 * 1024 * 1024, "tracked ls-files should use 32 MiB cap");
        if (top === repoA) {
          const paths = Array.from({ length: 220_000 }, (_, i) => `svc/${i}/Service.java`);
          paths.push("svc/shared/App.java");
          return { stdout: paths.join("\0") + "\0", truncated: false };
        }
        return { stdout: "packages/src/git.js\0svc/shared/App.java\0", truncated: false };
      }
      case "for-each-ref":
        return "main\n";
      case "remote":
        return `https://github.com/acme/${top.split("/").pop()}.git\n`;
      default:
        throw new Error(`Unexpected git op ${args[2]}`);
    }
  };

  // Mention 15 subdirs of repoA plus repoB: deduping by toplevel must keep repoB inside the 12-repo cap.
  const tracker = createChannelFolderTracker();
  tracker.observeMessage({
    id: "m1",
    channelId: "ch",
    pubkey: "owner",
    createdAt: 10,
    content: [
      ...Array.from({ length: 15 }, (_, i) => `${repoA}/pkg-${i}`),
      `${repoB}/packages`,
    ].join(" "),
  });
  const ctx = { relay: { snapshot: () => ({ viewer: "owner", session: null }) } };
  const index = createRepoIndex();
  const snap = await index.warm({
    channelId: "ch",
    scope: "community",
    ctx,
    git,
    host,
    channelFolders: tracker,
    repoRegistry: { dirs: () => [unrelated] },
  });

  assert.ok(snap.hasFile("Service.java"), "220k-file repo should not truncate at 200k");
  assert.deepEqual(snap.resolveFile("java/svc/219999/Service.java"), {
    dir: repoA,
    path: "svc/219999/Service.java",
  });
  assert.deepEqual(snap.resolveFile("toolkit/packages/src/git.js"), {
    dir: repoB,
    path: "packages/src/git.js",
  });
  assert.deepEqual(snap.resolveFile("svc/shared/App.java", { preferDir: repoB }), {
    dir: repoB,
    path: "svc/shared/App.java",
  });
  assert.equal(
    calls.some((c) => c.dir === unrelated),
    false,
    "unrelated repoRegistry dirs should not warm when chat has context folders",
  );
  assert.deepEqual(repoPrefixMatches("toolkit/packages/src/git.js", [repoA, repoB]), [
    { dir: repoB, path: "packages/src/git.js" },
  ]);

  // Non-context fallback (only repoRegistry dirs) skips for-each-ref and remote get-url.
  calls.length = 0;
  const fallbackSnap = await index.warm({
    channelId: "ch-empty",
    scope: "community",
    git,
    host,
    repoRegistry: { dirs: () => [unrelated] },
  });
  assert.ok(fallbackSnap.dirs.includes(unrelated));
  assert.equal(calls.some((c) => c.op === "for-each-ref" || c.op === "remote"), false);
});

test("non-git directory cache records git 128 misses and skips them on subsequent repo searches", async () => {
  const spawns = [];
  const spawn = async (_id, { args, onStdout, onStderr }) => {
    spawns.push(args);
    const dir = args[1];
    if (dir === "/dev/not-a-repo") {
      onStderr?.("fatal: not a git repository (or any of the parent directories): .git\n");
      return { end: async () => {}, kill: async () => {}, exited: Promise.resolve(128) };
    }
    if (args.includes("ls-files") && dir === "/dev/real-repo") {
      onStdout?.("src/app.js\0");
      return { end: async () => {}, kill: async () => {}, exited: Promise.resolve(0) };
    }
    return { end: async () => {}, kill: async () => {}, exited: Promise.resolve(0) };
  };
  const git = createGitRunner(spawn);
  const first = await findFileInRepos(git, ["/dev/not-a-repo", "/dev/real-repo"], "src/app.js", { exactOnly: true });
  assert.deepEqual(first, { dir: "/dev/real-repo", path: "src/app.js" });
  assert.equal(isKnownNonGitDir(git, "/dev/not-a-repo"), true);
  assert.equal(isKnownNonGitDir(git, "/dev/real-repo"), false);

  spawns.length = 0;
  const second = await findFileInRepos(git, ["/dev/not-a-repo", "/dev/real-repo"], "src/app.js", { exactOnly: true });
  assert.deepEqual(second, { dir: "/dev/real-repo", path: "src/app.js" });
  assert.equal(
    spawns.some((args) => args[1] === "/dev/not-a-repo"),
    false,
    "cached non-git directory should not be spawned again",
  );
});

test("message-local wt_ refs and longer paths disambiguate bare filenames and feed channelFolders", () => {
  const registry = createRepoRegistry();
  const ref = registry.refFor("/Users/test/Development/toolkit-worktrees/feat-a");
  const msg =
    `Updated [View diff](viewer://diff?ref=${ref}&mode=working) touching ` +
    "`gen/proto/service.pb.go` — see `service.pb.go#L42` for the new RPC.";

  assert.deepEqual(extractViewerRefsFromText(msg), [ref]);
  const hints = extractMessageFileHints(msg);
  assert.deepEqual(hints.refs, [ref]);
  assert.ok(hints.paths.includes("gen/proto/service.pb.go"));

  const tracker = createChannelFolderTracker();
  const accessBefore = tracker.accessKeyFor("ch", "owner");
  const changed = tracker.observeMessage(
    { id: "m1", channelId: "ch", pubkey: "agent", createdAt: 100, content: msg },
    { repoRegistry: registry },
  );
  assert.equal(changed, true);
  assert.deepEqual(tracker.entries("ch").map((e) => [e.path, e.trusted]), [
    ["/Users/test/Development/toolkit-worktrees/feat-a", false],
  ]);

  assert.equal(tracker.accessKeyFor("ch", "owner"), accessBefore);
  tracker.workspaceChanged("ch");
  assert.notEqual(tracker.accessKeyFor("ch", "owner"), accessBefore);

  const parsedBare = parseViewerTarget("service.pb.go#L42");
  const enriched = enrichFileTargetFromMessage("service.pb.go#L42", parsedBare, msg, registry);
  const parsedEnriched = parseViewerTarget(enriched);
  assert.equal(parsedEnriched.path, "gen/proto/service.pb.go");
  assert.equal(parsedEnriched.line, 42);
  assert.equal(parsedEnriched.hintRef, ref);
  assert.equal(parsedEnriched.ref, undefined, "message-local ref must be a soft hintRef, not a strict ref");

  // Pending bare prose filenames emit ranges when allowPendingBare is true (before warm or when stale).
  const prose = "I just created NewWidget.tsx and updated FilePanel.js:12.";
  assert.deepEqual(
    findInlinePathRanges(prose, { repoIndex: null, allowPendingBare: true }).map((r) => prose.slice(r.start, r.end)),
    ["NewWidget.tsx", "FilePanel.js:12"],
  );
});

test("patch-queue batches up to 16 tracked modified/added/deleted files in one git spawn", async () => {
  const calls = [];
  const states = new Map();
  const samplePatch = (p) => `diff --git a/${p} b/${p}\n--- a/${p}\n+++ b/${p}\n@@ -1 +1 @@\n-a\n+b\n`;
  const fakeGit = async (args) => {
    const sep = args.indexOf("--");
    const reqPaths = args.slice(sep + 1).map((s) => s.replace(/^:\(top,literal\)/, ""));
    calls.push(reqPaths);
    return { stdout: reqPaths.map(samplePatch).join(""), truncated: false };
  };
  const queue = createPatchQueue({ onState: (p, st) => states.set(p, st) });
  queue.setRuntime(fakeGit, {});
  queue.reset({ dir: "/repo", refArgs: ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa..bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"] });

  const statuses = ["modified", "added", "deleted"];
  for (let i = 0; i < 16; i++) {
    queue.request({ path: `src/f${i}.js`, status: statuses[i % 3], untracked: false, binary: false });
  }
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(calls.length, 1, "16 tracked modified/added/deleted files should coalesce into 1 git spawn");
  assert.equal(calls[0].length, 16);
  for (let i = 0; i < 16; i++) assert.equal(states.get(`src/f${i}.js`)?.kind, "ready");
  queue.dispose();
});
