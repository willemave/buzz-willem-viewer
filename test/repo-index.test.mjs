import assert from "node:assert/strict";
import test from "node:test";
import { findFileInRepos, getRepositoryFolders, getWorkspaceFolders, watchWorkspaceFolders } from "../src/git.js";
import { createChannelFolderTracker } from "../src/composer-bridge.js";
import { discoverWorkspaceRoots, resolveDirCached, resolveSafeFilePath } from "../src/safe-fs.js";
import { opaqueRepoId } from "../src/targets.js";
import { resolveBacktickTarget, resolveGitHubNumber } from "../src/inline-links.js";
import { createRepoIndex } from "../src/repo-index.js";

test("a shorthand opens the canonical GitHub object while explicit issue links keep their destination", async () => {
  const shorthand = resolveBacktickTarget("squareup/java#520860");
  const issue = "https://github.com/squareup/java/issues/520860";
  const pull = "https://github.com/squareup/java/pull/520860";
  assert.ok(shorthand.numberedReference);
  assert.ok(!resolveBacktickTarget(issue).numberedReference);
  assert.ok(!resolveBacktickTarget("squareup/java/issues/520860").numberedReference);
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
  const options = { host, git: {}, folders: ["/repo"], approvedRoots: ["/repo"], discoverWorktrees: async () => worktrees };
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
  const host = { resolveDirectory: async (path) => path };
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
  const warm = (channelId) => index.warm({ channelId, git, host, approvedRoots: [dir] });
  const first = await warm("one");
  assert.deepEqual(first.resolveFile("src/main/opus.go"), { dir, path: "src/main/opus.go" });
  assert.equal(first.hasFile("types.go"), true);
  assert.equal(first.hasFile("api/missing/types.go"), false);
  assert.equal(first.hasFile("component.js"), false);
  assert.equal(first.primaryGitHubRepo, "", "an approved fallback is not the chat's PR repository");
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
  tracker.observeMessage({ ...message, content: "See /tmp/two" });
  tracker.remember("chat", "/tmp/one");
  tracker.remember("chat", "/tmp/one/");
  assert.equal(updates, 3);
  tracker.remember("chat", "/tmp/two");
  tracker.remember("chat", "/tmp/one");
  assert.equal(updates, 5);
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
