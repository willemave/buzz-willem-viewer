import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { spawn as nodeSpawn } from "node:child_process";

import {
  browserDestination,
  buildAttachmentTarget,
  buildBrowserTarget,
  buildCommitTarget,
  buildDiffTarget,
  buildFileTarget,
  classifyAttachment,
  classifyPath,
  clearLocalBranches,
  commitShaTarget,
  countPatchFiles,
  extractChatDiffs,
  findInlinePathRanges,
  githubCommitShorthandUrl,
  isBrowsableWebUrl,
  isCommitShaCandidate,
  isJsonAttachment,
  isPathInsideRoot,
  isViewableAttachment,
  opaqueRepoId,
  parseGitHubCommitUrl,
  parseViewerTarget,
  rememberLocalBranch,
  resolveBacktickTarget,
  resolveInsideRoot,
  splitPatchByFile,
  stripLineAnchor,
  summarizePatchFiles,
} from "../src/targets.js";
import { parseTrailingLineRef } from "../src/inline-links.js";
import {
  buildGitHubFileEntry,
  loadCommit,
  loadLocalCommit,
  parseGitHubCommitResponse,
  parseGitShowOutput,
} from "../src/commit.js";
import { parseGitHubRemote, createRepoIndex } from "../src/repo-index.js";
import { parseTarEntries, parseZipEntries } from "../src/archive.js";
import { createCommentStrip } from "../src/ui/CommentStrip.js";
import { createPatchQueue } from "../src/patch-queue.js";
import { createDocxView, createNotebookView, parseKvEntries } from "../src/ui/RichViews.js";
import {
  buildJsonExpandPlan,
  createCsvView,
  createJsonViewer,
  filterJsonValue,
  parseCsvDetailed,
  parseJsonContent,
  shouldDefaultExpandJsonNode,
  stripJsonComments,
} from "../src/ui/StructuredViews.js";
import {
  buildUntrackedPatch,
  createGitRunner,
  discoverChannelRoots,
  probeRegularFiles,
  discoverGitRepos,
  discoverWorktrees,
  findWorktreeByRef,
  findFileInRepos,
  findFileInRepositoryWorktrees,
  getRepositoryFolders,
  listDiffFiles,
  loadFilePatch,
  parseCanvasFolders,
  validateGitRef,
} from "../src/git.js";
import {
  assertRegularFile,
  discoverWorkspaceRoots,
  inferRepositoriesRoot,
  readLocalFile,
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
import { createSettingsStore, normalizeSettings } from "../src/settings.js";
import { isTestDiffFile, isTestFilePath } from "../src/test-files.js";
import { disposeHighlighter, findDiffLineElement, getCachedCodeTokens, highlightCodeLines, resolveSupportedLang } from "../src/pierre.js";
import { cleanupPdfWorker, createPdfPageTextController, createPdfViewer, loadPdfJs } from "../src/pdf-viewer.js";
import { computeCodeWindow, findMatchingLines } from "../src/ui/CodeView.js";
import { clearAllCommentStores, commentStore, conversationCommentKey } from "../src/ui/comments.js";
import { isImmutableComparison, resolveWorktreeSelector } from "../src/ui/DiffPanel.js";
import { createDiffWorkspace } from "../src/ui/DiffWorkspace.js";
import { createFilePanel, resolveDocumentLink } from "../src/ui/FilePanel.js";
import { createBrowserPanel } from "../src/ui/BrowserPanel.js";
import { createCommitPanel } from "../src/ui/CommitPanel.js";
import { createDocumentStage, sanitizeHtmlForSandbox } from "../src/ui/DocumentView.js";
import { VIEWER_CSS } from "../src/ui/styles.js";
import { parseDocxPreview, parseXlsxSheets } from "../src/archive.js";
import { GITHUB_COMMIT_FILES_PAGE_LIMIT } from "../src/commit.js";

import manifest from "../manifest.json" with { type: "json" };

function createHostSpawn() {
  return async function hostSpawn(program, options = {}) {
    const grant = manifest.host.processes.find((item) => item.id === program);
    assert.ok(grant, `Undeclared process ${program}`);
    const child = nodeSpawn(grant.program, [...grant.args, ...(options.args || [])], {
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
      ["github-reference", ["commit", "acme/agents", "50005de88?foo=1"]],
      ["github-reference", ["commit", "acme/agents", "50005"]],
      ["github-reference", ["delete", "acme/agents", "50005de88"]],
    ]) {
      const child = await spawn(grant, { args });
      assert.ok([64, 65].includes(await child.exited), `Expected rejection for ${grant} ${args.join(" ")}`);
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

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

  const fileUrl = parseViewerTarget("file:///Users/example/my%20doc.pdf");
  assert.equal(fileUrl.kind, "file");
  assert.equal(fileUrl.fileKind, "pdf");
  assert.equal(fileUrl.path, "/Users/example/my doc.pdf");
  assert.equal(parseViewerTarget("file://localhost/tmp/local/")?.path, "/tmp/local/");
  assert.equal(parseViewerTarget("file://another-computer/tmp/shared/"), null);
  assert.equal(parseViewerTarget("./history.patch/")?.kind, "file");

  assert.equal(parseViewerTarget("docs/My%20Files/")?.path, "docs/My Files/");
  assert.equal(parseViewerTarget(resolveBacktickTarget("~/My%20Files/").target)?.path, "~/My%20Files/");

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
    "Check ./src/viewer.ts:42 and /Users/example/spec.pdf but ignore https://diffs.com/a.ts and localhost/index.html and foo.com/app.js";
  const ranges = findInlinePathRanges(prose);
  const tokens = ranges.map((r) => prose.slice(r.start, r.end));
  assert.deepEqual(tokens, ["./src/viewer.ts:42", "/Users/example/spec.pdf"]);
  const folders = "Open (~/Development/example), ../docs, docs/, /Applications/, and src/ui. Skip application/json/.";
  assert.deepEqual(findInlinePathRanges(folders).map(r => folders.slice(r.start, r.end)),
    ["~/Development/example", "../docs", "docs/", "/Applications/", "src/ui"]);

  // Reject prose shorthand (`w/`, `re/`, `and/`, `1/`, `e.g./`) and English slash pairs (`ui/ux`, `public/private`, `out/of`).
  const proseFalsePositives =
    "building w/ Apple, re/ notes, v/ fast, r/ news, step 1/ and/ or/ e.g./ hmm.../ go/ ui/ux public/private internal/external build/deploy test/prod out/of";
  assert.deepEqual(findInlinePathRanges(proseFalsePositives), []);
  // Real multi-segment folders and repo-indexed directories still match in prose.
  const folderProse = "Check plugins/buzz-willem-viewer/, visual/, w/, and ui/components in this repo.";
  const dirIndex = { hasFile: () => false, hasDir: (p) => p === "visual" || p === "ui/components" || p === "w" };
  assert.deepEqual(
    findInlinePathRanges(folderProse, { repoIndex: dirIndex }).map((r) => folderProse.slice(r.start, r.end)),
    ["plugins/buzz-willem-viewer/", "visual/", "ui/components"],
  );
});

test("targets: resolves inline backtick targets without false positives on MIME types, repos, or hashes", () => {
  const mdHit = resolveBacktickTarget("/Users/example/.buzz/AGENTS.md");
  assert.equal(mdHit?.kind, "file");
  assert.equal(mdHit?.parsed?.fileKind, "markdown");
  assert.equal(mdHit?.target, "/Users/example/.buzz/AGENTS.md");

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

  const webHit = resolveBacktickTarget("https://github.com/acme/demo-repo");
  const literal = "https://reports.example.com/sites/report/?v=2#results!";
  assert.equal(resolveBacktickTarget(literal)?.target, literal);
  assert.equal(webHit?.kind, "browser");
  assert.equal(webHit?.target, "https://github.com/acme/demo-repo");

  // Disabling local file opening keeps web URLs clickable while skipping local paths.
  assert.equal(resolveBacktickTarget("/Users/example/.buzz/AGENTS.md", { allowLocal: false }), null);
  assert.equal(
    resolveBacktickTarget("https://diffs.com", { allowLocal: false })?.target,
    "https://diffs.com/",
  );

  // Reject hashes, MIME types, prefixed branch names (feat/…), slash commands, routes, regexes, media embeds, and multiline text.
  assert.equal(resolveBacktickTarget("ad9980c"), null);
  assert.equal(resolveBacktickTarget("application/json"), null);
  // owner/repo opens GitHub (even when allowLocal is false); branches and ambiguous folder names stay plain code.
  assert.equal(
    resolveBacktickTarget("acme/demo-repo")?.target,
    "https://github.com/acme/demo-repo",
  );
  assert.equal(
    resolveBacktickTarget("acme/demo-repo", { allowLocal: false })?.target,
    "https://github.com/acme/demo-repo",
  );
  assert.equal(
    resolveBacktickTarget("acme/demo-repo#42")?.target,
    "https://github.com/acme/demo-repo/issues/42",
  );
  assert.equal(
    resolveBacktickTarget("acme/demo-repo", { beforeText: "installed from " })?.target,
    "https://github.com/acme/demo-repo",
  );
  assert.equal(
    resolveBacktickTarget("acme/demo-repo", { beforeText: "cloned from " })?.target,
    "https://github.com/acme/demo-repo",
  );
  assert.equal(
    resolveBacktickTarget("acme/demo-repo", { beforeText: "opened a PR on " })?.target,
    "https://github.com/acme/demo-repo",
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
  assert.equal(resolveBacktickTarget("src/ui")?.kind, "file");
  assert.equal(resolveBacktickTarget("/help"), null);
  assert.equal(resolveBacktickTarget("/api/v1/users"), null);
  assert.equal(resolveBacktickTarget("/^[a-z]+$/i"), null);
  assert.equal(resolveBacktickTarget("// comment"), null);
  assert.equal(resolveBacktickTarget("line1\nline2"), null);
  assert.equal(
    resolveBacktickTarget(`https://sample.communities.buzz.xyz/media/${"a".repeat(64)}.png`),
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
    "- `/Users/example/.buzz/REPOS/buzz-app`",
    "- ~/projects/demo",
    "- ../escape/should-be-ignored",
  ].join("\n");
  assert.deepEqual(parseCanvasFolders(managed), [
    "/Users/example/My Repos/app",
    "/Users/example/.buzz/REPOS/buzz-app",
    "~/projects/demo",
  ]);
  assert.equal(validateGitRef("feature/viewer-1"), "feature/viewer-1");
  assert.throws(() => validateGitRef("--output=/tmp/pwn"), /Invalid git ref/);
  assert.throws(() => validateGitRef("main..HEAD"), /Invalid git ref/);
  assert.throws(() => validateGitRef("HEAD@{0}"), /Invalid git ref/);
});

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

test("renamed viewer restores old preferences and resolves existing opaque links", () => {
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
  assert.equal(browserDestination("https://reports.example.com/sites/a/", store.snapshot().systemBrowserHosts), "viewer");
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
  store.update({ systemBrowserHosts: ["reports.example.com"] });
  assert.deepEqual(createSettingsStore(storage).snapshot().systemBrowserHosts, ["reports.example.com"]);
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

  assert.equal(panels.length, 3);
  const viewerPanel = panels.find((p) => p.id === "viewer");
  const commitPanel = panels.find((p) => p.id === "commit");
  const browserPanel = panels.find((p) => p.id === "browser");
  assert.equal(viewerPanel.order, 0);
  assert.equal(viewerPanel.inline, false);
  assert.equal(viewerPanel.keepOpen, true);
  assert.equal(viewerPanel.matches(buildDiffTarget({ mode: "working" })), true);
  assert.equal(viewerPanel.matches(buildCommitTarget({ sha: "50005de88" })), true);
  assert.equal(viewerPanel.matches(buildAttachmentTarget("att-1")), true);
  assert.equal(viewerPanel.matches("./src/index.js"), true);
  assert.equal(viewerPanel.matches("https://example.org"), false);
  assert.equal(viewerPanel.matches("https://github.com/acme/agents/commit/50005de88"), false);

  // Commit panel sits at order -10 to specialize buzz.github's order 0 panel for commits only.
  assert.equal(commitPanel.order, -10);
  assert.equal(commitPanel.inline, false);
  assert.equal(commitPanel.keepOpen, true);
  assert.equal(commitPanel.matches("https://github.com/acme/agents/commit/50005de88"), true);
  assert.equal(commitPanel.matches("https://github.com/acme/agents/pull/11642/commits/50005de88"), true);
  assert.equal(commitPanel.matches("https://github.com/acme/agents/pull/11642"), false);
  assert.equal(commitPanel.matches("https://github.com/acme/agents/issues/11642"), false);
  assert.equal(commitPanel.matches("https://github.com/acme/agents"), false);

  // Browser catch-all sits at order 100 so Docs/GitHub keep winning at order 0.
  assert.equal(browserPanel.order, 100);
  assert.equal(browserPanel.inline, false);
  assert.equal(browserPanel.matches("https://diffs.com"), true);
  // GitHub comment links that Buzz's GitHub panel declines open in the signed-in system browser.
  assert.equal(browserPanel.matches("https://github.com/acme/private/pull/7#discussion_r123"), false);
  const report = "https://reports.example.com/sites/report/?v=2#results";
  assert.equal(browserPanel.matches(report), true);
  assert.equal(viewerPanel.matches(buildBrowserTarget(report)), true);
  assert.equal(browserPanel.matches("https://changeset.buzz.changesets.invalid/?turn=1"), false);
  assert.equal(browserPanel.matches(buildBrowserTarget("https://diffs.com")), false);

  assert.equal(links.length, 1);
  assert.deepEqual(links[0].component({ url: "server/app/sandbox.go#L911" }).children, ["sandbox.go:L911"]);
  assert.deepEqual(links[0].component({ url: "docs/rollout.md" }).children, ["rollout.md"]);
  assert.deepEqual(links[0].component({ url: buildDiffTarget({ mode: "working" }) }).children, ["View diff"]);
  assert.deepEqual(links[0].component({ url: buildCommitTarget({ sha: "50005de88", repo: "acme/agents" }) }).children, [
    "acme/agents@50005de",
  ]);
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
    await agentTools[0].call({}, {}, { repo: "/Users/example/secret/repo", mode: "branch", base: "main", files: ["a.ts", "b.ts"] }),
  );
  assert.match(toolReply.markdown, /^\[View diff \(2 files\)\]\(viewer:\/\/diff\?ref=wt_[0-9a-f]{12}/);
  assert.ok(!toolReply.markdown.includes("/Users/example"), "link must not leak absolute machine path");
  assert.equal(toolReply.ref, opaqueRepoId("/Users/example/secret/repo"));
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

test("channel folder tracker & trust filtering: extracts local paths and gates untrusted non-repo paths", async () => {
  const extracted = extractLocalPathsFromText(
    "Working in `/Users/alice/Development/web-app-worktrees/eval` and ~/Development/buzz-app/src/index.js:42; ignore https://example.com/Users/nope and /Users/alice/../etc/passwd",
  );
  assert.deepEqual(extracted, [
    "/Users/alice/Development/web-app-worktrees/eval",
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

  // 3. Tracked added/deleted/modified files batch together (up to 16), while renamed, copied, and priority-promoted files run individually.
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
  statusQueue.request({ path: "moved.js", from: "prev.js", status: "renamed", untracked: false, binary: false });
  statusQueue.request({ path: "urgent.js", status: "modified", untracked: false, binary: false });
  statusQueue.request({ path: "urgent.js", status: "modified", untracked: false, binary: false }, { priority: true });
  statusQueue.request({ path: "normal.js", status: "modified", untracked: false, binary: false });

  await new Promise((r) => setTimeout(r, 25));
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

test("commit targets, GitHub enterprise SSH remotes, and commit SHA matching", () => {
  // Enterprise Managed User SSH remotes (org-*@github.com:owner/repo.git) parse cleanly.
  assert.equal(parseGitHubRemote("org-49461806@github.com:acme/agents.git"), "acme/agents");
  assert.equal(parseGitHubRemote("ssh://org-49461806@github.com/acme/agents.git"), "acme/agents");
  assert.equal(parseGitHubRemote("git@github.com:block/buzz-app.git"), "block/buzz-app");
  assert.equal(parseGitHubRemote("https://evil.example/acme/agents.git"), "");

  // GitHub commit URLs (standalone and PR commits) parse cleanly.
  const ghCommit = parseGitHubCommitUrl("https://github.com/acme/agents/commit/50005DE88");
  assert.deepEqual(ghCommit, {
    kind: "commit",
    owner: "acme",
    repoName: "agents",
    repo: "acme/agents",
    sha: "50005de88",
    url: "https://github.com/acme/agents/commit/50005de88",
    raw: "https://github.com/acme/agents/commit/50005DE88",
  });
  const prCommit = parseGitHubCommitUrl("https://github.com/acme/agents/pull/11642/commits/845315081");
  assert.equal(prCommit?.kind, "commit");
  assert.equal(prCommit?.prNumber, 11642);
  assert.equal(prCommit?.sha, "845315081");
  assert.equal(parseGitHubCommitUrl("http://github.com/acme/agents/commit/50005de88"), null);
  assert.equal(parseGitHubCommitUrl("https://github.com/acme/agents/commit/short"), null);
  assert.equal(parseGitHubCommitUrl("https://github.com/acme/agents/pull/11642"), null);

  // parseViewerTarget keeps GitHub commit URLs out of allowWeb:false (preserving buzz.github's link chip).
  assert.equal(parseViewerTarget("https://github.com/acme/agents/commit/50005de88", { allowWeb: false }), null);
  assert.equal(parseViewerTarget("https://github.com/acme/agents/commit/50005de88")?.kind, "commit");
  const localCommitUrl = buildCommitTarget({ sha: "50005de88", repo: "acme/agents", ref: "wt_abc" });
  const parsedLocal = parseViewerTarget(localCommitUrl, { allowWeb: false });
  assert.equal(parsedLocal?.kind, "commit");
  assert.equal(parsedLocal?.sha, "50005de88");
  assert.equal(parsedLocal?.repo, "acme/agents");
  assert.equal(parsedLocal?.ref, "wt_abc");
  assert.equal(parsedLocal?.url, "https://github.com/acme/agents/commit/50005de88");

  // Explicit owner/repo@sha shorthand works everywhere (backticks + prose, mixed hex + all-digit).
  assert.equal(
    githubCommitShorthandUrl("acme/agents@50005de88"),
    "https://github.com/acme/agents/commit/50005de88",
  );
  assert.equal(
    githubCommitShorthandUrl("acme/agents@845315081"),
    "https://github.com/acme/agents/commit/845315081",
  );
  assert.equal(githubCommitShorthandUrl("src/index.js@50005de88"), null);

  const remoteRepoIndex = { primaryGitHubRepo: "acme/agents", dirs: ["/repo"], hasFile: () => false };
  const localOnlyIndex = { primaryGitHubRepo: "", dirs: ["/repo"], hasFile: () => false };
  const emptyRepoIndex = { primaryGitHubRepo: "", dirs: [], hasFile: () => false };

  // Backtick targets: commit URLs, owner/repo@sha, bare SHAs, and commit-context all-digit SHAs.
  assert.equal(
    resolveBacktickTarget("acme/agents@50005de88")?.target,
    "https://github.com/acme/agents/commit/50005de88",
  );
  assert.equal(
    resolveBacktickTarget("https://github.com/acme/agents/commit/50005de88")?.kind,
    "commit",
  );
  assert.equal(
    resolveBacktickTarget("50005de88", { repoIndex: remoteRepoIndex })?.target,
    "viewer://commit?sha=50005de88",
  );
  assert.equal(
    resolveBacktickTarget("50005de88", { repoIndex: localOnlyIndex })?.target,
    "viewer://commit?sha=50005de88",
  );
  assert.equal(resolveBacktickTarget("50005de88", { repoIndex: emptyRepoIndex }), null);
  assert.equal(
    resolveBacktickTarget("845315081", { beforeText: "in commit ", repoIndex: remoteRepoIndex })?.target,
    "viewer://commit?sha=845315081",
  );
  assert.equal(resolveBacktickTarget("845315081", { beforeText: "timestamp ", repoIndex: remoteRepoIndex }), null);
  assert.equal(resolveBacktickTarget("deadbeef", { beforeText: "commit ", repoIndex: remoteRepoIndex }), null);
  assert.equal(
    resolveBacktickTarget("a7c9b8d5aa165708fc9ca7df53deb66502569f19e43cddf2dba102e830883107", {
      repoIndex: remoteRepoIndex,
    }),
    null,
  );

  // Prose ranges: matches SHAs & owner/repo@sha without false positives on UUIDs, pubkeys, colors, numbers, or paths.
  const extract = (text, idx = remoteRepoIndex) =>
    findInlinePathRanges(text, { repoIndex: idx }).map((r) => text.slice(r.start, r.end));

  assert.deepEqual(
    extract("Pushed 50005de88 (parent commit 845315081) and acme/agents@380120f."),
    ["50005de88", "845315081", "acme/agents@380120f"],
  );
  assert.deepEqual(extract("Compare 845315081..50005de88"), ["845315081", "50005de88"]);
  assert.deepEqual(
    extract(
      "Ignore UUID 39adf286-2169-4a54-86ee-8a4dbdbd49f2, color #1a2b3c4d, hex 0x1a2b3c4d, ref wt_8125a2e6e5e6, " +
        "word deadbeef, timestamp 1796107522, kebab fix-50005de88, img 26bf64f4.png, " +
        "and pubkey a7c9b8d5aa165708fc9ca7df53deb66502569f19e43cddf2dba102e830883107.",
    ),
    [],
  );
  assert.equal(isCommitShaCandidate("50005de88"), true);
  assert.equal(commitShaTarget("50005de88", { repoIndex: remoteRepoIndex }), "viewer://commit?sha=50005de88");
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
          GIT_COMMITTER_NAME: "Willem Ave",
          GIT_COMMITTER_EMAIL: "willem@example.com",
          // Fixed dates keep SHAs stable; an all-digit short SHA would not link without commit context.
          GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
          GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
        },
      }).trim();

    run("init", "-b", "main");
    run("remote", "add", "origin", "org-49461806@github.com:acme/agents.git");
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
    assert.equal(rootCommit.repo, "acme/agents");
    assert.equal(rootCommit.url, `https://github.com/acme/agents/commit/${rootSha}`);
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
      repo: "acme/agents",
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
            html_url: `https://github.com/block/buzz-app/commit/${fakeSha}`,
            parents: [{ sha: parentSha }],
            author: { login: "willemave" },
            commit: {
              message: "Add commit viewer\n\nSecond paragraph.",
              author: { name: "Willem Ave", email: "w@example.com", date: "2026-11-30T22:45:00Z" },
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
      repo: "block/buzz-app",
      candidateDirs: [root],
      git,
      host: mockHost,
    });
    assert.deepEqual(spawnedArgs, ["commit", "block/buzz-app", fakeSha.slice(0, 9)]);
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
      assert.equal(bareHit.repo, "acme/agents");
      assert.equal(bareHit.url, `https://github.com/acme/agents/commit/${headSha}`);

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
      assert.equal(crossRepoHit.repo, "acme/agents");
      assert.equal(crossRepoHit.url, `https://github.com/acme/agents/commit/${headSha}`);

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
      assert.deepEqual(spawnedArgs, ["commit", "acme/agents", fakeSha.slice(0, 9)]);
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

test("review regressions: draft isolation, owner provenance, untracked errors, diff side/subset, markdown links, source anchors, browser labels, PDF canvas, XLSX budget, and commit SHA/truncation", async () => {
  const walkNodes = (node, visit) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) walkNodes(child, visit);
      return;
    }
    visit(node);
    if (node.children) walkNodes(node.children, visit);
  };

  // 1. Draft comment stores are scoped per (scope, channelId, threadRootId).
  clearAllCommentStores();
  const keyChanA = conversationCommentKey({ scope: "s1", channelId: "ch-a", threadRootId: "" }, "file:/repo|README.md");
  const keyChanB = conversationCommentKey({ scope: "s1", channelId: "ch-b", threadRootId: "" }, "file:/repo|README.md");
  const keyThread = conversationCommentKey({ scope: "s1", channelId: "ch-a", threadRootId: "t1" }, "file:/repo|README.md");
  commentStore(keyChanA).add({ kind: "lines", lines: [1, 1] });
  assert.equal(commentStore(keyChanA).snapshot().comments.length, 1);
  assert.equal(commentStore(keyChanB).snapshot().comments.length, 0);
  assert.equal(commentStore(keyThread).snapshot().comments.length, 0);
  clearAllCommentStores();

  // 2. Owner folder provenance is preserved even when an agent mentions the same path first.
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

  // 3. listDiffFiles propagates git ls-files untracked failures instead of returning a clean working tree.
  const failingGit = async (args) => {
    if (args.includes("rev-parse")) return "abc123\n";
    if (args.includes("ls-files")) throw new Error("ls-files output limit exceeded");
    return "";
  };
  await assert.rejects(() => listDiffFiles(failingGit, "/tmp/repo", { mode: "working" }), /ls-files output limit exceeded/);

  // 4. Diff target URLs preserve both active files subset and deletion side.
  const delLink = buildDiffTarget({
    ref: "wt_1234567890ab",
    mode: "working",
    files: ["src/a.js", "src/b.js"],
    file: "src/a.js",
    line: 42,
    side: "deletions",
  });
  const parsedDel = parseViewerTarget(delLink);
  assert.deepEqual(parsedDel.files, ["src/a.js", "src/b.js"]);
  assert.equal(parsedDel.file, "src/a.js");
  assert.equal(parsedDel.line, 42);
  assert.equal(parsedDel.side, "deletions");

  // 5. findDiffLineElement picks deletions vs additions in both split and unified shadow DOM.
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

  // 6. Relative Markdown links resolve against the displayed file directory and retain active checkout ref.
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

  // 7. Line-qualified Markdown opens in Source mode, including same-file anchor navigation.
  {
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
  }

  // 8. BrowserPanel labels embedded actions as targeting the original link.
  {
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
  }

  // 9. PdfViewer keeps <canvas> mounted while displaying a page error so page/zoom recovery works.
  {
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
  }

  // 10. parseXlsxSheets enforces cumulative expanded-text budget and marks workbook truncated.
  {
    // Build a minimal stored ZIP containing sharedStrings + 1 worksheet repeating a shared string across cells.
    const enc = (s) => new TextEncoder().encode(s);
    const makeStoredZip = (files) => {
      const localParts = [];
      const centralParts = [];
      let offset = 0;
      for (const [name, content] of files) {
        const nameBytes = enc(name);
        const data = enc(content);
        const local = new Uint8Array(30 + nameBytes.length + data.length);
        const lv = new DataView(local.buffer);
        lv.setUint32(0, 0x04034b50, true);
        lv.setUint16(4, 20, true);
        lv.setUint32(18, data.length, true);
        lv.setUint32(22, data.length, true);
        lv.setUint16(26, nameBytes.length, true);
        local.set(nameBytes, 30);
        local.set(data, 30 + nameBytes.length);
        localParts.push(local);

        const central = new Uint8Array(46 + nameBytes.length);
        const cv = new DataView(central.buffer);
        cv.setUint32(0, 0x02014b50, true);
        cv.setUint16(4, 20, true);
        cv.setUint16(6, 20, true);
        cv.setUint32(20, data.length, true);
        cv.setUint32(24, data.length, true);
        cv.setUint16(28, nameBytes.length, true);
        cv.setUint32(42, offset, true);
        central.set(nameBytes, 46);
        centralParts.push(central);
        offset += local.length;
      }
      const cdSize = centralParts.reduce((s, p) => s + p.length, 0);
      const eocd = new Uint8Array(22);
      const ev = new DataView(eocd.buffer);
      ev.setUint32(0, 0x06054b50, true);
      ev.setUint16(8, files.length, true);
      ev.setUint16(10, files.length, true);
      ev.setUint32(12, cdSize, true);
      ev.setUint32(16, offset, true);
      const total = offset + cdSize + eocd.length;
      const out = new Uint8Array(total);
      let pos = 0;
      for (const p of [...localParts, ...centralParts, eocd]) {
        out.set(p, pos);
        pos += p.length;
      }
      return out;
    };

    const bigShared = "A".repeat(120);
    const zipBytes = makeStoredZip([
      ["xl/sharedStrings.xml", `<sst><si><t>${bigShared}</t></si></sst>`],
      [
        "xl/worksheets/sheet1.xml",
        `<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>0</v></c><c r="C1" t="s"><v>0</v></c></row></sheetData></worksheet>`,
      ],
    ]);
    // Minimal DOMParser stub for Node to verify cumulative shared-string expansion budget.
    const prevDomParser = globalThis.DOMParser;
    globalThis.DOMParser = class {
      parseFromString(xml) {
        const stripXmlTags = (s) => {
          let out = "";
          let inTag = false;
          for (let i = 0; i < s.length; i += 1) {
            const ch = s[i];
            if (ch === "<") inTag = true;
            else if (ch === ">") inTag = false;
            else if (!inTag) out += ch;
          }
          return out;
        };
        const makeEl = (tag, attrs, body) => ({
          getAttribute: (k) => attrs[k] ?? null,
          getAttributeNS: () => null,
          textContent: stripXmlTags(body),
          getElementsByTagName: (name) => {
            const re = new RegExp(`<${name}\\b([^>]*)>([\\s\\S]*?)<\\/${name}>`, "g");
            const list = [];
            let m;
            while ((m = re.exec(body)) !== null) {
              const a = {};
              for (const am of m[1].matchAll(/([\w:-]+)="([^"]*)"/g)) a[am[1]] = am[2];
              list.push(makeEl(name, a, m[2]));
            }
            return list;
          },
        });
        return makeEl("root", {}, xml);
      }
    };
    try {
      const sheets = await parseXlsxSheets(zipBytes, { maxTotalChars: 200 });
      assert.equal(sheets.length, 1);
      assert.equal(sheets.truncated, true);
      assert.equal(sheets[0].truncated, true);
      const totalExpanded = sheets[0].rows.flat().reduce((s, cell) => s + cell.length, 0);
      assert.ok(totalExpanded <= 201, `expected expanded text <= 201, got ${totalExpanded}`);
    } finally {
      if (prevDomParser === undefined) delete globalThis.DOMParser;
      else globalThis.DOMParser = prevDomParser;
    }
  }

  // 11. GitHub commit 300-file truncation flag & CommitPanel copySha passes host to clipboard.
  {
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
      html_url: `https://github.com/acme/agents/commit/${sha}`,
      parents: [],
      commit: { message: "Big commit", author: { name: "Willem", date: "2026-12-01T00:00:00Z" } },
      files: threeHundredFiles,
    });
    assert.equal(fullCommit.filesMayBeTruncated, true);

    const smallCommit = parseGitHubCommitResponse({
      sha,
      html_url: `https://github.com/acme/agents/commit/${sha}`,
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
      target: `https://github.com/acme/agents/commit/${sha}`,
      parsed: { kind: "commit", sha, repo: "acme/agents", url: `https://github.com/acme/agents/commit/${sha}` },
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
  }

  // 12. DiffWorkspace never displays "Clean — 0 changed files" when bodyOverride (e.g. error) is shown.
  {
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
  }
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
    const queue = createPatchQueue({
      onBatchState: (entries) => {
        const next = new Map(patchesByPath);
        for (const [filePath, nextState] of entries) next.set(filePath, nextState);
        patchesByPath = next;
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

    const waitForPath = async (filePath) => {
      for (let i = 0; i < 100; i++) {
        const st = patchesByPath.get(filePath);
        if (st && st.kind !== "loading" && st.kind !== "idle") return st;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`Timed out waiting for patch state of ${filePath}`);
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

test("csv/tsv preview: enforces column and cumulative-cell budgets while preserving quoted delimiters/newlines and naming the active limit", () => {
  // 1. Exact 200-column limit (with quoted delimiter/newline and empty fields) is not truncated.
  const exactHeader = Array.from({ length: 200 }, (_, i) => `h${i}`).join(",");
  const exactRow = [
    '"a,b"',
    '"line1\nline2"',
    "",
    ...Array.from({ length: 197 }, (_, i) => (i % 5 === 0 ? "" : `v${i}`)),
  ].join(",");
  const exactParsed = parseCsvDetailed(`${exactHeader}\n${exactRow}\n`, ",");
  assert.equal(exactParsed.truncated, false);
  assert.equal(exactParsed.truncatedCols, false);
  assert.equal(exactParsed.truncatedRows, false);
  assert.equal(exactParsed.truncatedCells, false);
  assert.equal(exactParsed.rows.length, 2);
  assert.equal(exactParsed.rows[0].length, 200);
  assert.equal(exactParsed.rows[1].length, 200);
  assert.equal(exactParsed.rows[1][0], "a,b");
  assert.equal(exactParsed.rows[1][1], "line1\nline2");
  assert.equal(exactParsed.rows[1][2], "");
  assert.equal(exactParsed.totalCells, 400);

  // 2. Over 200 columns in CSV and TSV: clips to 200 columns, keeps quoted newline in dropped col from splitting next row.
  const wideRowCells = Array.from({ length: 200 }, (_, i) => `c${i}`);
  const overCsv = `a,b\n${wideRowCells.join(",")},"dropped\nstill-dropped",extra\nnext1,next2\n`;
  const overCsvParsed = parseCsvDetailed(overCsv, ",");
  assert.equal(overCsvParsed.truncated, true);
  assert.equal(overCsvParsed.truncatedCols, true);
  assert.equal(overCsvParsed.truncatedRows, false);
  assert.equal(overCsvParsed.truncatedCells, false);
  assert.equal(overCsvParsed.rows.length, 3);
  assert.equal(overCsvParsed.rows[1].length, 200);
  assert.deepEqual(overCsvParsed.rows[2], ["next1", "next2"]);

  const overTsv = `a\tb\n${wideRowCells.join("\t")}\toverflow\n`;
  const overTsvParsed = parseCsvDetailed(overTsv, "\t");
  assert.equal(overTsvParsed.truncated, true);
  assert.equal(overTsvParsed.truncatedCols, true);
  assert.equal(overTsvParsed.rows[1].length, 200);

  // 3. Exact cell budget vs over cell budget (counting header and empty fields).
  const exactCellsCsv = "h1,,h3,,h5\n1,,3,,5\n";
  const exactCells = parseCsvDetailed(exactCellsCsv, ",", { maxRows: 100, maxCols: 5, maxCells: 10 });
  assert.equal(exactCells.truncated, false);
  assert.equal(exactCells.totalCells, 10);

  const overCells = parseCsvDetailed(`${exactCellsCsv}x,,z,,w\n`, ",", { maxRows: 100, maxCols: 5, maxCells: 10 });
  assert.equal(overCells.truncated, true);
  assert.equal(overCells.truncatedCells, true);
  assert.equal(overCells.truncatedCols, false);
  assert.equal(overCells.totalCells, 10);
  assert.equal(
    overCells.rows.reduce((sum, r) => sum + r.length, 0),
    10,
  );

  // 4. CsvView renders bounded cells and reports which limit clipped the preview.
  const stubReact = {
    Fragment: Symbol("Fragment"),
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (init) => [typeof init === "function" ? init() : init, () => {}],
    useMemo: (fn) => fn(),
    useEffect: () => {},
  };
  const CsvView = createCsvView(stubReact, { search: () => null });
  const collectText = (node) => {
    if (node == null || typeof node === "boolean") return "";
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(collectText).join(" ").replace(/\s+/g, " ").trim();
    if (typeof node === "object") return collectText(node.children);
    return "";
  };
  const walk = (node, visit) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, visit);
      return;
    }
    visit(node);
    if (node.children) walk(node.children, visit);
  };

  const wideTree = CsvView({ text: overCsv, delimiter: "," });
  let maxRowTds = 0;
  let wideNotice = "";
  let wideMeta = "";
  walk(wideTree, (el) => {
    if (el.type === "tr") {
      let tdCount = 0;
      walk(el.children, (child) => {
        if (child.type === "td") tdCount++;
      });
      maxRowTds = Math.max(maxRowTds, tdCount);
    }
    if (el.type === "div" && el.props?.className === "bwv-muted") wideNotice = collectText(el);
    if (el.type === "span" && el.props?.className === "bwv-meta") wideMeta = collectText(el);
  });
  assert.equal(maxRowTds, 200);
  assert.match(wideNotice, /200 columns per row/);
  assert.match(wideMeta, /200\+ cols/);

  // 260 rows x 200 cols = 52,000 cells -> clipped at 50,000 cells (250 rows total: 1 header + 249 data rows).
  const oneRow = Array.from({ length: 200 }, (_, i) => `x${i}`).join(",");
  const hugeCsv = `${Array.from({ length: 260 }, () => oneRow).join("\n")}\n`;
  const hugeTree = CsvView({ text: hugeCsv, delimiter: "," });
  let hugeNotice = "";
  let hugeMeta = "";
  walk(hugeTree, (el) => {
    if (el.type === "div" && el.props?.className === "bwv-muted") hugeNotice = collectText(el);
    if (el.type === "span" && el.props?.className === "bwv-meta") hugeMeta = collectText(el);
  });
  assert.match(hugeNotice, /50,000 cells/);
  assert.match(hugeMeta, /249\+ rows/);
});

test("json-viewer: bounds aggregate expansion rows across Expand, search, manual toggles, and Show more resets", () => {
  // 1. 3D 100x100x100 numeric array (~2 MB) must stay within the default 1,500-row budget.
  const row100 = Array.from({ length: 100 }, (_, i) => i);
  const cube = Array.from({ length: 100 }, () => Array.from({ length: 100 }, () => row100.slice()));
  const cubePlan = buildJsonExpandPlan(cube, "all");
  assert.equal(cubePlan.budgetExhausted, true);
  assert.equal(cubePlan.visibleRows, 1401);
  assert.equal(cubePlan.expanded.has(cube), true);
  assert.equal(cubePlan.expanded.has(cube[0]), true);
  assert.equal(cubePlan.expanded.has(cube[12]), true);
  assert.equal(cubePlan.expanded.has(cube[13]), false);
  assert.equal(cubePlan.expanded.has(cube[0][0]), false);

  // 2. Exact fit vs one over budget, plus "Show more" button row accounting.
  const exactFit = { a: [1, 2], b: [3] }; // root(1) + 2 keys + a(2) + b(1) = 6
  const exactPlan = buildJsonExpandPlan(exactFit, "all", { maxRows: 6 });
  assert.equal(exactPlan.budgetExhausted, false);
  assert.equal(exactPlan.visibleRows, 6);
  assert.equal(exactPlan.expanded.has(exactFit.a), true);
  assert.equal(exactPlan.expanded.has(exactFit.b), true);

  const oneOver = { a: [1, 2], b: [3, 4] }; // root(1) + 2 + a(2) = 5; b needs 2 -> 7 > 6
  const oneOverPlan = buildJsonExpandPlan(oneOver, "all", { maxRows: 6 });
  assert.equal(oneOverPlan.budgetExhausted, true);
  assert.equal(oneOverPlan.visibleRows, 5);
  assert.equal(oneOverPlan.expanded.has(oneOver.a), true);
  assert.equal(oneOverPlan.expanded.has(oneOver.b), false);

  const paginated = { a: [1, 2, 3, 4] }; // root(1) + 1 = 2; a renders 2 items + 1 "Show more" = 3
  const pageTooTight = buildJsonExpandPlan(paginated, "all", { maxRows: 4, pageSize: 2 });
  assert.equal(pageTooTight.budgetExhausted, true);
  assert.equal(pageTooTight.visibleRows, 2);
  assert.equal(pageTooTight.expanded.has(paginated.a), false);

  const pageExact = buildJsonExpandPlan(paginated, "all", { maxRows: 5, pageSize: 2 });
  assert.equal(pageExact.budgetExhausted, false);
  assert.equal(pageExact.visibleRows, 5);
  assert.equal(pageExact.expanded.has(paginated.a), true);

  // Ineligible depth-5 branch stays collapsed without triggering the budget notice.
  const deep = { d1: { d2: { d3: { d4: { d5: { leaf: 1 } } } } } };
  const deepPlan = buildJsonExpandPlan(deep, "all", { maxRows: 1500 });
  assert.equal(deepPlan.budgetExhausted, false);
  assert.equal(deepPlan.expanded.has(deep.d1.d2.d3.d4), true);
  assert.equal(deepPlan.expanded.has(deep.d1.d2.d3.d4.d5), false);

  // 3. Key-aware stateful React harness verifying first-render plan application,
  // manual expansion of a collapsed branch, and Show-more scoping across queries.
  const instances = new Map();
  let activeInstance = null;
  const pendingEffects = [];

  const createHarnessReact = () => ({
    Fragment: Symbol("Fragment"),
    memo: (fn) => fn,
    createElement: (type, props, ...children) => ({
      type,
      props: props || {},
      key: props?.key ?? null,
      children,
    }),
    useState: (init) => {
      const inst = activeInstance;
      const idx = inst.cursor++;
      if (!(idx in inst.states)) {
        inst.states[idx] = typeof init === "function" ? init() : init;
      }
      return [
        inst.states[idx],
        (val) => {
          inst.states[idx] = typeof val === "function" ? val(inst.states[idx]) : val;
        },
      ];
    },
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useRef: (init) => {
      const inst = activeInstance;
      const idx = inst.cursor++;
      if (!(idx in inst.states)) inst.states[idx] = { current: init };
      return inst.states[idx];
    },
    useEffect: (fn, deps) => {
      const inst = activeInstance;
      const idx = inst.cursor++;
      const prev = inst.effects[idx];
      const changed =
        !prev || !deps || deps.length !== prev.length || deps.some((d, i) => !Object.is(d, prev[i]));
      if (changed) {
        inst.effects[idx] = deps;
        pendingEffects.push(fn);
      }
    },
  });

  const mountNode = (node, path, seen) => {
    if (node == null || typeof node !== "object") return node;
    if (Array.isArray(node)) {
      return node.map((child, idx) => mountNode(child, `${path}[${idx}]`, seen));
    }
    const keyPart = node.key != null ? `key:${String(node.key)}` : "nokey";
    const id = `${path}/${typeof node.type === "function" ? node.type.name || "fn" : String(node.type)}:${keyPart}`;
    if (typeof node.type === "function") {
      seen.add(id);
      let inst = instances.get(id);
      if (!inst) {
        inst = { states: [], effects: [], cursor: 0 };
        instances.set(id, inst);
      }
      inst.cursor = 0;
      const prev = activeInstance;
      activeInstance = inst;
      const rendered = node.type({ ...node.props, children: node.children });
      activeInstance = prev;
      return mountNode(rendered, id, seen);
    }
    return {
      ...node,
      children: (node.children || []).map((child, idx) => mountNode(child, `${id}.c${idx}`, seen)),
    };
  };

  const renderTree = (element, { flushEffects = true } = {}) => {
    const seen = new Set();
    pendingEffects.length = 0;
    const tree = mountNode(element, "root", seen);
    for (const id of [...instances.keys()]) {
      if (!seen.has(id)) instances.delete(id);
    }
    if (flushEffects) {
      while (pendingEffects.length > 0) {
        const eff = pendingEffects.shift();
        eff();
      }
    }
    return tree;
  };

  const collectText = (node) => {
    if (node == null || typeof node === "boolean") return "";
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(collectText).join(" ").replace(/\s+/g, " ").trim();
    if (typeof node === "object") return collectText(node.children);
    return "";
  };

  const findAll = (node, pred, out = []) => {
    if (!node || typeof node !== "object") return out;
    if (Array.isArray(node)) {
      for (const item of node) findAll(item, pred, out);
      return out;
    }
    if (pred(node)) out.push(node);
    if (node.children) findAll(node.children, pred, out);
    return out;
  };

  const harnessReact = createHarnessReact();
  const JsonViewer = createJsonViewer(harnessReact, {
    search: () => null,
    copy: () => null,
    check: () => null,
  });

  // Root(1) + 3 keys = 4. Branch `a` needs 2 items + 1 "Show more" = 3 -> 7 (exact fit).
  // Branch `b` needs 2 -> 9 > 7 (left collapsed!).
  const sample = {
    a: ["alpha-1", "alpha-2", "alpha-3"],
    b: ["beta-1", "beta-2"],
    c: ["gamma-1", "gamma-2"],
  };

  const renderSample = (opts) =>
    renderTree(
      harnessReact.createElement(JsonViewer, {
        data: sample,
        maxAutoExpandRows: 7,
        pageSize: 2,
      }),
      opts,
    );

  // Initial render (default mode): budget enforced immediately without running effects.
  let tree = renderSample({ flushEffects: false });
  assert.match(collectText(tree), /Expanded up to 7 rows/);
  assert.match(collectText(tree), /"alpha-1"/);
  assert.match(collectText(tree), /"alpha-2"/);
  assert.doesNotMatch(collectText(tree), /"alpha-3"/);
  assert.doesNotMatch(collectText(tree), /"beta-1"/);
  assert.match(collectText(tree), /Show 1 more \(1 remaining\)/);

  // Manually open collapsed branch `b` by hand.
  const bToggle = findAll(
    tree,
    (el) => el.type === "button" && el.props?.className === "bwv-json-toggle" && el.props?.["aria-label"] === "Expand",
  )[0];
  assert.ok(bToggle, "expected collapsed toggle for branch b");
  bToggle.props.onClick();
  tree = renderSample();
  assert.match(collectText(tree), /"beta-1"/);
  assert.match(collectText(tree), /"beta-2"/);

  // Click "Show 1 more" on branch `a` to expand its page from 2 to 3.
  const showMoreBtn = findAll(
    tree,
    (el) => el.type === "button" && collectText(el).includes("Show 1 more"),
  )[0];
  assert.ok(showMoreBtn, "expected Show more button on branch a");
  showMoreBtn.props.onClick();
  tree = renderSample();
  assert.match(collectText(tree), /"alpha-3"/);

  // Type search query "a" (matches all 3 keys via "alpha", "beta", "gamma").
  // On the very first render (before effects), the fresh view enforces the budget,
  // re-collapses manually opened `b`, and resets `a`'s pageSize back to 2!
  let searchInput = findAll(tree, (el) => el.type === "input" && el.props?.type === "search")[0];
  searchInput.props.onChange({ target: { value: "a" } });
  tree = renderSample({ flushEffects: false });
  assert.match(collectText(tree), /Expanded up to 7 rows/);
  assert.match(collectText(tree), /"alpha-1"/);
  assert.match(collectText(tree), /"alpha-2"/);
  assert.doesNotMatch(collectText(tree), /"alpha-3"/);
  assert.doesNotMatch(collectText(tree), /"beta-1"/);
  assert.match(collectText(tree), /Show 1 more \(1 remaining\)/);

  // Narrow search to "alpha" (only branch `a` matches: root 1 + 1 key + a(3) = 5 <= 7 -> no notice).
  searchInput = findAll(tree, (el) => el.type === "input" && el.props?.type === "search")[0];
  searchInput.props.onChange({ target: { value: "alpha" } });
  tree = renderSample({ flushEffects: false });
  assert.match(collectText(tree), /"alpha-1"/);
  assert.match(collectText(tree), /"alpha-2"/);
  assert.doesNotMatch(collectText(tree), /"alpha-3"/);
  assert.match(collectText(tree), /Show 1 more \(1 remaining\)/);
  assert.doesNotMatch(collectText(tree), /Expanded up to 7 rows/);

  // Collapse hides the notice and collapses child branches on the very first render.
  const collapseBtn = findAll(tree, (el) => el.type === "button" && collectText(el) === "Collapse")[0];
  collapseBtn.props.onClick();
  tree = renderSample({ flushEffects: false });
  assert.doesNotMatch(collectText(tree), /"alpha-1"/);
  assert.doesNotMatch(collectText(tree), /Expanded up to 7 rows/);

  // Expand re-applies the bounded plan on the very first render.
  const expandBtn = findAll(tree, (el) => el.type === "button" && collectText(el) === "Expand")[0];
  expandBtn.props.onClick();
  tree = renderSample({ flushEffects: false });
  assert.match(collectText(tree), /"alpha-1"/);
  assert.match(collectText(tree), /"alpha-2"/);
  assert.doesNotMatch(collectText(tree), /"alpha-3"/);
});

test("NotebookView: bounds initial cells, outputs, and live HTML iframes, evicts on manual preview, and resets across notebooks", () => {
  const stateSlots = [];
  let hookIdx = 0;
  let pendingEffects = [];

  const stubReact = {
    Fragment: Symbol("Fragment"),
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (init) => {
      const i = hookIdx++;
      if (!(i in stateSlots)) stateSlots[i] = typeof init === "function" ? init() : init;
      const setState = (val) => {
        stateSlots[i] = typeof val === "function" ? val(stateSlots[i]) : val;
      };
      return [stateSlots[i], setState];
    },
    useMemo: (fn) => fn(),
    useEffect: (fn) => {
      pendingEffects.push(fn);
    },
  };

  const renderNb = (Component, props, { flushEffects = true } = {}) => {
    hookIdx = 0;
    pendingEffects = [];
    const tree = Component(props);
    if (flushEffects) {
      while (pendingEffects.length > 0) pendingEffects.shift()();
    }
    return tree;
  };

  const collectText = (node) => {
    if (node == null || typeof node === "boolean") return "";
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(collectText).join(" ").replace(/\s+/g, " ").trim();
    if (typeof node === "object") return collectText(node.children);
    return "";
  };

  const findAll = (node, pred, out = []) => {
    if (!node || typeof node !== "object") return out;
    if (Array.isArray(node)) {
      for (const item of node) findAll(item, pred, out);
      return out;
    }
    if (pred(node)) out.push(node);
    if (node.children) findAll(node.children, pred, out);
    return out;
  };

  const sanitizedInputs = [];
  const NotebookView = createNotebookView(stubReact, {
    ctx: {},
    sanitizeHtml: (html) => {
      sanitizedInputs.push(html);
      return `SAFE:${html}`;
    },
  });

  // 51 cells total:
  // - Cell 0 has 11 HTML outputs (10 live iframes + 1 hidden 11th HTML output).
  // - Cell 1 has 1 HTML output (11th visible HTML output, paused on first render).
  // - Cell 50 (hidden behind 50-cell cap) has 1 HTML output.
  const cells = [];
  const cell0Outputs = [];
  for (let i = 0; i < 10; i++) {
    cell0Outputs.push({ output_type: "display_data", data: { "text/html": `<p>c0-out-${i}</p>` } });
  }
  cell0Outputs.push({ output_type: "display_data", data: { "text/html": "<p>c0-out-10-hidden</p>" } });
  cells.push({ cell_type: "code", execution_count: 1, source: "cell_0()", outputs: cell0Outputs });

  cells.push({
    cell_type: "code",
    execution_count: 2,
    source: "cell_1()",
    outputs: [{ output_type: "display_data", data: { "text/html": "<p>c1-out-0-paused</p>" } }],
  });

  for (let i = 2; i < 50; i++) {
    cells.push({ cell_type: "code", execution_count: i + 1, source: `cell_${i}()`, outputs: [] });
  }
  cells.push({
    cell_type: "code",
    execution_count: 51,
    source: "cell_50_hidden()",
    outputs: [{ output_type: "display_data", data: { "text/html": "<p>c50-out-0-hidden</p>" } }],
  });

  const nb1 = JSON.stringify({ metadata: { kernelspec: { display_name: "Python 3" } }, cells });

  // Initial render (before effects): 50 cells, 10 outputs in cell 0, 10 live iframes, only 10 sanitizeHtml calls.
  let tree = renderNb(NotebookView, { text: nb1 }, { flushEffects: false });
  assert.match(collectText(tree), /Python 3 · showing 50 of 51 cells/);
  assert.equal(findAll(tree, (el) => el.props?.className === "bwv-nb-cell bwv-nb-code").length, 50);
  assert.doesNotMatch(collectText(tree), /cell_50_hidden/);
  assert.equal(findAll(tree, (el) => el.type === "iframe").length, 10);
  assert.equal(sanitizedInputs.length, 10);
  assert.equal(sanitizedInputs.includes("<p>c0-out-10-hidden</p>"), false);
  assert.equal(sanitizedInputs.includes("<p>c1-out-0-paused</p>"), false);
  assert.equal(sanitizedInputs.includes("<p>c50-out-0-hidden</p>"), false);

  const showMoreOutputsBtn = findAll(
    tree,
    (el) => el.type === "button" && collectText(el).includes("Show 1 more outputs (1 remaining)"),
  )[0];
  assert.ok(showMoreOutputsBtn, "expected Show more outputs button on cell 0");

  // Expand cell 0 outputs: 11th output appears as paused Preview HTML; live iframes remain capped at 10.
  sanitizedInputs.length = 0;
  showMoreOutputsBtn.props.onClick();
  tree = renderNb(NotebookView, { text: nb1 });
  assert.equal(findAll(tree, (el) => el.type === "iframe").length, 10);
  assert.equal(sanitizedInputs.length, 10);
  assert.equal(sanitizedInputs.includes("<p>c0-out-10-hidden</p>"), false);
  assert.equal(
    findAll(tree, (el) => el.type === "button" && collectText(el) === "Preview HTML").length,
    2,
  );

  // Expand remaining cells: cell 50 appears with its HTML output paused; live iframes stay at 10.
  const showMoreCellsBtn = findAll(
    tree,
    (el) => el.type === "button" && collectText(el).includes("Show 1 more cells (1 remaining)"),
  )[0];
  assert.ok(showMoreCellsBtn, "expected Show more cells button");
  sanitizedInputs.length = 0;
  showMoreCellsBtn.props.onClick();
  tree = renderNb(NotebookView, { text: nb1 });
  assert.equal(findAll(tree, (el) => el.props?.className === "bwv-nb-cell bwv-nb-code").length, 51);
  assert.match(collectText(tree), /cell_50_hidden/);
  assert.equal(findAll(tree, (el) => el.type === "iframe").length, 10);
  assert.equal(sanitizedInputs.includes("<p>c50-out-0-hidden</p>"), false);

  // Manually preview cell 50's paused HTML output: mounts cell 50's iframe and evicts an earlier frame (still 10 total).
  const previewButtons = findAll(tree, (el) => el.type === "button" && collectText(el) === "Preview HTML");
  assert.equal(previewButtons.length, 3);
  sanitizedInputs.length = 0;
  previewButtons[2].props.onClick();
  tree = renderNb(NotebookView, { text: nb1 });
  const iframesAfterManual = findAll(tree, (el) => el.type === "iframe");
  assert.equal(iframesAfterManual.length, 10);
  assert.ok(
    iframesAfterManual.some((el) => el.props.srcDoc === "SAFE:<p>c50-out-0-hidden</p>"),
    "expected manually previewed cell 50 iframe to mount",
  );
  assert.equal(
    iframesAfterManual.some((el) => el.props.srcDoc === "SAFE:<p>c0-out-9</p>"),
    false,
    "expected an earlier auto-mounted iframe to be evicted when a manual preview needed a slot",
  );

  // Preview a second paused frame: total live frames still never exceeds 10.
  const nextPreviewBtn = findAll(tree, (el) => el.type === "button" && collectText(el) === "Preview HTML")[0];
  nextPreviewBtn.props.onClick();
  tree = renderNb(NotebookView, { text: nb1 });
  assert.equal(findAll(tree, (el) => el.type === "iframe").length, 10);

  // Opening a second notebook after expanding the first resets cell/output/iframe state immediately on first render.
  const nb2Cells = Array.from({ length: 52 }, (_, i) => ({
    cell_type: "code",
    execution_count: i + 1,
    source: `nb2_cell_${i}()`,
    outputs:
      i === 0
        ? Array.from({ length: 12 }, (_, oi) => ({
            output_type: "display_data",
            data: { "text/html": `<p>nb2-c0-out-${oi}</p>` },
          }))
        : [],
  }));
  const nb2 = JSON.stringify({ metadata: { kernelspec: { display_name: "Python 3" } }, cells: nb2Cells });
  sanitizedInputs.length = 0;
  tree = renderNb(NotebookView, { text: nb2 }, { flushEffects: false });
  assert.match(collectText(tree), /Python 3 · showing 50 of 52 cells/);
  assert.equal(findAll(tree, (el) => el.props?.className === "bwv-nb-cell bwv-nb-code").length, 50);
  assert.doesNotMatch(collectText(tree), /nb2_cell_50/);
  assert.equal(findAll(tree, (el) => el.type === "iframe").length, 10);
  assert.equal(sanitizedInputs.length, 10);
  assert.ok(
    findAll(tree, (el) => el.type === "button" && collectText(el).includes("Show 2 more outputs (2 remaining)")).length === 1,
  );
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
          GIT_COMMITTER_NAME: "Willem Ave",
          GIT_COMMITTER_EMAIL: "willem@example.com",
          // Fixed dates keep SHAs stable; an all-digit short SHA would not link without commit context.
          GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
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

    const slots = [];
    let idx = 0;
    const effectRecords = [];
    let effectCursor = 0;
    let stateChanges = 0;

    const stubReact = {
      Fragment: Symbol("Fragment"),
      createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
      useState: (init) => {
        const i = idx++;
        if (!(i in slots)) slots[i] = typeof init === "function" ? init() : init;
        const setState = (val) => {
          stateChanges++;
          slots[i] = typeof val === "function" ? val(slots[i]) : val;
        };
        return [slots[i], setState];
      },
      useRef: (init) => {
        const i = idx++;
        if (!(i in slots)) slots[i] = { current: init };
        return slots[i];
      },
      useMemo: (fn) => fn(),
      useCallback: (fn) => fn,
      useEffect: (fn, deps) => {
        const i = effectCursor++;
        const prev = effectRecords[i];
        const changed =
          !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, j) => !Object.is(d, prev.deps[j]));
        effectRecords[i] = { fn, deps, cleanup: prev?.cleanup, dirty: changed };
      },
      useSyncExternalStore: (_sub, get) => get(),
      memo: (c) => c,
    };

    const settingsStore = createSettingsStore(null);
    if (extraRoots.length > 0) settingsStore.update({ extraRoots });

    const CommitPanel = createCommitPanel(stubReact, {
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

    const renderOnce = () => {
      idx = 0;
      effectCursor = 0;
      const tree = CommitPanel({
        target,
        parsed,
        conversation: { scope: "channel:test", channelId: "ch-1", threadRootId: "" },
        host,
        git,
        open,
      });
      for (const rec of effectRecords) {
        if (rec.dirty) {
          rec.dirty = false;
          if (typeof rec.cleanup === "function") rec.cleanup();
          rec.cleanup = rec.fn();
        }
      }
      return tree;
    };

    let tree = renderOnce();
    for (let attempt = 0; attempt < 60; attempt++) {
      await new Promise((r) => setTimeout(r, 25));
      if (stateChanges > 0) {
        stateChanges = 0;
        tree = renderOnce();
        if (slots[0]?.kind === "error") {
          effectRecords.forEach((r) => r.cleanup?.());
          throw new Error(`CommitPanel errored for ${target}: ${slots[0].error}`);
        }
        let workspaceProps = null;
        walkNodes(tree, (el) => {
          if (typeof el.type === "function" && el.type.name === "DiffWorkspace") workspaceProps = el.props;
        });
        if (workspaceProps && !workspaceProps.bodyOverride) {
          return { tree, workspaceProps, cleanup: () => effectRecords.forEach((r) => r.cleanup?.()) };
        }
      }
    }
    effectRecords.forEach((r) => r.cleanup?.());
    throw new Error(`CommitPanel did not settle for ${target}`);
  };

  try {
    const primary = makeRepo("buzz-app", "git@github.com:block/buzz-app.git");
    writeFileSync(join(primary.dir, "app.txt"), "buzz-app\n");
    primary.run("add", ".");
    primary.run("commit", "-m", "Primary repo commit");

    const secondary = makeRepo("agents", "org-49461806@github.com:acme/agents.git");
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
      primaryGitHubRepo: "block/buzz-app",
      dirs: [primary.dir, secondary.dir],
      dirForGitHubRepo: (r) => (r === "block/buzz-app" ? primary.dir : r === "acme/agents" ? secondary.dir : ""),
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
      assert.deepEqual(titles, ["acme/agents"]);
      assert.deepEqual(hrefs, [`https://github.com/acme/agents/commit/${secondarySha}`]);
      assert.equal(fastRes.workspaceProps.shareableLink, `https://github.com/acme/agents/commit/${secondarySha}`);

      let parentBtn = null;
      walkNodes(fastRes.workspaceProps.summaryBanner, (el) => {
        if (el.type === "button" && el.props?.className === "bwv-commit-parent") parentBtn = el;
      });
      assert.ok(parentBtn, "expected parent button");
      parentBtn.props.onClick();
      assert.deepEqual(openedFast, [`https://github.com/acme/agents/commit/${secondaryParentSha}`]);
    } finally {
      fastRes.cleanup();
    }

    // 2. Discovered secondary checkout via fallbackDirs (not in channel index) also derives acme/agents.
    const discoveredIndex = {
      primaryGitHubRepo: "block/buzz-app",
      dirs: [primary.dir],
      dirForGitHubRepo: (r) => (r === "block/buzz-app" ? primary.dir : ""),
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
      assert.deepEqual(titles, ["acme/agents"]);
      assert.deepEqual(hrefs, [`https://github.com/acme/agents/commit/${secondarySha}`]);
      assert.equal(discoveredRes.workspaceProps.shareableLink, `https://github.com/acme/agents/commit/${secondarySha}`);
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
        primaryGitHubRepo: "block/buzz-app",
        dirs: [primary.dir, localOnly.dir],
        dirForGitHubRepo: (r) => (r === "block/buzz-app" ? primary.dir : ""),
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
    const prCommitUrl = `https://github.com/acme/agents/pull/11642/commits/${secondarySha}`;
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
                html_url: `https://github.com/block/buzz-app/commit/${remoteOnlySha}`,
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
      assert.deepEqual(ghArgs, ["commit", "block/buzz-app", remoteOnlySha.slice(0, 9)]);
      assert.equal(ghRes.workspaceProps.shareableLink, `https://github.com/block/buzz-app/commit/${remoteOnlySha}`);
    } finally {
      ghRes.cleanup();
    }
  } finally {
    rmSync(tmpBase, { recursive: true, force: true });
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

test("parseDocxPreview and DocxView enforce shared block, cell, and text budgets", async () => {
  const enc = (s) => new TextEncoder().encode(s);
  const makeStoredZip = (files) => {
    const localParts = [];
    const centralParts = [];
    let offset = 0;
    for (const [name, content] of files) {
      const nameBytes = enc(name);
      const data = enc(content);
      const local = new Uint8Array(30 + nameBytes.length + data.length);
      const lv = new DataView(local.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint32(18, data.length, true);
      lv.setUint32(22, data.length, true);
      lv.setUint16(26, nameBytes.length, true);
      local.set(nameBytes, 30);
      local.set(data, 30 + nameBytes.length);
      localParts.push(local);

      const central = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(central.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint32(20, data.length, true);
      cv.setUint32(24, data.length, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint32(42, offset, true);
      central.set(nameBytes, 46);
      centralParts.push(central);
      offset += local.length;
    }
    const cdSize = centralParts.reduce((s, p) => s + p.length, 0);
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, files.length, true);
    ev.setUint16(10, files.length, true);
    ev.setUint32(12, cdSize, true);
    ev.setUint32(16, offset, true);
    const out = new Uint8Array(offset + cdSize + eocd.length);
    let pos = 0;
    for (const part of [...localParts, ...centralParts, eocd]) {
      out.set(part, pos);
      pos += part.length;
    }
    return out;
  };

  // Minimal XML DOMParser supporting nested elements, self-closing tags, childNodes, and getElementsByTagName.
  const parseSimpleXml = (xml) => {
    const tokenRe = /<(\/?)([\w:-]+)([^>]*?)(\/?)>|([^<]+)/g;
    const makeEl = (nodeName, attrs) => ({
      nodeType: 1,
      nodeName,
      localName: nodeName.includes(":") ? nodeName.split(":").pop() : nodeName,
      attrs,
      childNodes: [],
      getAttribute(k) {
        return this.attrs[k] ?? null;
      },
      get textContent() {
        return this.childNodes.map((c) => (c.nodeType === 3 ? c.textContent : c.textContent)).join("");
      },
      getElementsByTagName(name) {
        const out = [];
        const walk = (node) => {
          for (const ch of node.childNodes) {
            if (ch.nodeType !== 1) continue;
            if (ch.nodeName === name) out.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return out;
      },
    });
    const root = makeEl("#document", {});
    const stack = [root];
    let match;
    while ((match = tokenRe.exec(xml)) !== null) {
      if (match[5] !== undefined) {
        stack[stack.length - 1].childNodes.push({ nodeType: 3, textContent: match[5] });
        continue;
      }
      const [, isClose, tagName, rawAttrs, isSelfClose] = match;
      if (isClose) {
        if (stack.length > 1) stack.pop();
        continue;
      }
      const attrs = {};
      for (const am of rawAttrs.matchAll(/([\w:-]+)="([^"]*)"/g)) attrs[am[1]] = am[2];
      const el = makeEl(tagName, attrs);
      stack[stack.length - 1].childNodes.push(el);
      if (!isSelfClose) stack.push(el);
    }
    root.documentElement = root.childNodes.find((c) => c.nodeType === 1) || root;
    return root;
  };

  const prevDomParser = globalThis.DOMParser;
  globalThis.DOMParser = class {
    parseFromString(xml) {
      return parseSimpleXml(xml);
    }
  };

  try {
    // Two tables (4 cells each, including empty <w:tc/> and <w:tc><w:p/></w:tc>) totaling 8 cells.
    const twoTableDocx = makeStoredZip([
      [
        "word/document.xml",
        `<w:document><w:body>
          <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Report</w:t></w:r></w:p>
          <w:tbl>
            <w:tr><w:tc><w:p><w:r><w:t>A1</w:t></w:r></w:p></w:tc><w:tc/></w:tr>
            <w:tr><w:tc><w:p/></w:tc><w:tc><w:p><w:r><w:t>B2</w:t></w:r></w:p></w:tc></w:tr>
          </w:tbl>
          <w:tbl>
            <w:tr><w:tc><w:p><w:r><w:t>C1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>C2</w:t></w:r></w:p></w:tc></w:tr>
            <w:tr><w:tc><w:p><w:r><w:t>D1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>D2</w:t></w:r></w:p></w:tc></w:tr>
          </w:tbl>
        </w:body></w:document>`,
      ],
    ]);

    // 1. Exact fit across two tables (8 cells, including 2 empty cells) does not truncate.
    const exactBlocks = await parseDocxPreview(twoTableDocx, { maxTotalCells: 8 });
    assert.equal(exactBlocks.truncated, false);
    assert.equal(exactBlocks.length, 3);
    assert.deepEqual(exactBlocks[1].rows, [["A1", ""], ["", "B2"]]);
    assert.deepEqual(exactBlocks[2].rows, [["C1", "C2"], ["D1", "D2"]]);

    // 2. Shared cell budget across both tables counts empty cells and stops at 5 cells total.
    const cappedCells = await parseDocxPreview(twoTableDocx, { maxTotalCells: 5 });
    assert.equal(cappedCells.truncated, true);
    const retainedTables = cappedCells.filter((b) => b.kind === "table");
    const totalRetainedCells = retainedTables.reduce(
      (sum, tbl) => sum + tbl.rows.reduce((rSum, row) => rSum + row.length, 0),
      0,
    );
    assert.equal(totalRetainedCells, 5);
    assert.deepEqual(retainedTables[0].rows, [["A1", ""], ["", "B2"]]);
    assert.deepEqual(retainedTables[1].rows, [["C1"]]);

    // 3. Block and character budgets bound output cleanly and flag truncation.
    const cappedBlocks = await parseDocxPreview(twoTableDocx, { maxBlocks: 2 });
    assert.equal(cappedBlocks.truncated, true);
    assert.equal(cappedBlocks.length, 2);

    const cappedChars = await parseDocxPreview(twoTableDocx, { maxTotalChars: 9 });
    assert.equal(cappedChars.truncated, true);
    const allText = cappedChars
      .map((b) => (b.kind === "table" ? b.rows.flat().join("") : b.text))
      .join("");
    assert.ok(allText.length <= 10, `expected bounded text <= 10 chars (with ellipsis), got ${allText.length}`);

    // 4. DocxView renders only the bounded cells and shows a status notice when truncated.
    const createHarness = (parseFn) => {
      let states = [];
      let stateIdx = 0;
      let pendingEffects = [];
      const stubReact = {
        createElement: (type, props, ...children) => ({
          type,
          props: props || {},
          children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
        }),
        useState: (initial) => {
          const idx = stateIdx++;
          if (!(idx in states)) states[idx] = typeof initial === "function" ? initial() : initial;
          return [
            states[idx],
            (next) => {
              states[idx] = typeof next === "function" ? next(states[idx]) : next;
            },
          ];
        },
        useEffect: (fn) => {
          pendingEffects.push(fn);
        },
      };
      const DocxView = createDocxView(stubReact, { parseDocx: parseFn });
      const renderOnce = (props) => {
        stateIdx = 0;
        pendingEffects = [];
        return DocxView(props);
      };
      const runEffects = async () => {
        for (const fn of pendingEffects) fn();
        await new Promise((r) => setTimeout(r, 0));
      };
      return { renderOnce, runEffects };
    };

    const collectNodes = (node, predicate, out = []) => {
      if (!node || typeof node !== "object") return out;
      if (predicate(node)) out.push(node);
      for (const ch of node.children || []) collectNodes(ch, predicate, out);
      return out;
    };

    const truncatedHarness = createHarness((bytes) => parseDocxPreview(bytes, { maxTotalCells: 5 }));
    truncatedHarness.renderOnce({ bytes: twoTableDocx, fileName: "report.docx" });
    await truncatedHarness.runEffects();
    const truncatedTree = truncatedHarness.renderOnce({ bytes: twoTableDocx, fileName: "report.docx" });
    const renderedTds = collectNodes(truncatedTree, (n) => n.type === "td");
    assert.equal(renderedTds.length, 5);
    const statusBanners = collectNodes(truncatedTree, (n) => n.props?.role === "status");
    assert.equal(statusBanners.length, 1);

    const exactHarness = createHarness((bytes) => parseDocxPreview(bytes, { maxTotalCells: 8 }));
    exactHarness.renderOnce({ bytes: twoTableDocx, fileName: "report.docx" });
    await exactHarness.runEffects();
    const exactTree = exactHarness.renderOnce({ bytes: twoTableDocx, fileName: "report.docx" });
    assert.equal(collectNodes(exactTree, (n) => n.type === "td").length, 8);
    assert.equal(collectNodes(exactTree, (n) => n.props?.role === "status").length, 0);
  } finally {
    if (prevDomParser === undefined) delete globalThis.DOMParser;
    else globalThis.DOMParser = prevDomParser;
  }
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
    };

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
    let stageProps = null;
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      stageProps = renderPanel().props;
      if (!stageProps?.loading) break;
      await new Promise((r) => setTimeout(r, 15));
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
      };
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
      const deadline = Date.now() + 2000;
      let props = null;
      while (Date.now() < deadline) {
        props = render().props;
        if (!props?.loading) break;
        await new Promise((r) => setTimeout(r, 10));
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
    };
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
    const deadline = Date.now() + 3000;
    let props = null;
    while (Date.now() < deadline) {
      props = render().props;
      if (!props?.loading) break;
      await new Promise((r) => setTimeout(r, 10));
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

test("scroll-store persists LRU offsets, restores across remount/tab-hide/TabSlot moves, and respects user scroll to 0", async () => {
  const { createScrollStore, attachScrollPersistence } = await import("../src/scroll-store.js");
  const backing = new Map();
  const storage = {
    getItem: (k) => (backing.has(k) ? backing.get(k) : null),
    setItem: (k, v) => backing.set(k, v),
  };

  // 1. Bounded LRU persistence across store instances.
  const storeA = createScrollStore({ storage, storageKey: "test.scroll.v1", maxEntries: 2, debounceMs: 0 });
  storeA.set("a", { top: 120, left: 10, anchorPath: "src/a.js", anchorOffset: 24 });
  storeA.set("b", { top: 340, left: 0 });
  storeA.get("a"); // refresh LRU recency
  storeA.set("c", { top: 560, left: 4 });
  assert.equal(storeA.get("b"), null, "least-recently-used key should be evicted");
  assert.equal(storeA.get("a")?.top, 120);
  assert.equal(storeA.get("a")?.anchorPath, "src/a.js");

  const storeB = createScrollStore({ storage, storageKey: "test.scroll.v1", maxEntries: 2, debounceMs: 0 });
  assert.equal(storeB.get("a")?.top, 120);
  assert.equal(storeB.get("c")?.top, 560);

  // 2. DOM persistence across hidden tab transitions, TabSlot reparenting, and async layout settle.
  const prevRO = globalThis.ResizeObserver;
  const prevIO = globalThis.IntersectionObserver;
  const prevMO = globalThis.MutationObserver;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;

  const roCallbacks = [];
  const moCallbacks = [];
  const rafQueue = new Map();
  let nextRaf = 1;
  const flushRafs = () => {
    const batch = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, fn] of batch) fn();
  };

  globalThis.ResizeObserver = class {
    constructor(cb) { this.cb = cb; roCallbacks.push(cb); }
    observe() {}
    disconnect() {}
  };
  globalThis.IntersectionObserver = undefined;
  globalThis.MutationObserver = class {
    constructor(cb) { this.cb = cb; moCallbacks.push(cb); }
    observe() {}
    disconnect() {}
  };
  globalThis.requestAnimationFrame = (fn) => {
    const id = nextRaf++;
    rafQueue.set(id, fn);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => rafQueue.delete(id);

  try {
    const makeEl = ({ scrollHeight = 2000, clientHeight = 400 } = {}) => {
      const listeners = new Map();
      const attrs = new Map();
      const el = {
        isConnected: true,
        clientHeight,
        scrollHeight,
        _scrollTop: 0,
        get scrollTop() { return this._scrollTop; },
        set scrollTop(v) {
          const max = Math.max(0, this.scrollHeight - this.clientHeight);
          this._scrollTop = Math.max(0, Math.min(max, v));
        },
        scrollLeft: 0,
        dataset: {},
        parentElement: null,
        hasAttribute: (k) => attrs.has(k),
        getAttribute: (k) => attrs.get(k) ?? null,
        setAttribute: (k, v) => attrs.set(k, String(v)),
        removeAttribute: (k) => attrs.delete(k),
        closest(selector) {
          let cur = this;
          while (cur) {
            if (selector.includes("data-covered") && cur.getAttribute("data-covered") === "true") return cur;
            if (selector.includes("[hidden]") && cur.hasAttribute("hidden")) return cur;
            if (selector === "[data-tab-host]" && cur.hasAttribute("data-tab-host")) return cur;
            cur = cur.parentElement;
          }
          return null;
        },
        addEventListener: (t, fn) => {
          if (!listeners.has(t)) listeners.set(t, new Set());
          listeners.get(t).add(fn);
        },
        removeEventListener: (t, fn) => listeners.get(t)?.delete(fn),
        dispatch: (t) => {
          for (const fn of listeners.get(t) || []) fn({ target: el, currentTarget: el });
        },
      };
      return el;
    };

    const slotA = makeEl();
    const slotB = makeEl();
    const tabHost = makeEl();
    tabHost.setAttribute("data-tab-host", "");
    tabHost.parentElement = slotA;
    const tabPanel = makeEl();
    tabPanel.setAttribute("role", "tabpanel");
    tabPanel.parentElement = tabHost;
    const scroller = makeEl({ scrollHeight: 3000, clientHeight: 500 });
    scroller.parentElement = tabPanel;

    const liveStore = createScrollStore({ storage, storageKey: "test.scroll.live", debounceMs: 0 });
    const detach1 = attachScrollPersistence(scroller, { scrollKey: "diff:test", store: liveStore });

    // Scroll down while visible.
    scroller.scrollTop = 920;
    scroller.dispatch("scroll");
    assert.equal(liveStore.get("diff:test")?.top, 920);

    // Hide tab (PanelWorkspace data-covered="true"): WebKit resets scrollTop to 0 and may fire scroll.
    tabPanel.setAttribute("data-covered", "true");
    scroller.scrollTop = 0;
    scroller.dispatch("scroll");
    assert.equal(liveStore.get("diff:test")?.top, 920, "hidden scroll event must not overwrite saved offset");
    for (const cb of moCallbacks) cb([]);

    // Reveal tab: offset restores to 920.
    tabPanel.removeAttribute("data-covered");
    for (const cb of moCallbacks) cb([]);
    flushRafs();
    assert.equal(scroller.scrollTop, 920);

    // Simulate TabSlot moving tabHost to slotB at same size (WebKit resets scrollTop to 0).
    tabHost.parentElement = slotB;
    scroller.scrollTop = 0;
    for (const cb of moCallbacks) cb([]);
    flushRafs();
    assert.equal(scroller.scrollTop, 920);

    // Intentional scroll back to 0 while visible must stick.
    scroller.scrollTop = 0;
    scroller.dispatch("scroll");
    assert.equal(liveStore.get("diff:test")?.top, 0);
    detach1();

    // Remount with async content growth: initially scrollHeight=400 (clamps to 0), then grows to 2400.
    liveStore.set("diff:remount", { top: 1100, left: 12 }, { immediate: true });
    const remounted = makeEl({ scrollHeight: 400, clientHeight: 400 });
    const detach2 = attachScrollPersistence(remounted, { scrollKey: "diff:remount", store: liveStore });
    assert.equal(remounted.scrollTop, 0);
    // Unmounting before async settle completes must NOT clobber saved offset with 0.
    detach2();
    assert.equal(liveStore.get("diff:remount")?.top, 1100);

    const remounted2 = makeEl({ scrollHeight: 400, clientHeight: 400 });
    const detach3 = attachScrollPersistence(remounted2, { scrollKey: "diff:remount", store: liveStore });
    remounted2.scrollHeight = 2400;
    for (const cb of roCallbacks) cb([]);
    assert.equal(remounted2.scrollTop, 1100);
    assert.equal(remounted2.scrollLeft, 12);
    detach3();
  } finally {
    globalThis.ResizeObserver = prevRO;
    globalThis.IntersectionObserver = prevIO;
    globalThis.MutationObserver = prevMO;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
  }
});

test("preserveScrollAroundRerender pins container and shadow pre heights and prevents WebKit scroll-to-top on first comment", async () => {
  const { preserveScrollAroundRerender } = await import("../src/pierre.js");
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;
  const rafs = new Map();
  let nextRaf = 1;
  globalThis.requestAnimationFrame = (fn) => {
    const id = nextRaf++;
    rafs.set(id, fn);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => rafs.delete(id);

  try {
    const listeners = new Map();
    const scroller = {
      scrollTop: 1450,
      scrollLeft: 36,
      scrollHeight: 4000,
      clientHeight: 600,
      dataset: {},
      addEventListener: (t, fn) => {
        if (!listeners.has(t)) listeners.set(t, new Set());
        listeners.get(t).add(fn);
      },
      removeEventListener: (t, fn) => listeners.get(t)?.delete(fn),
      dispatch: (t) => {
        for (const fn of listeners.get(t) || []) fn();
      },
    };
    let preReadCount = 0;
    const pre = {
      style: { minHeight: "" },
      get offsetHeight() {
        preReadCount++;
        return 420;
      },
    };
    let sawPinnedHeight = "";
    let sawPrePinnedHeight = "";
    let sawGuardDuringRebuild = "";
    const container = {
      offsetHeight: 440,
      style: { minHeight: "" },
      closest: (sel) => (sel === ".bwv-scroll" ? scroller : null),
    };
    const instances = [
      {
        instance: {
          fileContainer: {
            shadowRoot: { querySelector: (sel) => (sel === "pre" ? pre : null) },
          },
        },
      },
    ];

    const cancel = preserveScrollAroundRerender(container, instances, () => {
      sawPinnedHeight = container.style.minHeight;
      sawPrePinnedHeight = pre.style.minHeight;
      sawGuardDuringRebuild = scroller.dataset.bwvScrollGuard;
      // Simulate WebKit bug 308027 clamping scrollTop to 0 during innerHTML swap.
      scroller.scrollTop = 0;
      scroller.scrollLeft = 0;
    });

    assert.equal(sawPinnedHeight, "440px");
    assert.equal(sawPrePinnedHeight, "420px");
    assert.equal(sawGuardDuringRebuild, "true");
    assert.ok(preReadCount >= 2, "must force layout read on pre while pinned");
    assert.equal(container.style.minHeight, "", "minHeight must unpin after rebuild");
    assert.equal(pre.style.minHeight, "", "shadow pre minHeight must unpin after rebuild");
    assert.equal(scroller.scrollTop, 1450, "scrollTop must be restored immediately after rebuild");
    assert.equal(scroller.scrollLeft, 36);

    // Simulate async WebKit layout clamp before the follow-up rAF fires.
    scroller.scrollTop = 0;
    for (const fn of [...rafs.values()]) fn();
    rafs.clear();
    assert.equal(scroller.scrollTop, 1450, "follow-up rAF must defeat async WebKit clamp");
    assert.equal(scroller.dataset.bwvScrollGuard, undefined, "scroll guard must clear after rAF");
    cancel();

    // User wheel input cancels the follow-up rAF restore so we never fight the user.
    scroller.scrollTop = 1450;
    preserveScrollAroundRerender(container, instances, () => {
      scroller.scrollTop = 0;
    });
    assert.equal(scroller.scrollTop, 1450);
    scroller.scrollTop = 200;
    scroller.dispatch("wheel");
    for (const fn of [...rafs.values()]) fn();
    rafs.clear();
    assert.equal(scroller.scrollTop, 200, "user scroll must not be overridden");
  } finally {
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
  }
});

test("scroll-store preserves pending diff anchor through clamped async scroll events and cancels on keyboard input", async () => {
  const { createScrollStore, attachScrollPersistence } = await import("../src/scroll-store.js");
  const prevRO = globalThis.ResizeObserver;
  const prevIO = globalThis.IntersectionObserver;
  const prevMO = globalThis.MutationObserver;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCAF = globalThis.cancelAnimationFrame;

  const roCallbacks = [];
  const rafs = new Map();
  let nextRaf = 1;
  globalThis.ResizeObserver = class {
    constructor(cb) {
      roCallbacks.push(cb);
    }
    observe() {}
    disconnect() {}
  };
  globalThis.IntersectionObserver = class {
    observe() {}
    disconnect() {}
  };
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  };
  globalThis.requestAnimationFrame = (fn) => {
    const id = nextRaf++;
    rafs.set(id, fn);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    rafs.delete(id);
  };

  try {
    const map = new Map();
    const storage = {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
    };
    const store = createScrollStore({ storage, storageKey: "test.scroll.pending", debounceMs: 0 });
    store.set("diff:pr", { top: 960, left: 0, anchorPath: "fileB.js", anchorOffset: 40 }, { immediate: true });

    const docListeners = new Map();
    const ownerDocument = {
      addEventListener: (t, fn) => {
        if (!docListeners.has(t)) docListeners.set(t, new Set());
        docListeners.get(t).add(fn);
      },
      removeEventListener: (t, fn) => docListeners.get(t)?.delete(fn),
      dispatch: (t, event) => {
        for (const fn of docListeners.get(t) || []) fn(event);
      },
    };

    const listeners = new Map();
    const scroller = {
      isConnected: true,
      clientHeight: 400,
      scrollHeight: 560, // maxTop = 160 while fileB's patch is still loading
      _scrollTop: 0,
      get scrollTop() {
        return this._scrollTop;
      },
      set scrollTop(v) {
        const max = Math.max(0, this.scrollHeight - this.clientHeight);
        this._scrollTop = Math.max(0, Math.min(max, v));
      },
      scrollLeft: 0,
      dataset: {},
      ownerDocument,
      contains: (node) => node === scroller,
      closest: () => null,
      addEventListener: (t, fn) => {
        if (!listeners.has(t)) listeners.set(t, new Set());
        listeners.get(t).add(fn);
      },
      removeEventListener: (t, fn) => listeners.get(t)?.delete(fn),
      dispatch: (t, event = {}) => {
        for (const fn of listeners.get(t) || []) fn({ target: scroller, currentTarget: scroller, ...event });
      },
    };

    let patchBReady = false;
    const appliedAnchors = [];
    const detach = attachScrollPersistence(scroller, {
      scrollKey: "diff:pr",
      store,
      readAnchor: (el) => ({
        anchorPath: el.scrollTop < 500 ? "fileA.js" : "fileB.js",
        anchorOffset: el.scrollTop < 500 ? el.scrollTop : el.scrollTop - 920,
      }),
      applyAnchor: (el, entry) => {
        appliedAnchors.push(entry.anchorPath);
        el.scrollTop = entry.anchorPath === "fileB.js" ? 920 + (entry.anchorOffset || 0) : entry.anchorOffset || 0;
        return patchBReady ? true : "pending";
      },
    });

    // Initial mount attempt clamped 960 -> 160 while fileB is still pending.
    assert.equal(scroller.scrollTop, 160);
    // Browser delivers the async scroll event at 160px (where fileA is visible).
    scroller.dispatch("scroll");
    assert.equal(store.get("diff:pr")?.anchorPath, "fileB.js", "clamped async scroll must not overwrite saved anchor");
    assert.equal(store.get("diff:pr")?.top, 960, "clamped async scroll must not overwrite saved scrollTop");

    // Typing ArrowDown in an unrelated composer input must NOT cancel the pending restore.
    const composerInput = { tagName: "TEXTAREA", contains: () => false };
    ownerDocument.dispatch("keydown", { key: "ArrowDown", target: composerInput });

    // File B's patch arrives and content expands: ResizeObserver restores fileB at 960px.
    patchBReady = true;
    scroller.scrollHeight = 2000;
    for (const cb of roCallbacks) cb([]);
    assert.equal(scroller.scrollTop, 960);
    assert.deepEqual(appliedAnchors, ["fileB.js", "fileB.js"]);

    // Deliberate keyboard scroll cancels the pending restore and persists the user's new position.
    scroller.dispatch("keydown", { key: "PageDown" });
    scroller.scrollTop = 320;
    scroller.dispatch("scroll");
    assert.equal(store.get("diff:pr")?.top, 320);
    assert.equal(store.get("diff:pr")?.anchorPath, "fileA.js");
    // Further layout growth must not override the user's manual scroll.
    for (const cb of roCallbacks) cb([]);
    assert.equal(scroller.scrollTop, 320);

    detach();
  } finally {
    globalThis.ResizeObserver = prevRO;
    globalThis.IntersectionObserver = prevIO;
    globalThis.MutationObserver = prevMO;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCAF;
  }
});

test("DocumentView PDF scroll persistence binds to PdfViewer's .bwv-pdf-canvas-host container", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const srcDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");
  const docSrc = fs.readFileSync(path.join(srcDir, "ui/DocumentView.js"), "utf8");
  const pdfSrc = fs.readFileSync(path.join(srcDir, "pdf-viewer.js"), "utf8");

  assert.match(pdfSrc, /className:\s*"bwv-pdf-canvas-host"/);
  const selectorMatch = docSrc.match(/selector:\s*"([^"]+)"/);
  assert.ok(selectorMatch, "DocumentView must declare a scroll selector");
  const selectors = selectorMatch[1].split(",").map((s) => s.trim());
  assert.ok(
    selectors.includes(".bwv-pdf-canvas-host"),
    `DocumentView selector (${selectorMatch[1]}) must target .bwv-pdf-canvas-host`,
  );
  assert.ok(
    !selectors.includes(".bwv-pdf-canvas-wrap"),
    "obsolete .bwv-pdf-canvas-wrap selector must be removed",
  );
});
