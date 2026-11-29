import {
  baseName,
  dirName,
  isAbsoluteLocalPath,
  isPathInsideRoot,
  opaqueRepoId,
  resolveInsideRoot,
} from "./targets.js";

/** Canonicalizes a list of root paths in parallel while preserving deduplicated order. */
export async function canonicalizeRoots(host, roots) {
  const uniqueRaw = [];
  const seenRaw = new Set();
  for (const raw of roots || []) {
    const trimmed = String(raw || "").trim();
    if (!trimmed || seenRaw.has(trimmed)) continue;
    seenRaw.add(trimmed);
    uniqueRaw.push(trimmed);
  }
  if (uniqueRaw.length === 0) return [];

  const resolvedList = host?.resolveDirectory
    ? await Promise.all(
        uniqueRaw.map((item) => host.resolveDirectory(item, { create: false }).catch(() => "")),
      )
    : uniqueRaw;

  const out = [];
  const seen = new Set();
  for (const resolved of resolvedList) {
    if (!resolved || seen.has(resolved)) continue;
    seen.add(resolved);
    out.push(resolved);
  }
  return out;
}

/** Checks whether candidateDir sits inside any user-approved root. */
export async function checkRootApproval({ host, candidateDir, approvedRoots = [], extraRoots = [] }) {
  if (!candidateDir) return { approved: false, canonical: "" };
  const [canonical, approved] = await Promise.all([
    host?.resolveDirectory ? host.resolveDirectory(candidateDir, { create: false }) : candidateDir,
    canonicalizeRoots(host, [...approvedRoots, ...extraRoots]),
  ]);
  const ok = approved.some((root) => isPathInsideRoot(canonical, root));
  return { approved: ok, canonical };
}

/**
 * Resolves candidate workspace folders once in parallel, discovers git worktrees only inside
 * already-approved folders, canonicalizes worktree dirs + upgrades candidate labels, and
 * optionally resolves an explicit opaque `wt_…` ref against them.
 */
export async function discoverWorkspaceRoots({
  host,
  git,
  folders = [],
  approvedRoots = [],
  extraRoots = [],
  initialRoot = "",
  requestedRef = "",
  discoverWorktrees,
  repoRegistry,
}) {
  const rawFolders = initialRoot ? [initialRoot, ...folders] : [...folders];
  const [canonicalFolders, canonicalApproved] = await Promise.all([
    canonicalizeRoots(host, rawFolders),
    canonicalizeRoots(host, [...approvedRoots, ...extraRoots]),
  ]);

  const byDir = new Map();
  const approvedFolders = [];

  for (const dir of canonicalFolders) {
    if (!byDir.has(dir)) {
      byDir.set(dir, { dir, name: baseName(dir), branch: "", label: baseName(dir), isMain: true });
    }
    if (canonicalApproved.some((root) => isPathInsideRoot(dir, root))) {
      approvedFolders.push(dir);
    }
  }

  const worktrees = [];
  if (git && discoverWorktrees && approvedFolders.length > 0) {
    const rawWts = await discoverWorktrees(git, approvedFolders);
    const canonicalWtDirs = host?.resolveDirectory
      ? await Promise.all(
          rawWts.map((wt) => host.resolveDirectory(wt.dir, { create: false }).catch(() => wt.dir)),
        )
      : rawWts.map((wt) => wt.dir);
    const seenWt = new Set();
    for (let i = 0; i < rawWts.length; i++) {
      const dir = canonicalWtDirs[i] || rawWts[i].dir;
      if (!dir || seenWt.has(dir)) continue;
      seenWt.add(dir);
      const entry = {
        ...rawWts[i],
        dir,
        name: rawWts[i].name || baseName(dir),
        label: rawWts[i].label || baseName(dir),
      };
      worktrees.push(entry);
      // Upgrade existing folder entry with worktree branch label & metadata, or append if new.
      byDir.set(dir, entry);
    }
  }

  const candidates = [...byDir.values()];

  let matchedRefDir = "";
  if (requestedRef) {
    const fromRegistry = repoRegistry?.lookup(requestedRef);
    if (fromRegistry) {
      matchedRefDir = fromRegistry;
    } else {
      const matched = candidates.find((c) => opaqueRepoId(c.dir) === requestedRef);
      if (matched) {
        matchedRefDir = matched.dir;
        repoRegistry?.remember(requestedRef, matched.dir);
      }
    }
  }

  return {
    roots: candidates,
    worktrees,
    approvedRoots: canonicalApproved,
    matchedRefDir,
  };
}

/**
 * Verifies that `finalPath` is a regular file (mode 100644 or 100755), never a symlink (120000),
 * using `git diff --no-index --raw` so tracked, untracked, absolute, and non-git leaf symlinks
 * are all rejected before `host.readFile` opens the file.
 */
export async function assertRegularFile(git, finalPath, { rejectExecutable = false } = {}) {
  if (!git) {
    throw new Error("Git process access is required to verify file safety before reading.");
  }
  const raw = await git(
    [
      "-C",
      dirName(finalPath),
      "diff",
      "--no-index",
      "--raw",
      "--no-ext-diff",
      "--no-textconv",
      "--",
      "/dev/null",
      baseName(finalPath),
    ],
    { acceptExitCodes: [0, 1], limit: 4096 },
  );
  const firstLine = raw.trim().split("\n")[0] || "";
  if (/^:000000 120000\s/.test(firstLine)) {
    throw new Error(`Blocked symbolic link: ${baseName(finalPath)}`);
  }
  if (rejectExecutable && /^:000000 100755\s/.test(firstLine)) {
    throw new Error(`Blocked executable file (${baseName(finalPath)}): open it in an editor instead.`);
  }
  if (!/^:000000 100(?:644|755)\s/.test(firstLine)) {
    throw new Error(`File is missing or not a regular file: ${baseName(finalPath)}`);
  }
}

/**
 * Single canonical local file reader shared by FilePanel, DiffPanel (.diff/.patch), and untracked diffs.
 * Enforces: root containment -> explicit folder approval -> non-symlink regular-file check -> host.readFile.
 */
export async function readApprovedLocalFile({
  host,
  git,
  rawPath,
  activeRoot,
  roots = [],
  approvedRoots = [],
  extraRoots = [],
}) {
  if (!host?.readFile) {
    throw new Error("Local file viewing requires Buzz desktop.");
  }

  let finalPath;
  let approvalRoot;
  let canonicalParent;

  if (!isAbsoluteLocalPath(rawPath)) {
    const baseRoot = activeRoot || roots[0]?.dir;
    if (!baseRoot) {
      throw new Error(
        "No workspace folder configured for this chat. Add a repository folder to the channel Canvas or under Settings → Plugins → Willem Viewer.",
      );
    }
    const canonicalRoot = host.resolveDirectory
      ? await host.resolveDirectory(baseRoot, { create: false })
      : baseRoot;
    const safeJoined = resolveInsideRoot(canonicalRoot, rawPath);
    if (!safeJoined) {
      throw new Error(`Blocked path outside workspace root: ${rawPath}`);
    }
    canonicalParent = host.resolveDirectory
      ? await host.resolveDirectory(dirName(safeJoined), { create: false })
      : dirName(safeJoined);
    if (!isPathInsideRoot(canonicalParent, canonicalRoot)) {
      throw new Error(`Blocked symlink directory outside approved root: ${rawPath}`);
    }
    finalPath = `${canonicalParent}/${baseName(safeJoined)}`;
    approvalRoot = canonicalRoot;
  } else {
    canonicalParent = host.resolveDirectory
      ? await host.resolveDirectory(dirName(rawPath), { create: false })
      : dirName(rawPath);
    finalPath = `${canonicalParent}/${baseName(rawPath)}`;
    const matchingRoot = roots.find((r) => isPathInsideRoot(canonicalParent, r.dir));
    approvalRoot = matchingRoot ? matchingRoot.dir : canonicalParent;
  }

  const approval = await checkRootApproval({
    host,
    candidateDir: approvalRoot,
    approvedRoots,
    extraRoots,
  });
  if (!approval.approved) {
    return {
      status: "needs-approval",
      approvalRoot: approval.canonical,
      path: finalPath,
    };
  }

  await assertRegularFile(git, finalPath);
  const bytes = await host.readFile(finalPath, { cwd: canonicalParent });
  return {
    status: "ok",
    path: finalPath,
    approvalRoot: approval.canonical,
    bytes,
  };
}
