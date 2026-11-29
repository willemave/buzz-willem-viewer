import {
  baseName,
  dirName,
  isAbsoluteLocalPath,
  isPathInsideRoot,
  opaqueRepoId,
  resolveInsideRoot,
} from "./targets.js";

const MAX_DIR_CACHE_ENTRIES = 512;
const dirCacheByHost = new WeakMap();

function joinChild(parent, leaf) {
  return parent === "/" ? `/${leaf}` : `${parent}/${leaf}`;
}

const DIR_CACHE_TTL_MS = 10_000;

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

  let cache = dirCacheByHost.get(host);
  if (!cache) {
    cache = new Map();
    dirCacheByHost.set(host, cache);
  }
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < DIR_CACHE_TTL_MS) return hit.value;

  try {
    const resolved = await host.resolveDirectory(key, { create: false });
    if (resolved) {
      cache.set(key, { value: resolved, at: Date.now() });
      if (cache.size > MAX_DIR_CACHE_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      return resolved;
    }
    return "";
  } catch (err) {
    if (allowMissing) return "";
    throw err;
  }
}

/** Resolves a relative file path inside `rootDir` and rejects path-traversal and parent-symlink escapes. */
export async function resolveSafeFilePath(host, rootDir, relPath) {
  const canonicalRoot = await resolveDirDirect(host, rootDir);
  const safeJoined = resolveInsideRoot(canonicalRoot, relPath);
  if (!safeJoined) {
    throw new Error(`Blocked path outside workspace root: ${relPath}`);
  }
  const canonicalParent = await resolveDirDirect(host, dirName(safeJoined));
  if (!canonicalParent) {
    throw new Error(`File directory not found: ${relPath}`);
  }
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
  const uniqueRaw = [];
  const seenRaw = new Set();
  for (const raw of roots || []) {
    const trimmed = String(raw || "").trim();
    if (!trimmed || seenRaw.has(trimmed)) continue;
    seenRaw.add(trimmed);
    uniqueRaw.push(trimmed);
  }
  if (uniqueRaw.length === 0) return [];

  const resolvedList = await Promise.all(
    uniqueRaw.map((item) => resolveDirCached(host, item, { allowMissing: true })),
  );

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
  const [canonicalApproved, canonicalRepoFolders] = await Promise.all([
    canonicalizeRoots(host, [...approvedRoots, ...extraRoots]),
    canonicalizeRoots(host, repoFolders),
  ]);
  const repoParent = inferRepositoriesRoot(canonicalRepoFolders);
  const trustedRoots = repoParent
    ? [...canonicalApproved, ...canonicalRepoFolders, repoParent]
    : [...canonicalApproved, ...canonicalRepoFolders];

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

  const out = [];
  const seen = new Set();
  for (const dir of resolvedList) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    out.push(dir);
  }
  return out;
}

/**
 * Resolves candidate workspace folders once in parallel, discovers git worktrees inside
 * approved or trusted repository folders, canonicalizes worktree dirs + upgrades candidate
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
  const [canonicalFolders, canonicalApproved, canonicalTrusted] = await Promise.all([
    canonicalizeRoots(host, rawFolders),
    canonicalizeRoots(host, [...approvedRoots, ...extraRoots]),
    canonicalizeRoots(host, trustedRoots),
  ]);
  const trustedParent = inferRepositoriesRoot(canonicalTrusted);
  const discoveryAllowed = trustedParent
    ? [...canonicalApproved, ...canonicalTrusted, trustedParent]
    : [...canonicalApproved, ...canonicalTrusted];

  const byDir = new Map();
  const approvedFolders = [];

  for (const dir of canonicalFolders) {
    if (!byDir.has(dir)) {
      byDir.set(dir, { dir, name: baseName(dir), branch: "", label: baseName(dir), isMain: true });
    }
    if (discoveryAllowed.some((root) => isPathInsideRoot(dir, root))) {
      approvedFolders.push(dir);
    }
  }

  const worktrees = [];
  if (git && discoverWorktrees && approvedFolders.length > 0) {
    const rawWts = await discoverWorktrees(git, approvedFolders);
    const canonicalWtDirs = await Promise.all(
      rawWts.map((wt) => resolveDirCached(host, wt.dir, { allowMissing: true }).then((d) => d || wt.dir)),
    );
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
    finalPath = joinChild(canonicalParent, baseName(rawPath));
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
