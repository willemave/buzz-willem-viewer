const CHAT_DIFF_FENCE_RE = /```(?:diff|patch)\r?\n([\s\S]*?)```/gi;

/** Extracts ```diff / ```patch fenced code blocks from a chat message body. */
export function extractChatDiffs(content) {
  if (!content || typeof content !== "string") return [];
  const lower = content.toLowerCase();
  if (!lower.includes("```diff") && !lower.includes("```patch")) return [];
  const blocks = [];
  CHAT_DIFF_FENCE_RE.lastIndex = 0;
  let match;
  while ((match = CHAT_DIFF_FENCE_RE.exec(content)) !== null) {
    const patch = (match[1] || "").trim();
    if (!patch) continue;
    if (!/^(?:diff --git |--- |\+\+\+ |@@ )/m.test(patch)) continue;
    blocks.push(patch);
  }
  return blocks;
}

/** Fast zero-allocation file count for chat patch accessories. */
export function countPatchFiles(patchText) {
  if (!patchText || typeof patchText !== "string") return 0;
  let gitHeaders = 0;
  let plusHeaders = 0;
  let idx = 0;
  const len = patchText.length;
  while (idx < len) {
    let end = patchText.indexOf("\n", idx);
    if (end === -1) end = len;
    if (patchText.startsWith("diff --git ", idx)) gitHeaders++;
    else if (patchText.startsWith("+++ ", idx)) plusHeaders++;
    idx = end + 1;
  }
  return gitHeaders > 0 ? gitHeaders : plusHeaders;
}

/** Extracts file summaries from a unified patch, merging duplicate-file blocks instead of dropping them. */
export function summarizePatchFiles(patchText) {
  const files = [];
  const byPath = new Map();
  const sections = splitPatchByFile(patchText);
  for (const section of sections) {
    if (!section.path) continue;
    const from = section.oldPath && section.oldPath !== section.path ? section.oldPath : undefined;
    const existing = byPath.get(section.path);
    if (existing) {
      existing.additions += section.additions;
      existing.deletions += section.deletions;
      existing.binary = existing.binary || section.binary;
      if (from && !existing.from) existing.from = from;
      if ((section.status === "renamed" || section.status === "copied") && existing.status === "modified") {
        existing.status = section.status;
      }
      existing.patch = `${existing.patch}\n${section.patch}`;
      continue;
    }
    const entry = {
      path: section.path,
      status: section.status,
      additions: section.additions,
      deletions: section.deletions,
      binary: section.binary,
      patch: section.patch,
    };
    if (from) entry.from = from;
    byPath.set(section.path, entry);
    files.push(entry);
  }
  return files;
}

/** Splits a multi-file unified diff string into per-file sections with counts. */
export function splitPatchByFile(patchText) {
  const text = String(patchText || "")
    .replace(/\r\n/g, "\n")
    .replace(/^\n+|\n+$/g, "");
  if (!text) return [];
  const lines = text.split("\n");
  const chunkLineLists = [];
  let current = [];
  let hasHunk = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("diff --git ") && current.length > 0) {
      chunkLineLists.push(current);
      current = [line];
      hasHunk = false;
    } else if (
      line.startsWith("--- ") &&
      lines[i + 1]?.startsWith("+++ ") &&
      current.length > 0 &&
      !current[0].startsWith("diff --git ") &&
      hasHunk
    ) {
      chunkLineLists.push(current);
      current = [line];
      hasHunk = false;
    } else {
      current.push(line);
      if (line.startsWith("@@ ")) hasHunk = true;
    }
  }
  if (current.length > 0) chunkLineLists.push(current);

  return chunkLineLists.map((chunkLines, idx) => {
    let oldPath = "";
    let newPath = "";
    let additions = 0;
    let deletions = 0;
    let binary = false;
    let status = "modified";
    let inHunk = false;

    for (const line of chunkLines) {
      if (line.startsWith("diff --git ")) {
        const m = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
        if (m) {
          oldPath = m[1];
          newPath = m[2];
        }
      } else if (line.startsWith("new file mode ")) {
        status = "added";
      } else if (line.startsWith("deleted file mode ")) {
        status = "deleted";
      } else if (line.startsWith("rename from ")) {
        status = "renamed";
        oldPath = line.slice("rename from ".length).trim();
      } else if (line.startsWith("rename to ")) {
        status = "renamed";
        newPath = line.slice("rename to ".length).trim();
      } else if (line.startsWith("copy from ")) {
        status = "copied";
        oldPath = line.slice("copy from ".length).trim();
      } else if (line.startsWith("copy to ")) {
        status = "copied";
        newPath = line.slice("copy to ".length).trim();
      } else if (line.startsWith("Binary files ")) {
        binary = true;
      } else if (!inHunk && line.startsWith("--- ")) {
        const p = line.slice(4).split("\t")[0].trim().replace(/^a\//, "");
        if (p === "/dev/null") status = "added";
        else if (!oldPath) oldPath = p;
      } else if (!inHunk && line.startsWith("+++ ")) {
        const p = line.slice(4).split("\t")[0].trim().replace(/^b\//, "");
        if (p === "/dev/null") status = "deleted";
        else newPath = p;
      } else if (line.startsWith("@@ ")) {
        inHunk = true;
      } else if (inHunk) {
        if (line.startsWith("+")) additions++;
        else if (line.startsWith("-")) deletions++;
      }
    }

    const chunk = chunkLines.join("\n");
    const path = newPath && newPath !== "/dev/null" ? newPath : oldPath || `patch-${idx + 1}.diff`;
    return { path, oldPath, status, additions, deletions, binary, patch: ensureGitHeader(chunk, path, status) };
  });
}

export function ensureGitHeader(patchChunk, fallbackPath = "file.txt", status = "modified") {
  const trimmed = String(patchChunk || "").trimStart();
  if (trimmed.startsWith("diff --git ")) return trimmed;
  const lines = trimmed.split("\n");
  if (lines[0]?.startsWith("--- ") && lines[1]?.startsWith("+++ ")) {
    const oldP = lines[0].slice(4).split("\t")[0].trim().replace(/^a\//, "");
    const newP = lines[1].slice(4).split("\t")[0].trim().replace(/^b\//, "");
    const p = newP && newP !== "/dev/null" ? newP : oldP || fallbackPath;
    return [
      `diff --git a/${p} b/${p}`,
      ...(oldP === "/dev/null" ? ["new file mode 100644"] : []),
      ...(newP === "/dev/null" ? ["deleted file mode 100644"] : []),
      oldP === "/dev/null" ? "--- /dev/null" : `--- a/${oldP || p}`,
      newP === "/dev/null" ? "+++ /dev/null" : `+++ b/${newP || p}`,
      ...lines.slice(2),
    ].join("\n");
  }
  return [
    `diff --git a/${fallbackPath} b/${fallbackPath}`,
    ...(status === "added"
      ? ["new file mode 100644", "--- /dev/null", `+++ b/${fallbackPath}`]
      : [`--- a/${fallbackPath}`, `+++ b/${fallbackPath}`]),
    trimmed,
  ].join("\n");
}
