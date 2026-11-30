import assert from "node:assert/strict";
import test from "node:test";
import { findFileInRepos, getWorkspaceFolders, watchWorkspaceFolders } from "../src/git.js";
import { createRepoIndex } from "../src/repo-index.js";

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
        paths.push(`src/${head}/opus.go`);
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
