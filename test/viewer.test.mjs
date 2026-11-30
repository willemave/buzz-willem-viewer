import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { spawn as nodeSpawn } from "node:child_process";

import {
  browserDestination,
  buildAttachmentTarget,
  buildBrowserTarget,
  buildDiffTarget,
  buildFileTarget,
  classifyAttachment,
  classifyPath,
  clearLocalBranches,
  countPatchFiles,
  extractChatDiffs,
  findInlinePathRanges,
  isBrowsableWebUrl,
  isJsonAttachment,
  isPathInsideRoot,
  isViewableAttachment,
  opaqueRepoId,
  parseViewerTarget,
  rememberLocalBranch,
  resolveBacktickTarget,
  resolveInsideRoot,
  splitPatchByFile,
  stripLineAnchor,
  summarizePatchFiles,
} from "../src/targets.js";
import { parseTrailingLineRef } from "../src/inline-links.js";
import { parseGitHubRemote, createRepoIndex } from "../src/repo-index.js";
import { parseTarEntries, parseZipEntries } from "../src/archive.js";
import { createCommentStrip } from "../src/ui/CommentStrip.js";
import { createPatchQueue } from "../src/patch-queue.js";
import { parseKvEntries } from "../src/ui/RichViews.js";
import {
  filterJsonValue,
  parseCsvDetailed,
  parseJsonContent,
  shouldDefaultExpandJsonNode,
  stripJsonComments,
} from "../src/ui/StructuredViews.js";
import {
  buildUntrackedPatch,
  createGitRunner,
  discoverGitRepos,
  discoverWorktrees,
  findFileInRepos,
  findFileInRepositoryWorktrees,
  getRepositoryFolders,
  listDiffFiles,
  loadFilePatch,
  parseCanvasFolders,
  validateGitRef,
} from "../src/git.js";
import {
  discoverWorkspaceRoots,
  inferRepositoriesRoot,
  readApprovedLocalFile,
  resolveSafeFilePath,
  resolveTrustedChannelFolders,
} from "../src/safe-fs.js";
import {
  createChannelFolderTracker,
  createComposerBridge,
  createRepoRegistry,
  extractLocalPathsFromText,
  formatCommentBlock,
  openInSystemApp,
} from "../src/composer-bridge.js";
import { createSettingsStore, MAX_APPROVED_ROOTS } from "../src/settings.js";
import { disposeHighlighter, getCachedCodeTokens, highlightCodeLines, resolveSupportedLang } from "../src/pierre.js";
import { cleanupPdfWorker, createPdfPageTextController, loadPdfJs } from "../src/pdf-viewer.js";
import { computeCodeWindow, findMatchingLines } from "../src/ui/CodeView.js";
import { clearAllCommentStores, commentStore } from "../src/ui/comments.js";
import { isImmutableComparison, resolveWorktreeSelector } from "../src/ui/DiffPanel.js";
import { createDiffWorkspace } from "../src/ui/DiffWorkspace.js";

function createHostSpawn() {
  return async function hostSpawn(program, options = {}) {
    const child = nodeSpawn(program, options.args || [], {
      cwd: options.cwd === "~" ? process.env.HOME || tmpdir() : options.cwd,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", ...(options.env || {}) },
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => options.onStdout?.(d));
    child.stderr.on("data", (d) => options.onStderr?.(d));
    const exited = new Promise((resolve) => child.on("close", (code) => resolve(code)));
    return {
      async write(data) {
        child.stdin.write(data);
      },
      async end(data) {
        if (data) child.stdin.write(data);
        child.stdin.end();
      },
      async kill() {
        child.kill("SIGKILL");
      },
      exited,
    };
  };
}

test("targets: classifies all supported file types and line anchors", () => {
  assert.equal(classifyPath("changes.patch"), "diff");
  assert.equal(classifyPath("docs/PLAN.md"), "markdown");
  assert.equal(classifyPath("report.pdf"), "pdf");
  assert.equal(classifyPath("preview/index.html"), "html");
  assert.equal(classifyPath("data/config.json"), "json");
  assert.equal(classifyPath("metrics.csv"), "csv");
  assert.equal(classifyPath("mock.png"), "image");
  assert.equal(classifyPath("diagram.svg"), "svg");
  assert.equal(classifyPath("analysis.ipynb"), "notebook");
  assert.equal(classifyPath("server.log"), "log");
  assert.equal(classifyPath("Info.plist"), "xml");
  assert.equal(classifyPath(".env.local"), "kv");
  assert.equal(classifyPath("bundle.tar.gz"), "archive");
  assert.equal(classifyPath("spec.docx"), "docx");
  assert.equal(classifyPath("sheet.xlsx"), "xlsx");
  assert.equal(classifyPath("Dockerfile"), "code");
  assert.equal(classifyPath("Makefile"), "code");
  assert.equal(classifyPath("demo.mp4"), "video");
  assert.equal(classifyPath("clip.mp3"), "audio");
  assert.equal(classifyPath("src/index.tsx"), "code");
  assert.equal(classifyPath("archive.bin"), "unknown");

  assert.deepEqual(stripLineAnchor("src/app.ts#L10-L24"), {
    path: "src/app.ts",
    line: 10,
    endLine: 24,
  });
  assert.deepEqual(stripLineAnchor("./src/app.ts:42"), {
    path: "./src/app.ts",
    line: 42,
    endLine: undefined,
  });
});

test("targets: parses diff, file, relative, file://, and web targets safely", () => {
  const diffUrl = buildDiffTarget({
    repo: "/tmp/repo",
    mode: "branch",
    base: "main",
    head: "HEAD",
    files: ["src/a.ts", "src/b.ts"],
    file: "src/a.ts",
    line: 15,
  });
  const parsedDiff = parseViewerTarget(diffUrl);
  assert.equal(parsedDiff.kind, "diff");
  assert.equal(parsedDiff.repo, "/tmp/repo");
  assert.equal(parsedDiff.mode, "branch");
  assert.deepEqual(parsedDiff.files, ["src/a.ts", "src/b.ts"]);
  assert.equal(parsedDiff.line, 15);

  const rel = parseViewerTarget("./docs/spec.md#L12");
  assert.equal(rel.kind, "file");
  assert.equal(rel.fileKind, "markdown");
  assert.equal(rel.path, "./docs/spec.md");
  assert.equal(rel.line, 12);

  const fileUrl = parseViewerTarget("file:///Users/willem/my%20doc.pdf");
  assert.equal(fileUrl.kind, "file");
  assert.equal(fileUrl.fileKind, "pdf");
  assert.equal(fileUrl.path, "/Users/willem/my doc.pdf");

  const web = parseViewerTarget("https://diffs.com/docs");
  assert.equal(web.kind, "browser");
  assert.equal(web.url, "https://diffs.com/docs");

  // Reject reserved internal panel hosts and URLs with embedded credentials.
  assert.equal(isBrowsableWebUrl("https://changeset.buzz.changesets.invalid/?turn=1"), false);
  assert.equal(isBrowsableWebUrl("https://user:secret@example.org/"), false);
  assert.equal(parseViewerTarget("https://changeset.buzz.changesets.invalid/?turn=1"), null);
});

test("targets: blocks path traversal and sibling-prefix escapes", () => {
  assert.equal(resolveInsideRoot("/repo/app", "src/index.ts"), "/repo/app/src/index.ts");
  assert.equal(resolveInsideRoot("/repo/app", "./a/../b.ts"), "/repo/app/b.ts");
  assert.equal(resolveInsideRoot("/repo/app", "../../etc/passwd"), null);
  assert.equal(isPathInsideRoot("/repo/app-evil/secret.txt", "/repo/app"), false);
  assert.equal(isPathInsideRoot("/repo/app/src/ok.ts", "/repo/app"), true);
});

test("targets: detects inline prose paths without false positives on URLs or bare domains", () => {
  const prose =
    "Check ./src/viewer.ts:42 and /Users/willem/spec.pdf but ignore https://diffs.com/a.ts and localhost/index.html and foo.com/app.js";
  const ranges = findInlinePathRanges(prose);
  const tokens = ranges.map((r) => prose.slice(r.start, r.end));
  assert.deepEqual(tokens, ["./src/viewer.ts:42", "/Users/willem/spec.pdf"]);
});

test("targets: resolves inline backtick targets without false positives on MIME types, repos, or hashes", () => {
  const mdHit = resolveBacktickTarget("/Users/willem/.buzz/AGENTS.md");
  assert.equal(mdHit?.kind, "file");
  assert.equal(mdHit?.parsed?.fileKind, "markdown");
  assert.equal(mdHit?.target, "/Users/willem/.buzz/AGENTS.md");

  const codeHit = resolveBacktickTarget("src/ui/DiffPanel.js:42");
  assert.equal(codeHit?.kind, "file");
  assert.equal(codeHit?.parsed?.line, 42);
  assert.equal(codeHit?.target, "src/ui/DiffPanel.js:42");

  const bareFileHit = resolveBacktickTarget("check-plugin.ts");
  assert.equal(bareFileHit?.kind, "file");
  assert.equal(bareFileHit?.parsed?.fileKind, "code");

  const jsonHit = resolveBacktickTarget("data/events.jsonl");
  assert.equal(jsonHit?.kind, "file");
  assert.equal(jsonHit?.parsed?.fileKind, "json");

  const webHit = resolveBacktickTarget("https://github.com/willemave/buzz-willem-viewer");
  const literal = "https://blockcell.sqprod.co/sites/report/?v=2#results!";
  assert.equal(resolveBacktickTarget(literal)?.target, literal);
  assert.equal(webHit?.kind, "browser");
  assert.equal(webHit?.target, "https://github.com/willemave/buzz-willem-viewer");

  // Disabling local file opening keeps web URLs clickable while skipping local paths.
  assert.equal(resolveBacktickTarget("/Users/willem/.buzz/AGENTS.md", { allowLocal: false }), null);
  assert.equal(
    resolveBacktickTarget("https://diffs.com", { allowLocal: false })?.target,
    "https://diffs.com/",
  );

  // Reject hashes, MIME types, prefixed branch names (feat/…), slash commands, routes, regexes, media embeds, and multiline text.
  assert.equal(resolveBacktickTarget("ad9980c"), null);
  assert.equal(resolveBacktickTarget("application/json"), null);
  // owner/repo opens GitHub (even when allowLocal is false); branches, .git-only, and folders stay plain code.
  assert.equal(
    resolveBacktickTarget("willemave/buzz-willem-viewer")?.target,
    "https://github.com/willemave/buzz-willem-viewer",
  );
  assert.equal(
    resolveBacktickTarget("willemave/buzz-willem-viewer", { allowLocal: false })?.target,
    "https://github.com/willemave/buzz-willem-viewer",
  );
  assert.equal(
    resolveBacktickTarget("willemave/buzz-willem-viewer#42")?.target,
    "https://github.com/willemave/buzz-willem-viewer/issues/42",
  );
  assert.equal(
    resolveBacktickTarget("willemave/buzz-willem-viewer", { beforeText: "installed from " })?.target,
    "https://github.com/willemave/buzz-willem-viewer",
  );
  assert.equal(
    resolveBacktickTarget("willemave/buzz-willem-viewer", { beforeText: "cloned from " })?.target,
    "https://github.com/willemave/buzz-willem-viewer",
  );
  assert.equal(
    resolveBacktickTarget("willemave/buzz-willem-viewer", { beforeText: "opened a PR on " })?.target,
    "https://github.com/willemave/buzz-willem-viewer",
  );
  assert.equal(
    resolveBacktickTarget("alice/fix-header", { beforeText: "Check the repo. Work is on " }),
    null,
  );
  assert.equal(resolveBacktickTarget("vader/comment-highlights"), null);
  assert.equal(resolveBacktickTarget("art/release-cleanup"), null);
  assert.equal(resolveBacktickTarget("daneel/viewer-git-review"), null);
  assert.equal(
    resolveBacktickTarget("alice/comment-highlights", { beforeText: "both of my tracks are in on " }),
    null,
  );
  assert.equal(
    resolveBacktickTarget("alice/comment-highlights", { beforeText: "Picked up d2e9479 (" }),
    null,
  );
  assert.equal(
    resolveBacktickTarget("alice/fix-header", { beforeText: "the plugin branch " }),
    null,
  );
  assert.equal(
    resolveBacktickTarget("alice/fix-header", { beforeText: "pushed to " }),
    null,
  );
  assert.equal(
    resolveBacktickTarget("alice/fix-header", { afterText: " branch is green" }),
    null,
  );
  rememberLocalBranch("alice/local-wt-branch");
  assert.equal(resolveBacktickTarget("alice/local-wt-branch"), null);
  clearLocalBranches();
  assert.equal(
    resolveBacktickTarget("alice/local-wt-branch")?.target,
    "https://github.com/alice/local-wt-branch",
  );
  assert.equal(resolveBacktickTarget("foo/.git"), null);
  assert.equal(resolveBacktickTarget("feat/foo"), null);
  assert.equal(resolveBacktickTarget("src/ui"), null);
  assert.equal(resolveBacktickTarget("/help"), null);
  assert.equal(resolveBacktickTarget("/api/v1/users"), null);
  assert.equal(resolveBacktickTarget("/^[a-z]+$/i"), null);
  assert.equal(resolveBacktickTarget("// comment"), null);
  assert.equal(resolveBacktickTarget("line1\nline2"), null);
  assert.equal(
    resolveBacktickTarget(`https://willemsavenue.communities.buzz.xyz/media/${"a".repeat(64)}.png`),
    null,
  );
});

test("json: detects JSON attachments, parses JSON/JSONL, and filters keys and values safely", async () => {
  assert.equal(isJsonAttachment({ kind: "file", name: "report.json" }), true);
  assert.equal(isJsonAttachment({ kind: "file", name: "trace.jsonl" }), true);
  assert.equal(isJsonAttachment({ kind: "file", name: "stream.ndjson" }), true);
  assert.equal(isJsonAttachment({ kind: "file", name: "map.geojson" }), true);
  assert.equal(isJsonAttachment({ kind: "file", name: "payload", mime: "application/json; charset=utf-8" }), true);
  assert.equal(isJsonAttachment({ kind: "file", name: "notes.txt", mime: "text/plain" }), false);
  assert.equal(isJsonAttachment({ kind: "image", name: "card.json" }), false);

  // Viewable attachment classification covers Markdown (even with octet-stream/.bin upload), PDF, HTML, CSV, diff, JSON, and code.
  assert.equal(
    classifyAttachment({
      kind: "file",
      name: "VIEWER_SCROLL_AUDIT.md",
      mime: "application/octet-stream",
      url: "https://example.test/media/762dad05.bin",
    }),
    "markdown",
  );
  assert.equal(classifyAttachment({ kind: "file", name: "spec.pdf" }), "pdf");
  assert.equal(classifyAttachment({ kind: "file", name: "report.html" }), "html");
  assert.equal(classifyAttachment({ kind: "file", name: "metrics.csv" }), "csv");
  assert.equal(classifyAttachment({ kind: "file", name: "change.patch" }), "diff");
  assert.equal(classifyAttachment({ kind: "file", name: "notes.txt" }), "code");
  assert.equal(classifyAttachment({ kind: "file", name: "script", mime: "text/x-python" }), "code");
  assert.equal(classifyAttachment({ kind: "file", name: "styles", mime: "text/css; charset=utf-8" }), "code");
  assert.equal(isViewableAttachment({ kind: "file", name: "VIEWER_SCROLL_AUDIT.md" }), true);
  assert.equal(isViewableAttachment({ kind: "file", name: "archive.zip", mime: "application/zip" }), true);
  assert.equal(isViewableAttachment({ kind: "file", name: "report.docx" }), true);
  assert.equal(isViewableAttachment({ kind: "file", name: "disk.dmg", mime: "application/octet-stream" }), false);
  assert.equal(isViewableAttachment({ kind: "image", name: "shot.png" }), false);

  const attTarget = buildAttachmentTarget("msg1:https://relay.test/a.json");
  assert.deepEqual(parseViewerTarget(attTarget), {
    kind: "attachment",
    id: "msg1:https://relay.test/a.json",
    raw: attTarget,
  });
  assert.equal(parseViewerTarget("viewer://attachment/%E0%A4%A"), null);

  const obj = parseJsonContent('{"user":{"name":"Willem","role":"owner"},"items":[1,2,3]}', "data.json");
  assert.equal(obj.ok, true);
  assert.equal(obj.format, "json");

  const filteredByVal = filterJsonValue(obj.data, "willem");
  assert.equal(filteredByVal.matched, true);
  assert.deepEqual(filteredByVal.value, { user: { name: "Willem" } });

  const filteredByKey = filterJsonValue(obj.data, "items");
  assert.equal(filteredByKey.matched, true);
  assert.deepEqual(filteredByKey.value, { items: [1, 2, 3] });

  assert.equal(filterJsonValue(obj.data, "nonexistent").matched, false);

  // Preserves literal "__proto__" key as an own property without mutating prototype chain.
  const protoParsed = parseJsonContent('{"__proto__":{"polluted":true},"safe":1}', "proto.json");
  const protoFiltered = filterJsonValue(protoParsed.data, "polluted");
  assert.equal(protoFiltered.matched, true);
  assert.equal(Object.prototype.hasOwnProperty.call(protoFiltered.value, "__proto__"), true);
  assert.equal(Object.getPrototypeOf(protoFiltered.value), Object.prototype);

  // Single-record and multi-record .jsonl both stay consistently formatted as "jsonl".
  const singleJsonl = parseJsonContent('{"id":1}', "single.jsonl");
  assert.equal(singleJsonl.ok, true);
  assert.equal(singleJsonl.format, "jsonl");
  assert.deepEqual(singleJsonl.data, [{ id: 1 }]);

  const ndjson = parseJsonContent('{"id":1,"ok":true}\n{"id":2,"ok":false}\n', "events.jsonl");
  assert.equal(ndjson.ok, true);
  assert.equal(ndjson.format, "jsonl");
  assert.equal(ndjson.data.length, 2);
  assert.equal(ndjson.data[1].ok, false);

  assert.equal(parseJsonContent("{broken json", "bad.json").ok, false);

  // Wide JSON children stay collapsed by default so large arrays mount cheaply.
  assert.equal(shouldDefaultExpandJsonNode(0, 200, 0), true);
  assert.equal(shouldDefaultExpandJsonNode(1, 5, 8), true);
  assert.equal(shouldDefaultExpandJsonNode(1, 200, 200), false);
  assert.equal(shouldDefaultExpandJsonNode(1, 3, 200), false);
  assert.equal(shouldDefaultExpandJsonNode(2, 2, 2), false);

  // openInSystemApp blocks executable launcher extensions before spawning.
  let spawnCalls = 0;
  const blocked = await openInSystemApp(
    { spawn: async () => { spawnCalls++; } },
    "/tmp/evil.command",
    { git: async () => "" },
  );
  assert.equal(blocked.ok, false);
  assert.equal(spawnCalls, 0);
});

test("targets: extracts and summarizes multi-file chat diff blocks", () => {
  const msg = [
    "Here is the patch:",
    "```diff",
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,2 +1,2 @@",
    "-const x = 1;",
    "+const x = 2;",
    " export { x };",
    "diff --git a/src/b.ts b/src/b.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/src/b.ts",
    "@@ -0,0 +1,1 @@",
    "+export const y = 3;",
    "```",
  ].join("\n");

  const blocks = extractChatDiffs(msg);
  assert.equal(blocks.length, 1);
  const files = summarizePatchFiles(blocks[0]);
  assert.equal(files.length, 2);
  assert.equal(files[0].path, "src/a.ts");
  assert.equal(files[0].additions, 1);
  assert.equal(files[0].deletions, 1);
  assert.equal(files[1].path, "src/b.ts");
  assert.equal(files[1].status, "added");
  assert.equal(files[1].additions, 1);
});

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
    const untrackedPatch = await loadFilePatch(git, hostMock, working.comparison, untrackedFile);
    assert.equal(untrackedPatch.binary, false);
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
    '<!-- buzz-session-workspace:v1 {"folders":["/Users/willem/My Repos/app"]} -->',
    "## Project folders",
    "- `/Users/willem/.buzz/REPOS/buzz-app`",
    "- ~/projects/demo",
    "- ../escape/should-be-ignored",
  ].join("\n");
  assert.deepEqual(parseCanvasFolders(managed), [
    "/Users/willem/My Repos/app",
    "/Users/willem/.buzz/REPOS/buzz-app",
    "~/projects/demo",
  ]);
  assert.equal(validateGitRef("feature/viewer-1"), "feature/viewer-1");
  assert.throws(() => validateGitRef("--output=/tmp/pwn"), /Invalid git ref/);
  assert.throws(() => validateGitRef("main..HEAD"), /Invalid git ref/);
  assert.throws(() => validateGitRef("HEAD@{0}"), /Invalid git ref/);
});

test("safe-fs: enforces approval, parent containment, and blocks leaf symlinks for relative and absolute reads", async () => {
  const sandbox = realpathSync(mkdtempSync(join(tmpdir(), "bwv-safefs-")));
  const approvedDir = join(sandbox, "approved");
  const outsideDir = join(sandbox, "outside");
  execFileSync("mkdir", ["-p", approvedDir, outsideDir]);

  try {
    writeFileSync(join(approvedDir, "ok.md"), "# Safe\n");
    writeFileSync(join(outsideDir, "secret.txt"), "top-secret\n");
    symlinkSync(join(outsideDir, "secret.txt"), join(approvedDir, "leaf-link.md"));
    symlinkSync(outsideDir, join(approvedDir, "dir-link"));

    const git = createGitRunner(createHostSpawn());
    let readCount = 0;
    const hostMock = {
      resolveDirectory: async (p) => realpathSync(p),
      readFile: async (p) => {
        readCount++;
        const fs = await import("node:fs/promises");
        return new Uint8Array(await fs.readFile(p));
      },
    };

    // Unapproved folder prompts before reading disk.
    const needApproval = await readApprovedLocalFile({
      host: hostMock,
      git,
      rawPath: "ok.md",
      activeRoot: approvedDir,
      approvedRoots: [],
    });
    assert.equal(needApproval.status, "needs-approval");
    assert.equal(readCount, 0);

    // Approved regular file reads cleanly.
    const ok = await readApprovedLocalFile({
      host: hostMock,
      git,
      rawPath: "ok.md",
      activeRoot: approvedDir,
      approvedRoots: [approvedDir],
    });
    assert.equal(ok.status, "ok");
    assert.equal(new TextDecoder().decode(ok.bytes), "# Safe\n");
    assert.equal(readCount, 1);

    // Relative leaf symlink blocked before host.readFile.
    await assert.rejects(
      () =>
        readApprovedLocalFile({
          host: hostMock,
          git,
          rawPath: "leaf-link.md",
          activeRoot: approvedDir,
          approvedRoots: [approvedDir],
        }),
      /Blocked symbolic link/,
    );
    assert.equal(readCount, 1);

    // Absolute leaf symlink blocked before host.readFile.
    await assert.rejects(
      () =>
        readApprovedLocalFile({
          host: hostMock,
          git,
          rawPath: join(approvedDir, "leaf-link.md"),
          roots: [{ dir: approvedDir, label: "approved" }],
          approvedRoots: [approvedDir],
        }),
      /Blocked symbolic link/,
    );
    assert.equal(readCount, 1);

    // Symlinked parent directory escaping approved root blocked before host.readFile.
    await assert.rejects(
      () =>
        readApprovedLocalFile({
          host: hostMock,
          git,
          rawPath: "dir-link/secret.txt",
          activeRoot: approvedDir,
          approvedRoots: [approvedDir],
        }),
      /Blocked symlink directory/,
    );
    assert.equal(readCount, 1);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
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

  // A top-level channel/Solo message rootId (never mounted as a thread composer) delivers to the active channel draft.
  const topLevelMessageLink = await bridge.deliver({
    scope: "scope-a",
    channelId: "chan-1",
    threadRootId: "top-level-message-id",
    text: block,
    host: { writeClipboardText: async (t) => (copied = t) },
  });
  assert.equal(topLevelMessageLink.mode, "composer");
  assert.equal(topLevelMessageLink.destination, "channel");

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
  const fileUrl = buildFileTarget({ path: "src/app.ts", ref: opaqueRepoId("/Users/willem/repo"), line: 10 });
  assert.ok(!fileUrl.includes("/Users/willem"));
  assert.equal(parseViewerTarget(fileUrl).ref, opaqueRepoId("/Users/willem/repo"));

  // Different scope never matches scope-a.
  const wrongScope = await bridge.deliver({
    scope: "scope-b",
    channelId: "chan-1",
    text: block,
    host: { writeClipboardText: async (t) => (copied = t) },
  });
  assert.equal(wrongScope.mode, "clipboard");
});

test("settings: persists, normalizes, and resets defaults", () => {
  const backing = new Map();
  const storage = {
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => backing.set(k, v),
  };
  const store = createSettingsStore(storage);
  assert.equal(store.snapshot().openWebLinksInViewer, true);
  assert.deepEqual(store.snapshot().systemBrowserHosts, ["blockcell.sqprod.co"]);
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
  store.update({ openWebLinksInViewer: false, defaultDiffStyle: "split", extraRoots: ["  ~/repo  ", ""] });
  assert.equal(store.snapshot().openWebLinksInViewer, false);
  assert.equal(store.snapshot().defaultDiffStyle, "split");
  assert.deepEqual(store.snapshot().extraRoots, ["~/repo"]);
  store.reset();
  assert.deepEqual(store.snapshot().systemBrowserHosts, ["blockcell.sqprod.co"]);
  assert.equal(store.snapshot().openWebLinksInViewer, true);
  assert.equal(store.snapshot().defaultDiffStyle, "auto");
});

test("built plugin.js: loads cleanly as ESM and registers all Buzz contributions with correct precedence", async () => {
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

  assert.equal(panels.length, 2);
  const viewerPanel = panels.find((p) => p.id === "viewer");
  const browserPanel = panels.find((p) => p.id === "browser");
  assert.equal(viewerPanel.order, 0);
  assert.equal(viewerPanel.inline, false);
  assert.equal(viewerPanel.keepOpen, true);
  assert.equal(viewerPanel.matches(buildDiffTarget({ mode: "working" })), true);
  assert.equal(viewerPanel.matches(buildAttachmentTarget("att-1")), true);
  assert.equal(viewerPanel.matches("./src/index.js"), true);
  assert.equal(viewerPanel.matches("https://example.org"), false);

  // Browser catch-all sits at order 100 so Docs/GitHub/Builderlab keep winning at order 0.
  assert.equal(browserPanel.order, 100);
  assert.equal(browserPanel.inline, false);
  assert.equal(browserPanel.matches("https://diffs.com"), true);
  const blockcellReport = "https://blockcell.sqprod.co/sites/report/?v=2#results";
  assert.equal(browserPanel.matches(blockcellReport), false);
  assert.equal(browserPanel.matches("https://blockcell.sqprod.co.example.org/"), true);
  assert.equal(viewerPanel.matches(buildBrowserTarget(blockcellReport)), true);
  assert.equal(browserPanel.matches("https://changeset.buzz.changesets.invalid/?turn=1"), false);
  assert.equal(browserPanel.matches(buildBrowserTarget("https://diffs.com")), false);

  assert.equal(links.length, 1);
  assert.equal(inlines.length, 1);
  // Bare inline paths must render as native inline <a> anchors to preserve WebKit row geometry.
  assert.equal(inlines[0].component({ text: "./src/index.js", open: () => true })?.type, "a");
  assert.equal(accessories.length, 2);
  assert.equal(accessories[0].placement, "message");
  assert.equal(accessories[1].id, "viewer-inline-backticks");
  assert.equal(attachments.length, 1);
  assert.equal(attachments[0].id, "viewer-file-attachment");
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
  const toolReply = JSON.parse(
    await agentTools[0].call({}, {}, { repo: "/Users/willem/secret/repo", mode: "branch", base: "main", files: ["a.ts", "b.ts"] }),
  );
  assert.match(toolReply.markdown, /^\[View diff \(2 files\)\]\(viewer:\/\/diff\?ref=wt_[0-9a-f]{12}/);
  assert.ok(!toolReply.markdown.includes("/Users/willem"), "link must not leak absolute machine path");
  assert.equal(toolReply.ref, opaqueRepoId("/Users/willem/secret/repo"));
  // Malformed percent encoding in chat-diff URLs must return null instead of throwing URIError.
  assert.equal(parseViewerTarget("viewer://chat-diff/%E0%A4%A"), null);

  // Fast file counter matches full patch summarization.
  assert.equal(countPatchFiles("diff --git a/x b/x\n--- a/x\n+++ b/x\ndiff --git a/y b/y\n"), 2);
  assert.equal(countPatchFiles("--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n"), 1);

  assert.equal(settingsCards.length, 1);
  // Lazy PDF loader must not install globalThis.pdfjsWorker on plugin import.
  assert.equal(globalThis.pdfjsWorker, undefined);
});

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

test("safe-fs: unresolved explicit wt_ ref does not silently fall back to another workspace root", async () => {
  const repoA = "/tmp/workspace-alpha";
  const repoB = "/tmp/workspace-beta";
  const registry = createRepoRegistry(undefined);
  const hostMock = { resolveDirectory: async (p) => p };

  const unresolved = await discoverWorkspaceRoots({
    host: hostMock,
    folders: [repoA, repoB],
    approvedRoots: [repoA, repoB],
    requestedRef: "wt_000000000000",
    repoRegistry: registry,
  });
  assert.equal(unresolved.roots.length, 2);
  assert.equal(unresolved.matchedRefDir, "");

  const knownRef = opaqueRepoId(repoB);
  const resolved = await discoverWorkspaceRoots({
    host: hostMock,
    folders: [repoA, repoB],
    approvedRoots: [repoA, repoB],
    requestedRef: knownRef,
    repoRegistry: registry,
  });
  assert.equal(resolved.matchedRefDir, repoB);
  assert.equal(registry.lookup(knownRef), repoB);
});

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

  // Approval store surfaces a visible error instead of silently discarding past MAX_APPROVED_ROOTS.
  const store = createSettingsStore(undefined);
  for (let i = 0; i < MAX_APPROVED_ROOTS; i++) {
    assert.equal(store.approveRoot(`/tmp/root-${i}`).ok, true);
  }
  const overflow = store.approveRoot("/tmp/root-overflow");
  assert.equal(overflow.ok, false);
  assert.match(overflow.error, /Approved folder limit/);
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
    resolveBacktickTarget("willemave/buzz-willem-viewer/pull/12")?.target,
    "https://github.com/willemave/buzz-willem-viewer/pull/12",
  );
  const mockIndex = {
    hasFile: (p) => p === "src/index.js",
    isLocalBranch: () => false,
    primaryGitHubRepo: "willemave/buzz-willem-viewer",
  };
  assert.equal(
    resolveBacktickTarget("PR #42", { repoIndex: mockIndex })?.target,
    "https://github.com/willemave/buzz-willem-viewer/pull/42",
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
  assert.equal(parseGitHubRemote("git@github.com:willemave/buzz-willem-viewer.git"), "willemave/buzz-willem-viewer");
  assert.equal(parseGitHubRemote("https://github.com/willemave/buzz-willem-viewer.git"), "willemave/buzz-willem-viewer");
  assert.equal(parseGitHubRemote("ssh://git@github.com/willemave/buzz-willem-viewer"), "willemave/buzz-willem-viewer");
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

  // Settings store keeps unchanged extraRoots / approvedRoots array references across unrelated updates.
  const store = createSettingsStore({
    getItem: () => JSON.stringify({ extraRoots: ["/tmp/a"], approvedRoots: ["/tmp/b"] }),
    setItem: () => {},
  });
  const snap1 = store.snapshot();
  store.update({ showChatDiffCards: false });
  const snap2 = store.snapshot();
  assert.equal(snap2.extraRoots, snap1.extraRoots);
  assert.equal(snap2.approvedRoots, snap1.approvedRoots);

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

  // repoIndex.warm refuses to spawn git in unapproved folders.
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
    approvedRoots: [],
    extraRoots: [],
    repoRegistry: { dirs: () => ["/tmp/unapproved"] },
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

test("channel folder tracker & trust filtering: extracts local paths and gates untrusted non-repo paths", async () => {
  const extracted = extractLocalPathsFromText(
    "Working in `/Users/alice/Development/square-web-worktrees/eval` and ~/Development/buzz-app/src/index.js:42; ignore https://example.com/Users/nope and /Users/alice/../etc/passwd",
  );
  assert.deepEqual(extracted, [
    "/Users/alice/Development/square-web-worktrees/eval",
    "~/Development/buzz-app/src/index.js",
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
      approvedRoots: [],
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
  const queue = createPatchQueue({
    onBatchState: (entries) => {
      if (entries.every(([, st]) => st.kind === "ready")) readyBatchCalls++;
      for (const [p, st] of entries) states.set(p, st);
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

  await new Promise((r) => setTimeout(r, 25));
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
  const truncQueue = createPatchQueue({
    onState: (p, st) => truncStates.set(p, st),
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

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(truncStates.get("small.js")?.kind, "ready");
  assert.equal(truncStates.get("tab\tname.js")?.kind, "ready");
  assert.equal(truncStates.get("huge.js")?.kind, "truncated");
  assert.equal(truncCalls.length, 3, "1 batch call + 2 single-file fallback calls (no retry loop)");

  // 3. Added/deleted files never batch together, and priority on queue[0] marks urgent and runs immediately.
  const statusCalls = [];
  const statusGit = async (args) => {
    const sep = args.indexOf("--");
    const reqPaths = (sep >= 0 ? args.slice(sep + 1) : []).map((s) => s.replace(/^:\(top,literal\)/, ""));
    statusCalls.push(reqPaths);
    return { exitCode: 0, stdout: reqPaths.map((p) => samplePatch(p)).join(""), stderr: "", truncated: false };
  };
  const statusQueue = createPatchQueue({ onState: () => {} });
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
  statusQueue.request({ path: "urgent.js", status: "modified", untracked: false, binary: false });
  statusQueue.request({ path: "urgent.js", status: "modified", untracked: false, binary: false }, { priority: true });
  statusQueue.request({ path: "normal.js", status: "modified", untracked: false, binary: false });

  await new Promise((r) => setTimeout(r, 25));
  assert.ok(
    statusCalls.every((paths) => paths.length === 1),
    `added, deleted, and promoted-urgent modified files should each run individually (got ${JSON.stringify(statusCalls)})`,
  );

  queue.dispose();
  truncQueue.dispose();
  statusQueue.dispose();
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
