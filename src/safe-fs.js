import { createHostLookupCache } from "./host-cache.js";
import {
  baseName,
  dirName,
  isAbsoluteLocalPath,
  isPathInsideRoot,
  normalizePosixPath,
  opaqueRepoId,
  resolveInsideRoot,
} from "./targets.js";

const directoryLookup = createHostLookupCache(10_000, 512);

function joinChild(parent, leaf) {
  return parent === "/" ? `/${leaf}` : `${parent}/${leaf}`;
}


async function resolveDirDirect(host, rawDir) {
  const key = String(rawDir || "").trim();
  if (!key) return "";
  if (!host?.resolveDirectory) return key;
  const resolved = await host.resolveDirectory(key, { create: false });
  return resolved || "";
}

/** Caches host.resolveDirectory lookups briefly per host instance for root/worktree discovery. */
export async function resolveDirCached(host, rawDir, { allowMissing = false } = {}) {
  const key = String(rawDir || "").trim();
  if (!key) return "";
  if (!host?.resolveDirectory) return key;

  try {
    return await directoryLookup(host, key, () => resolveDirDirect(host, key));
  } catch (err) {
    if (allowMissing) return "";
    throw err;
  }
}

/** Resolves a relative file path inside `rootDir` and rejects path-traversal and parent-symlink escapes. */
export async function resolveSafeFilePath(host, rootDir, relPath) {
  // If the freshly resolved parent equals the requested path byte for byte,
  // every directory in it, including the root, is already canonical.
  const root = String(rootDir || "").trim();
  const literalRoot = root.startsWith("/") && root === normalizePosixPath(root) && !isAbsoluteLocalPath(relPath);
  let canonicalRoot = literalRoot ? root : await resolveDirDirect(host, root);
  const safeJoined = resolveInsideRoot(canonicalRoot, relPath);
  if (!safeJoined) {
    throw new Error(`Blocked path outside workspace root: ${relPath}`);
  }
  const parent = dirName(safeJoined);
  const canonicalParent = !literalRoot && parent === canonicalRoot ? canonicalRoot : await resolveDirDirect(host, parent);
  if (!canonicalParent) {
    throw new Error(`File directory not found: ${relPath}`);
  }
  // A root configured through an alias can have a different physical path.
  if (literalRoot && canonicalParent !== parent) canonicalRoot = await resolveDirDirect(host, root);
  if (!isPathInsideRoot(canonicalParent, canonicalRoot)) {
    throw new Error(`Blocked symlink directory outside approved root: ${relPath}`);
  }
  return {
    canonicalRoot,
    canonicalParent,
    finalPath: joinChild(canonicalParent, baseName(safeJoined)),
  };
}

/** Canonicalizes a list of root paths in parallel while preserving deduplicated order. */
export async function canonicalizeRoots(host, roots) {
  const uniqueRaw = new Set((roots || []).map((raw) => String(raw || "").trim()).filter(Boolean));
  const resolvedList = await Promise.all(
    Array.from(uniqueRaw, (item) => resolveDirCached(host, item, { allowMissing: true })),
  );
  return [...new Set(resolvedList.filter(Boolean))];
}

/** Checks whether candidateDir sits inside any user-approved root. */
export async function checkRootApproval({ host, candidateDir, approvedRoots = [], extraRoots = [] }) {
  if (!candidateDir) return { approved: false, canonical: "" };
  const [canonical, approved] = await Promise.all([
    resolveDirCached(host, candidateDir),
    canonicalizeRoots(host, [...approvedRoots, ...extraRoots]),
  ]);
  const ok = approved.some((root) => isPathInsideRoot(canonical, root));
  return { approved: ok, canonical };
}

/**
 * Infers the shared repositories parent folder (e.g. `/Users/willem/Development`)
 * when all folders returned by `host.repositoryFolders` live directly inside one
 * dedicated subdirectory (at least 3 path segments deep, never `/` or `$HOME`).
 */
export function inferRepositoriesRoot(canonicalRepoFolders) {
  if (!Array.isArray(canonicalRepoFolders) || canonicalRepoFolders.length === 0) return "";
  const parent = dirName(canonicalRepoFolders[0]);
  if (!parent || parent === "/" || parent.split("/").filter(Boolean).length < 3) return "";
  for (let i = 1; i < canonicalRepoFolders.length; i++) {
    if (dirName(canonicalRepoFolders[i]) !== parent) return "";
  }
  return parent;
}

/**
 * Buzz lists real child directories of the canonical repositories folder. Use
 * those paths directly for discovery. Each candidate and file is still checked
 * when used. Re-resolving the full listing costs one native call per checkout.
 */
export function repositoryDiscoveryRoots(repoFolders) {
  const parent = inferRepositoriesRoot(repoFolders);
  return parent ? [parent] : repoFolders;
}

/**
 * Resolves absolute paths observed in a channel's messages into canonical local
 * directories, keeping only directories trusted via explicit selection, signed-in
 * owner authorship, approved/extra roots, or Buzz's configured repositories folder.
 */
export async function resolveTrustedChannelFolders({
  host,
  entries = [],
  approvedRoots = [],
  extraRoots = [],
  repoFolders = [],
  ownerPubkey = "",
}) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const canonicalApproved = await canonicalizeRoots(host, [...approvedRoots, ...extraRoots]);
  const trustedRoots = [...canonicalApproved, ...repositoryDiscoveryRoots(repoFolders)];

  const resolvedList = await Promise.all(
    entries.map(async (entry) => {
      const raw = typeof entry === "string" ? entry : entry?.path;
      if (!raw) return "";
      let dir = await resolveDirCached(host, raw, { allowMissing: true });
      if (!dir) {
        const parent = dirName(raw);
        if (parent && parent !== raw && parent !== "/") {
          dir = await resolveDirCached(host, parent, { allowMissing: true });
        }
      }
      if (!dir) return "";
      const isTrusted =
        Boolean(entry?.trusted) ||
        Boolean(ownerPubkey && entry?.pubkey && entry.pubkey === ownerPubkey) ||
        trustedRoots.some((root) => isPathInsideRoot(dir, root));
      return isTrusted ? dir : "";
    }),
  );

  return [...new Set(resolvedList.filter(Boolean))];
}

/**
 * Resolves candidate workspace folders once in parallel, discovers git worktrees inside
 * approved or trusted repository folders, upgrades candidate
 * labels, and optionally resolves an explicit opaque `wt_…` ref against them.
 */
export async function discoverWorkspaceRoots({
  host,
  git,
  folders = [],
  approvedRoots = [],
  extraRoots = [],
  trustedRoots = [],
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
  const discoveryAllowed = [...canonicalApproved, ...repositoryDiscoveryRoots(trustedRoots)];

  const byDir = new Map();
  const approvedFolders = [];

  for (const dir of canonicalFolders) {
    const name = baseName(dir);
    byDir.set(dir, { dir, name, branch: "", label: name, isMain: true });
    if (discoveryAllowed.some((root) => isPathInsideRoot(dir, root))) {
      approvedFolders.push(dir);
    }
  }

  // Git supplies absolute worktree paths and discoverWorktrees deduplicates them.
  // Selecting one still resolves it for approval before any file read or diff.
  let worktrees = git && discoverWorktrees && approvedFolders.length
    ? await discoverWorktrees(git, approvedFolders) : [];
  const matches = (dir) => opaqueRepoId(dir) === requestedRef;
  let matchedRefDir = requestedRef && (repoRegistry?.lookup(requestedRef) || canonicalFolders.find(matches) ||
    worktrees.find((wt) => matches(wt.dir))?.dir || "");
  if (requestedRef && !matchedRefDir) {
    // Older links can name the physical location of a checkout Git lists via an alias.
    worktrees = await Promise.all(worktrees.map(async (wt) => {
      const physical = await resolveDirCached(host, wt.dir, { allowMissing: true });
      return physical && physical !== wt.dir ? { ...wt, dir: physical } : wt;
    }));
    matchedRefDir = worktrees.find((wt) => matches(wt.dir))?.dir || "";
  }
  if (matchedRefDir) repoRegistry?.remember(requestedRef, matchedRefDir);
  for (const wt of worktrees) byDir.set(wt.dir, wt);

  return {
    roots: [...byDir.values()],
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
      `./${baseName(finalPath)}`,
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
 * Enforces: root containment -> folder approval -> non-symlink regular-file check -> host.readFile.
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
    const resolved = await resolveSafeFilePath(host, baseRoot, rawPath);
    canonicalParent = resolved.canonicalParent;
    finalPath = resolved.finalPath;
    approvalRoot = resolved.canonicalRoot;
  } else {
    canonicalParent = await resolveDirDirect(host, dirName(rawPath));
    if (!canonicalParent) throw new Error(`File directory not found: ${rawPath}`);
    finalPath = joinChild(canonicalParent, baseName(rawPath));
    const matchingRoot = roots.find((r) => isPathInsideRoot(canonicalParent, r.dir));
    approvalRoot = matchingRoot && matchingRoot.dir !== canonicalParent
      ? await resolveDirDirect(host, matchingRoot.dir) : canonicalParent;
  }

  if (!approvalRoot || !isPathInsideRoot(canonicalParent, approvalRoot)) {
    throw new Error(`Blocked file directory outside workspace root: ${rawPath}`);
  }
  const configured = [...approvedRoots, ...extraRoots];
  // Both paths above already resolved the approval root on disk for this read.
  const approved = configured.includes(approvalRoot) ||
    (await canonicalizeRoots(host, configured)).some((root) => isPathInsideRoot(approvalRoot, root));
  if (!approved) {
    return {
      status: "needs-approval",
      approvalRoot,
      path: finalPath,
    };
  }

  await assertRegularFile(git, finalPath);
  const bytes = await host.readFile(finalPath, { cwd: canonicalParent });
  return {
    status: "ok",
    path: finalPath,
    approvalRoot,
    bytes,
  };
}
