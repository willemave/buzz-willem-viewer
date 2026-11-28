import {
  baseName,
  dirName,
  isAbsoluteLocalPath,
  isPathInsideRoot,
  resolveInsideRoot,
} from "./targets.js";

/** Canonicalizes a list of root paths using host.resolveDirectory({ create: false }). */
export async function canonicalizeRoots(host, roots) {
  const out = [];
  const seen = new Set();
  for (const raw of roots || []) {
    const trimmed = String(raw || "").trim();
    if (!trimmed) continue;
    let resolved = trimmed;
    if (host?.resolveDirectory) {
      resolved = await host.resolveDirectory(trimmed, { create: false }).catch(() => "");
    }
    if (!resolved || seen.has(resolved)) continue;
    seen.add(resolved);
    out.push(resolved);
  }
  return out;
}

/** Checks whether candidateDir sits inside any user-approved root. */
export async function checkRootApproval({ host, candidateDir, approvedRoots = [], extraRoots = [] }) {
  if (!candidateDir) return { approved: false, canonical: "" };
  const canonical = host?.resolveDirectory
    ? await host.resolveDirectory(candidateDir, { create: false })
    : candidateDir;
  const approved = await canonicalizeRoots(host, [...approvedRoots, ...extraRoots]);
  const ok = approved.some((root) => isPathInsideRoot(canonical, root));
  return { approved: ok, canonical };
}

/**
 * Verifies that `finalPath` is a regular file (mode 100644 or 100755), never a symlink (120000),
 * using `git diff --no-index --raw` so tracked, untracked, absolute, and non-git leaf symlinks
 * are all rejected before `host.readFile` opens the file.
 */
export async function assertRegularFile(git, finalPath) {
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
