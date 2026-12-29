import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import {
  browserDestination,
  buildCommitTarget,
  buildDiffTarget,
  classifyPath,
  clearLocalBranches,
  commitShaTarget,
  extractChatDiffs,
  findInlinePathRanges,
  githubCommitShorthandUrl,
  isBrowsableWebUrl,
  isCommitShaCandidate,
  isPathInsideRoot,
  parseGitHubCommitUrl,
  parseViewerTarget,
  rememberLocalBranch,
  resolveBacktickTarget,
  resolveInsideRoot,
  stripLineAnchor,
  summarizePatchFiles,
} from "../src/targets.js";
import { parseGitHubRemote } from "../src/repo-index.js";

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
  const literal = "https://reports.example.org/sites/report/?v=2#results!";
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

  assert.equal(resolveBacktickTarget("go/main.go")?.kind, "file");
  assert.equal(resolveBacktickTarget("go/README.md")?.kind, "file");
  assert.equal(resolveBacktickTarget("go/Makefile")?.kind, "file");
  assert.equal(resolveBacktickTarget("Go/Rust"), null);
  assert.equal(resolveBacktickTarget("go/no-go"), null);
  assert.equal(resolveBacktickTarget("go/fix-lint", { beforeText: "on branch " }), null);
  assert.equal(
    resolveBacktickTarget("go/script", { repoIndex: { hasFile: (p) => p === "go/script" } })?.kind,
    "file",
  );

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

test("commit targets, GitHub enterprise SSH remotes, and commit SHA matching", () => {
  // Enterprise SSH remotes (org-*@github.com:owner/repo.git) parse cleanly.
  assert.equal(parseGitHubRemote("org-12345678@github.com:acme/tools.git"), "acme/tools");
  assert.equal(parseGitHubRemote("ssh://org-12345678@github.com/acme/tools.git"), "acme/tools");
  assert.equal(parseGitHubRemote("git@github.com:acme/app.git"), "acme/app");
  assert.equal(parseGitHubRemote("https://evil.example/acme/tools.git"), "");

  // GitHub commit URLs (standalone and PR commits) parse cleanly.
  const ghCommit = parseGitHubCommitUrl("https://github.com/acme/tools/commit/50005DE88");
  assert.deepEqual(ghCommit, {
    kind: "commit",
    owner: "acme",
    repoName: "tools",
    repo: "acme/tools",
    sha: "50005de88",
    url: "https://github.com/acme/tools/commit/50005de88",
    raw: "https://github.com/acme/tools/commit/50005DE88",
  });
  const prCommit = parseGitHubCommitUrl("https://github.com/acme/tools/pull/11642/commits/845315081");
  assert.equal(prCommit?.kind, "commit");
  assert.equal(prCommit?.prNumber, 11642);
  assert.equal(prCommit?.sha, "845315081");
  assert.equal(parseGitHubCommitUrl("http://github.com/acme/tools/commit/50005de88"), null);
  assert.equal(parseGitHubCommitUrl("https://github.com/acme/tools/commit/short"), null);
  assert.equal(parseGitHubCommitUrl("https://github.com/acme/tools/pull/11642"), null);

  // parseViewerTarget keeps GitHub commit URLs out of allowWeb:false (preserving buzz.github's link chip).
  assert.equal(parseViewerTarget("https://github.com/acme/tools/commit/50005de88", { allowWeb: false }), null);
  assert.equal(parseViewerTarget("https://github.com/acme/tools/commit/50005de88")?.kind, "commit");
  const localCommitUrl = buildCommitTarget({ sha: "50005de88", repo: "acme/tools", ref: "wt_abc" });
  const parsedLocal = parseViewerTarget(localCommitUrl, { allowWeb: false });
  assert.equal(parsedLocal?.kind, "commit");
  assert.equal(parsedLocal?.sha, "50005de88");
  assert.equal(parsedLocal?.repo, "acme/tools");
  assert.equal(parsedLocal?.ref, "wt_abc");
  assert.equal(parsedLocal?.url, "https://github.com/acme/tools/commit/50005de88");

  // Explicit owner/repo@sha shorthand works everywhere (backticks + prose, mixed hex + all-digit).
  assert.equal(
    githubCommitShorthandUrl("acme/tools@50005de88"),
    "https://github.com/acme/tools/commit/50005de88",
  );
  assert.equal(
    githubCommitShorthandUrl("acme/tools@845315081"),
    "https://github.com/acme/tools/commit/845315081",
  );
  assert.equal(githubCommitShorthandUrl("src/index.js@50005de88"), null);

  const remoteRepoIndex = { primaryGitHubRepo: "acme/tools", dirs: ["/repo"], hasFile: () => false };
  const localOnlyIndex = { primaryGitHubRepo: "", dirs: ["/repo"], hasFile: () => false };
  const emptyRepoIndex = { primaryGitHubRepo: "", dirs: [], hasFile: () => false };

  // Backtick targets: commit URLs, owner/repo@sha, bare SHAs, and commit-context all-digit SHAs.
  assert.equal(
    resolveBacktickTarget("acme/tools@50005de88")?.target,
    "https://github.com/acme/tools/commit/50005de88",
  );
  assert.equal(
    resolveBacktickTarget("https://github.com/acme/tools/commit/50005de88")?.kind,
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
    extract("Pushed 50005de88 (parent commit 845315081) and acme/tools@380120f."),
    ["50005de88", "845315081", "acme/tools@380120f"],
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

test("external HTTP uses the system browser and local development links can open beside chat", () => {
  for (const host of ["example.com", "127.example.com", "go"]) {
    assert.equal(browserDestination(`http://${host}/page`), "system");
  }
  for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
    assert.equal(browserDestination(`http://${host}:3000/page`), "viewer");
  }
  assert.equal(browserDestination("http://localhost:3000/", ["localhost"]), "system");
  assert.equal(browserDestination("https://example.com/"), "viewer");
});

test("diff target URLs preserve both active files subset and deletion side", () => {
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
});
