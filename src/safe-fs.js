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

export async function existingDirectory(host, path) {
  if (!host?.resolveDirectory) return "";
  return host.resolveDirectory(path, { create: false }).catch(() => "");
}

export async function openFolderInFinder(host, directory) {
  const child = await host.spawn("open-local", { args: ["folder", directory], cwd: "~" });
  if (await child.exited !== 0) throw new Error("Finder could not open this folder.");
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
    throw new Error(`Blocked symlink directory outside workspace root: ${relPath}`);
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

/**
 * Infers the shared repositories parent folder (e.g. `/Users/example/Development`)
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
 * owner authorship, configured extra roots, or Buzz's configured repositories folder.
 */
export async function resolveTrustedChannelFolders({
  host,
  entries = [],
  extraRoots = [],
  repoFolders = [],
  ownerPubkey = "",
}) {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const canonicalExtra = await canonicalizeRoots(host, extraRoots);
  const trustedRoots = [...canonicalExtra, ...repositoryDiscoveryRoots(repoFolders)];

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
      const mentionedByOwner = Boolean(
        ownerPubkey &&
          (entry?.pubkey === ownerPubkey ||
            (Array.isArray(entry?.pubkeys) && entry.pubkeys.includes(ownerPubkey))),
      );
      const isTrusted =
        Boolean(entry?.trusted) ||
        mentionedByOwner ||
        trustedRoots.some((root) => isPathInsideRoot(dir, root));
      return isTrusted ? dir : "";
    }),
  );

  return [...new Set(resolvedList.filter(Boolean))];
}

/**
 * Resolves candidate workspace folders once in parallel, discovers git worktrees inside
 * configured or trusted repository folders, upgrades candidate labels, and optionally
 * resolves an explicit opaque `wt_…` ref against them.
 */
export async function discoverWorkspaceRoots({
  host,
  git,
  folders = [],
  extraRoots = [],
  trustedRoots = [],
  exactDiscoveryFolders = [],
  initialRoot = "",
  requestedRef = "",
  refOnly = false,
  discoverWorktrees,
  findWorktreeByRef,
  repoRegistry,
}) {
  const rawFolders = initialRoot ? [initialRoot, ...folders] : [...folders];
  const [canonicalFolders, canonicalExtra, canonicalExact] = await Promise.all([
    canonicalizeRoots(host, rawFolders),
    canonicalizeRoots(host, extraRoots),
    canonicalizeRoots(host, exactDiscoveryFolders),
  ]);
  const discoveryAllowed = [...canonicalExtra, ...repositoryDiscoveryRoots(trustedRoots)];
  const exactDiscovery = new Set(canonicalExact);

  const byDir = new Map();
  const discoveryFolders = [];

  for (const dir of canonicalFolders) {
    const name = baseName(dir);
    byDir.set(dir, { dir, name, branch: "", label: name, isMain: true });
    if (exactDiscovery.has(dir) || discoveryAllowed.some((root) => isPathInsideRoot(dir, root))) {
      discoveryFolders.push(dir);
    }
  }

  const matches = (dir) => opaqueRepoId(dir) === requestedRef;
  let matchedRefDir = requestedRef && (canonicalFolders.find(matches) || "");
  if (requestedRef && !matchedRefDir) {
    // A device-wide ref is only a locator. Check the physical path against this channel's roots.
    const cached = repoRegistry?.lookup(requestedRef);
    const dir = cached && await existingDirectory(host, cached);
    if (dir && discoveryAllowed.some((root) => isPathInsideRoot(dir, root))) matchedRefDir = dir;
  }
  let worktrees = [];
  if ((!refOnly || !matchedRefDir) && git && discoverWorktrees && discoveryFolders.length) {
    worktrees = await discoverWorktrees(git, discoveryFolders);
    if (requestedRef && !matchedRefDir) matchedRefDir = worktrees.find((wt) => matches(wt.dir))?.dir || "";
  }
  if (requestedRef && !matchedRefDir) {
    // Older links can name the physical location of a checkout Git lists via an alias.
    worktrees = await Promise.all(worktrees.map(async (wt) => {
      const physical = await resolveDirCached(host, wt.dir, { allowMissing: true });
      return physical && physical !== wt.dir ? { ...wt, dir: physical } : wt;
    }));
    matchedRefDir = worktrees.find((wt) => matches(wt.dir))?.dir || "";
  }
  // Linked worktrees can live outside the configured repository directories.
  if (requestedRef && !matchedRefDir && git && findWorktreeByRef && trustedRoots.length) {
    const hit = await findWorktreeByRef(git, host, trustedRoots, requestedRef);
    if (hit?.matchedRefDir) {
      matchedRefDir = hit.matchedRefDir;
      const seen = new Set(worktrees.map((wt) => wt.dir));
      for (const wt of hit.worktrees || []) {
        if (!seen.has(wt.dir)) {
          seen.add(wt.dir);
          worktrees.push(wt);
        }
      }
    }
  }
  if (requestedRef && !matchedRefDir) {
    const buzzDir = await resolveDirCached(host, "~/.buzz", { allowMissing: true });
    if (buzzDir && buzzDir.startsWith("/") && matches(buzzDir)) {
      matchedRefDir = buzzDir;
      if (!byDir.has(buzzDir)) {
        const name = baseName(buzzDir);
        byDir.set(buzzDir, { dir: buzzDir, name, branch: "", label: name, isMain: true });
      }
    }
  }
  if (matchedRefDir) repoRegistry?.remember(requestedRef, matchedRefDir);
  for (const wt of worktrees) byDir.set(wt.dir, wt);

  return {
    roots: [...byDir.values()],
    worktrees,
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
    ["-C", dirName(finalPath), "file-mode", baseName(finalPath)],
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
 * Single canonical local file reader shared by FilePanel and DiffPanel (.diff/.patch).
 * Enforces root containment (for relative paths) and non-symlink regular-file checks before host.readFile.
 */
export async function readLocalFile({
  host,
  git,
  rawPath,
  allowDirectory = false,
  activeRoot,
  roots = [],
}) {
  if (!host?.readFile) {
    throw new Error("Local file viewing requires Buzz desktop.");
  }

  let finalPath;
  let rootDir;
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
    rootDir = resolved.canonicalRoot;
  } else {
    canonicalParent = await resolveDirDirect(host, dirName(rawPath));
    if (!canonicalParent) throw new Error(`File directory not found: ${rawPath}`);
    finalPath = joinChild(canonicalParent, baseName(rawPath));
    const matchingRoot = roots.find((r) => isPathInsideRoot(canonicalParent, r.dir));
    const resolvedMatch = matchingRoot && matchingRoot.dir !== canonicalParent
      ? await resolveDirDirect(host, matchingRoot.dir).catch(() => "")
      : "";
    rootDir = resolvedMatch && isPathInsideRoot(canonicalParent, resolvedMatch)
      ? resolvedMatch
      : canonicalParent;
  }

  // A normal file read stays on the fast path; probe for a folder only when the regular-file check fails.
  const directoryResult = async () => {
    const path = allowDirectory && await existingDirectory(host, finalPath);
    if (!path) return null;
    if (!isAbsoluteLocalPath(rawPath) && !isPathInsideRoot(path, rootDir)) {
      throw new Error(`Blocked symlink directory outside workspace root: ${rawPath}`);
    }
    return { status: "folder", path, rootDir };
  };

  try {
    await assertRegularFile(git, finalPath);
  } catch (error) {
    const folder = await directoryResult();
    if (folder) return folder;
    throw error;
  }
  const bytes = await host.readFile(finalPath, { cwd: canonicalParent });
  return {
    status: "ok",
    path: finalPath,
    rootDir,
    bytes,
  };
}
