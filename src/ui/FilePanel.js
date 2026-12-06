import { openInSystemApp } from "../composer-bridge.js";
import {
  collectChannelFolders,
  discoverChannelRoots,
  findFileBySuffix,
  findFileInRepos,
  findFileInRepositoryWorktrees,
  getRepositoryFolders,
  getWorkspaceFolders,
  MAX_REPOSITORY_FOLDERS,
  probeRegularFiles,
} from "../git.js";
import {
  canonicalizeRoots,
  openFolderInFinder,
  readLocalFile,
  resolveDirCached,
  resolveTrustedChannelFolders,
} from "../safe-fs.js";
import {
  baseName,
  buildFileTarget,
  classifyPath,
  dirName,
  isAbsoluteLocalPath,
  mimeForPath,
  normalizePosixPath,
  opaqueRepoId,
  stripLineAnchor,
} from "../targets.js";
import { createUnresolvedRefCard } from "./UnresolvedRefCard.js";
import { createDocumentStage, formatBytes } from "./DocumentView.js";
import { useChannelFoldersVersion, useCopyFeedback, useViewerSettings } from "./hooks.js";
import { createIcons } from "./icons.js";

const LOAD_WORKTREES_OPTION = "__bwv_load_worktrees__";
const RESOLUTION_CACHE_TTL_MS = 30_000;
const RESOLUTION_CACHE_MAX = 256;
const COLD_SCAN_MISS_TTL_MS = 60_000;
const COLD_SCAN_MISS_MAX = 128;

const hostResolutionCaches = new WeakMap();
const hostColdScanMissCaches = new WeakMap();

function getHostMap(store, host) {
  if (!host || (typeof host !== "object" && typeof host !== "function")) return null;
  let map = store.get(host);
  if (!map) {
    map = new Map();
    store.set(host, map);
  }
  return map;
}

function readBoundedTtl(store, host, key, ttlMs) {
  const map = getHostMap(store, host);
  if (!map) return undefined;
  const entry = map.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.at >= ttlMs) {
    map.delete(key);
    return undefined;
  }
  return entry.value;
}

function writeBoundedTtl(store, host, key, value, maxEntries) {
  const map = getHostMap(store, host);
  if (!map) return;
  map.delete(key);
  map.set(key, { value, at: Date.now() });
  if (map.size > maxEntries) map.delete(map.keys().next().value);
}

function deleteBoundedTtl(store, host, key) {
  getHostMap(store, host)?.delete(key);
}

/** Matches `<repo-dir-name>/rest/of/path` against candidate checkout directories. */
export function repoPrefixMatches(rawPath, dirs) {
  const clean = normalizePosixPath(rawPath).replace(/^\.\//, "");
  const slash = clean.indexOf("/");
  if (slash <= 0 || slash >= clean.length - 1) return [];
  const firstSeg = clean.slice(0, slash);
  const rest = clean.slice(slash + 1);
  if (!rest) return [];
  const out = [];
  const seen = new Set();
  for (const dir of dirs || []) {
    if (!dir || seen.has(dir)) continue;
    if (baseName(dir) === firstSeg) {
      seen.add(dir);
      out.push({ dir, path: rest });
    }
  }
  return out;
}

function targetKey(root, relPath) {
  return `${root}\0${relPath}`;
}

const LINK_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

/**
 * Resolves a relative link clicked inside a displayed document against that document's
 * directory and active checkout ref so navigation stays in the displayed checkout
 * instead of re-entering Canvas-first lookup.
 */
export function resolveDocumentLink(
  rawHref,
  { activeRepoRoot = "", activeRelPath = "", isAbs = false, resolvedPath = "", repoRegistry } = {},
) {
  if (typeof rawHref !== "string") return rawHref;
  const trimmed = rawHref.trim();
  if (
    !trimmed ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("~/") ||
    LINK_SCHEME_RE.test(trimmed)
  ) {
    return rawHref;
  }

  const lineParsed = stripLineAnchor(trimmed);
  let targetPath = lineParsed.path;
  // Drop non-line fragment/query suffixes (e.g. `GUIDE.md#install`) so file lookup resolves the target file.
  const hashIdx = targetPath.indexOf("#");
  if (hashIdx >= 0) targetPath = targetPath.slice(0, hashIdx);
  const queryIdx = targetPath.indexOf("?");
  if (queryIdx >= 0) targetPath = targetPath.slice(0, queryIdx);
  try {
    targetPath = decodeURIComponent(targetPath);
  } catch {
    // Keep raw target if percent-encoding is malformed.
  }
  if (!targetPath) return rawHref;

  if (!isAbs && activeRepoRoot) {
    const rawBase = dirName(activeRelPath || "");
    const baseDir = rawBase && rawBase !== "." && rawBase !== "/" ? rawBase : "";
    const joined = normalizePosixPath(baseDir ? `${baseDir}/${targetPath}` : targetPath);
    if (!joined || joined === "." || joined === ".." || joined.startsWith("../") || joined.startsWith("/")) {
      return rawHref;
    }
    const ref = repoRegistry?.refFor ? repoRegistry.refFor(activeRepoRoot) : opaqueRepoId(activeRepoRoot);
    return buildFileTarget({ path: joined, ref, line: lineParsed.line, endLine: lineParsed.endLine });
  }

  if (isAbs && resolvedPath) {
    const baseDir = dirName(resolvedPath);
    if (!baseDir) return rawHref;
    const joined = normalizePosixPath(`${baseDir}/${targetPath}`);
    if (!joined || !joined.startsWith("/")) return rawHref;
    return buildFileTarget({ path: joined, line: lineParsed.line, endLine: lineParsed.endLine });
  }

  return rawHref;
}

export function createFilePanel(React, deps) {
  const h = React.createElement;
  const icons = deps.icons || createIcons(React);
  const DocumentStage = deps.DocumentStage || createDocumentStage(React, deps);
  const UnresolvedRefCard = createUnresolvedRefCard(React);

  return function FilePanel({ parsed, conversation, host, git, open }) {
    const { ctx, settingsStore, repoRegistry, repoIndex, channelFolders } = deps;
    const { extraRoots } = useViewerSettings(React, settingsStore);
    const channelFoldersVersion = useChannelFoldersVersion(React, channelFolders, conversation.channelId);
    const channelFoldersVersionRef = React.useRef(channelFoldersVersion);
    channelFoldersVersionRef.current = channelFoldersVersion;

    const fileKind = parsed.fileKind || classifyPath(parsed.path);
    const isAbs = isAbsoluteLocalPath(parsed.path);
    const explicitRef = parsed.ref || "";
    const hintRef = !explicitRef ? parsed.hintRef || "" : "";

    const initialRootRef = React.useRef(null);
    if (initialRootRef.current === null) {
      initialRootRef.current = (explicitRef && repoRegistry.lookup(explicitRef)) || parsed.root || "";
    }
    const initialRoot = initialRootRef.current;

    const [roots, setRoots] = React.useState([]);
    const [quickRoots, setQuickRoots] = React.useState([]);
    const [rootsLoading, setRootsLoading] = React.useState(false);
    const [rootsLoaded, setRootsLoaded] = React.useState(false);
    const rootsRef = React.useRef([]);
    rootsRef.current = roots;
    const [userSelectedRoot, setUserSelectedRoot] = React.useState(initialRoot);
    const userPickedRootRef = React.useRef(false);
    const [unresolvedRef, setUnresolvedRef] = React.useState(false);
    const [resolvedPath, setResolvedPath] = React.useState("");
    const [matchedFile, setMatchedFile] = React.useState(null);
    const [bytes, setBytes] = React.useState(null);
    const [folder, setFolder] = React.useState(false);
    const [loading, setLoading] = React.useState(true);
    const [error, setError] = React.useState("");
    const [systemOpenError, setSystemOpenError] = React.useState("");
    const [copiedPath, copyPath] = useCopyFeedback(React, 1500);
    const mountedRef = React.useRef(true);

    const activeRepoRoot = matchedFile?.dir || userSelectedRoot;
    const activeRelPath = matchedFile?.path || parsed.path;
    const activeRepoRootRef = React.useRef(activeRepoRoot);
    activeRepoRootRef.current = activeRepoRoot;

    // Retry failed lookups only when channelFoldersVersion advances after a failed attempt.
    const failedAtChannelVersionRef = React.useRef(null);
    const [channelRetryTick, setChannelRetryTick] = React.useState(0);
    const unresolvedAtChannelVersionRef = React.useRef(null);
    const [refRetryTick, setRefRetryTick] = React.useState(0);
    const discoveryRef = React.useRef({ key: "", host: null, git: null, promise: null });

    React.useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
      };
    }, []);

    React.useEffect(() => {
      discoveryRef.current = { key: "", host: null, git: null, promise: null };
      setRootsLoaded(false);
      setRootsLoading(false);
    }, [conversation.channelId, conversation.scope, extraRoots, host, git]);

    React.useEffect(() => {
      const failedAt = failedAtChannelVersionRef.current;
      if (failedAt !== null && error && channelFoldersVersion > failedAt) {
        failedAtChannelVersionRef.current = null;
        setChannelRetryTick((n) => n + 1);
      }
    }, [channelFoldersVersion, error]);

    React.useEffect(() => {
      const failedAt = unresolvedAtChannelVersionRef.current;
      if (failedAt !== null && unresolvedRef && channelFoldersVersion > failedAt) {
        unresolvedAtChannelVersionRef.current = null;
        setRefRetryTick((n) => n + 1);
      }
    }, [channelFoldersVersion, unresolvedRef]);

    // Shared on-demand worktree discovery used by unresolved refs, cold misses, and the picker.
    const ensureWorkspaceRoots = React.useCallback(
      (seedRootOverride) => {
        if (isAbs) return Promise.resolve({ roots: [], matchedRefDir: "" });
        const seedRoot = seedRootOverride ?? (initialRoot || activeRepoRootRef.current);
        const key = JSON.stringify([
          conversation.channelId,
          conversation.scope,
          explicitRef,
          seedRoot,
          extraRoots,
          channelFoldersVersionRef.current,
        ]);
        const cur = discoveryRef.current;
        if (cur.promise && cur.key === key && cur.host === host && cur.git === git) {
          return cur.promise;
        }
        setRootsLoading(true);
        const promise = discoverChannelRoots({
          ctx, host, git, channelId: conversation.channelId, scope: conversation.scope,
          extraRoots, channelFolders, initialRoot: seedRoot, requestedRef: explicitRef, repoRegistry,
        })
          .then((result) => {
            if (mountedRef.current && discoveryRef.current.promise === promise) {
              setRoots(result.roots);
              setRootsLoaded(true);
              setRootsLoading(false);
            }
            return result;
          })
          .catch((err) => {
            if (mountedRef.current && discoveryRef.current.promise === promise) {
              discoveryRef.current = { key: "", host: null, git: null, promise: null };
              setRootsLoading(false);
            }
            throw err;
          });
        discoveryRef.current = { key, host, git, promise };
        return promise;
      },
      [
        isAbs,
        conversation.channelId,
        conversation.scope,
        explicitRef,
        initialRoot,
        extraRoots,
        host,
        git,
        ctx,
        channelFolders,
        repoRegistry,
      ],
    );

    // 1. Resolve unresolved explicit wt_ refs immediately; never auto-enumerate worktrees after a normal open.
    React.useEffect(() => {
      if (isAbs || !explicitRef || initialRoot || userPickedRootRef.current) return undefined;
      let cancelled = false;
      const startChannelVersion = channelFoldersVersionRef.current;
      unresolvedAtChannelVersionRef.current = null;
      ensureWorkspaceRoots("")
        .then((result) => {
          if (cancelled) return;
          if (result.matchedRefDir) {
            if (!userPickedRootRef.current) {
              setUserSelectedRoot(result.matchedRefDir);
            }
            setUnresolvedRef(false);
          } else if (!userPickedRootRef.current) {
            setUserSelectedRoot("");
            unresolvedAtChannelVersionRef.current = startChannelVersion;
            setUnresolvedRef(true);
          }
        })
        .catch(() => {
          if (!cancelled && !userPickedRootRef.current) {
            unresolvedAtChannelVersionRef.current = startChannelVersion;
            setUnresolvedRef(true);
          }
        });
      return () => {
        cancelled = true;
      };
    }, [isAbs, explicitRef, initialRoot, refRetryTick, ensureWorkspaceRoots]);

    // 2. Read file directly without waiting on bulk worktree enumeration, preserving explicit ref, picker, and Canvas precedence.
    React.useEffect(() => {
      if (!isAbs && explicitRef && !userSelectedRoot) {
        if (unresolvedRef) {
          setResolvedPath("");
          setBytes(null);
          setLoading(false);
        }
        return undefined;
      }

      let cancelled = false;
      const startChannelVersion = channelFoldersVersionRef.current;
      const isStrictTarget = !isAbs && Boolean(explicitRef || userPickedRootRef.current || (parsed.root && userSelectedRoot));
      failedAtChannelVersionRef.current = null;
      setLoading(true);
      setError("");
      setSystemOpenError("");
      setMatchedFile(null);
      setFolder(false);
      setResolvedPath("");
      setBytes(null);

      const tryReadPath = async (rawPath, activeRoot, customRoots) =>
        readLocalFile({
          host,
          git,
          roots: customRoots || rootsRef.current,
          rawPath,
          activeRoot,
          allowDirectory: !parsed.line,
        });

      const applyReadResult = (res, matched) => {
        if (cancelled) return;
        if (matched) {
          const canonicalDir = res.rootDir || matched.dir;
          if (canonicalDir) repoRegistry.refFor(canonicalDir);
          setMatchedFile({ dir: canonicalDir, path: matched.path });
        }
        setResolvedPath(res.path);
        setBytes(res.bytes || null);
        setFolder(res.status === "folder");
        setLoading(false);
      };

      const rememberCheckout = (dir) => {
        if (!dir) return;
        repoRegistry.refFor(dir);
        channelFolders?.remember(conversation.channelId, dir, { trusted: true });
      };

      const syncQuickRoots = (dirs) => {
        if (cancelled) return;
        const unique = [...new Set(dirs.filter(Boolean))];
        if (unique.length <= 1) return;
        setQuickRoots((prev) => {
          if (prev.length === unique.length && prev.every((item, i) => item.dir === unique[i])) {
            return prev;
          }
          return unique.map((dir) => ({ dir, label: baseName(dir) }));
        });
      };

      (async () => {
        if (isAbs) {
          const { folders } = await collectChannelFolders({
            ctx,
            host,
            channelId: conversation.channelId,
            scope: conversation.scope,
            extraRoots,
            channelFolders,
          });
          const rawAbsRoots = [...new Set([...rootsRef.current.map((r) => r.dir), ...folders].filter(Boolean))];
          const canonical = rawAbsRoots.length > 0 ? await canonicalizeRoots(host, rawAbsRoots) : [];
          const absRoots = canonical.map((dir) => ({ dir, label: baseName(dir) }));
          const res = await tryReadPath(parsed.path, undefined, absRoots);
          applyReadResult(res, null);
          return;
        }

        const strippedDiffPath = /^[ab]\//.test(parsed.path) ? parsed.path.slice(2) : "";

        // Strict target: explicit wt_ ref, parsed.root, or user's dropdown selection.
        if (isStrictTarget) {
          let path = parsed.path;
          let result;
          try {
            result = await tryReadPath(path, userSelectedRoot);
          } catch (err) {
            if (explicitRef || !userSelectedRoot || !strippedDiffPath || /^Blocked\b/i.test(err?.message || String(err))) {
              throw err;
            }
            path = strippedDiffPath;
            result = await tryReadPath(path, userSelectedRoot);
          }
          if (!cancelled && result.status === "ok" && userPickedRootRef.current) {
            rememberCheckout(result.rootDir || userSelectedRoot);
          }
          applyReadResult(result, { dir: userSelectedRoot, path });
          return;
        }

        // Relative path precedence: message-local hintRef, Canvas/extraRoots, then trusted remembered checkouts.
        const hintDir = hintRef ? repoRegistry.lookup(hintRef) || "" : "";
        const canvasFolders = await getWorkspaceFolders(ctx, conversation.channelId, extraRoots);
        const channelEntries = channelFolders ? channelFolders.entries(conversation.channelId) : [];
        const observedEntries = channelEntries.filter((entry) => !entry?.trusted && entry?.path);
        const buildFastRoots = (entries = channelFolders ? channelFolders.entries(conversation.channelId) : []) => {
          const trusted = entries.filter((entry) => entry?.trusted && entry.path).map((entry) => entry.path);
          return [...new Set([hintDir, userSelectedRoot, ...canvasFolders, ...trusted].filter(Boolean))];
        };
        const resolutionKeyFor = (roots) =>
          [conversation.channelId || "", conversation.scope || "", hintRef, parsed.path, ...roots].join("\0");

        const fastRoots = buildFastRoots(channelEntries);
        const resCacheKey = resolutionKeyFor(fastRoots);
        syncQuickRoots(fastRoots);
        const triedTargets = new Set();
        let firstError = null;

        const cacheSuccess = (dir, path) => {
          if (dir && path) {
            writeBoundedTtl(hostResolutionCaches, host, resolutionKeyFor(buildFastRoots()), { dir, path }, RESOLUTION_CACHE_MAX);
          }
        };

        const tryCandidate = async (dir, path, remember, { recordError = true, cache = true } = {}) => {
          const key = targetKey(dir, path);
          if (triedTargets.has(key)) return false;
          triedTargets.add(key);
          try {
            const res = await tryReadPath(path, dir);
            if (cancelled) return true;
            const finalDir = res.rootDir || dir;
            if (remember && res.status === "ok") rememberCheckout(finalDir);
            if (res.status === "ok" && cache) cacheSuccess(finalDir, path);
            applyReadResult(res, { dir, path });
            return true;
          } catch (err) {
            if (/^Blocked\b/i.test(err?.message || String(err))) throw err;
            if (recordError) firstError ??= err;
            return false;
          }
        };

        const tryDirectInRoots = async (dirs, remember = false) => {
          const paths = strippedDiffPath ? [parsed.path, strippedDiffPath] : [parsed.path];
          for (const dir of dirs) {
            for (const path of paths) {
              if (cancelled || await tryCandidate(dir, path, remember)) return true;
            }
          }
          for (const hit of repoPrefixMatches(parsed.path, dirs)) {
            if (cancelled || await tryCandidate(hit.dir, hit.path, remember, { recordError: false })) return true;
          }
          return false;
        };

        // 0. Short-TTL resolution cache: reopen the same relative link in one read (fixed expiry, keyed by ordered roots).
        const cachedHit = readBoundedTtl(hostResolutionCaches, host, resCacheKey, RESOLUTION_CACHE_TTL_MS);
        if (cachedHit) {
          if (await tryCandidate(cachedHit.dir, cachedHit.path, false, { recordError: false, cache: false })) return;
          deleteBoundedTtl(hostResolutionCaches, host, resCacheKey);
        }

        // 1. Check ordered fastRoots directly before falling back to the repo index so higher-priority
        // checkouts and exact paths always beat stale/incomplete index or suffix hits.
        if (await tryDirectInRoots(fastRoots)) return;

        const snap = repoIndex?.lookup(conversation.channelId);
        const indexed = snap?.resolveFile(parsed.path, { preferDir: hintDir || fastRoots[0] || "" });
        if (indexed && !cancelled && await tryCandidate(indexed.dir, indexed.path, true)) return;

        // Try trusted paths mentioned in channel messages before falling back to repo searches.
        let repoFolders;
        const loadRepoFolders = () => repoFolders ??= getRepositoryFolders(host, conversation.scope);

        let observedDirs = [];
        if (observedEntries.length > 0 && !cancelled) {
          const ownerPubkey = ctx?.relay?.snapshot?.()?.viewer || "";
          observedDirs = await resolveTrustedChannelFolders({
            host,
            entries: observedEntries,
            extraRoots: canvasFolders,
            repoFolders: await loadRepoFolders(),
            ownerPubkey,
          });
          syncQuickRoots([...fastRoots, ...observedDirs]);
          if (await tryDirectInRoots(observedDirs, true)) return;
        }

        // Check Buzz's default agent workspace (~/.buzz) before cold-miss scans across all repositories.
        if (!cancelled && host?.resolveDirectory) {
          const buzzDir = await resolveDirCached(host, "~/.buzz", { allowMissing: true });
          if (buzzDir && buzzDir.startsWith("/") && !cancelled) {
            const paths = strippedDiffPath ? [parsed.path, strippedDiffPath] : [parsed.path];
            for (const path of paths) {
              if (cancelled || await tryCandidate(buzzDir, path, false, { recordError: false })) return;
            }
          }
        }

        if (cancelled) return;

        // Cold miss: await trusted chat worktree discovery (shared with the picker) before broader community search.
        const chatDirs = [...fastRoots, ...observedDirs];
        const discovered = chatDirs.length ? await ensureWorkspaceRoots().catch(() => null) : null;
        if (cancelled) return;
        const discoveredDirs = (discovered?.roots || rootsRef.current).map((r) => r.dir).filter(Boolean);

        // Bare or unrooted relative path: exact passes across known dirs, top-level repos, and linked worktrees
        // complete before any untracked suffix glob on a multi-segment path.
        const candidatePath = strippedDiffPath || parsed.path;
        const knownDirs = [
          ...new Set(
            [
              ...fastRoots,
              ...observedDirs,
              ...repoRegistry.dirs(),
              ...extraRoots,
              ...discoveredDirs,
            ].filter(Boolean),
          ),
        ];
        const multiSegment = candidatePath.includes("/");
        let found = null;
        if (multiSegment) {
          const knownProbed = await probeRegularFiles(
            git,
            knownDirs.map((dir) => ({ dir, path: candidatePath })),
          );
          found =
            knownProbed !== null
              ? knownProbed[0] || null
              : await findFileInRepos(git, knownDirs, candidatePath, { host, exactOnly: true });
        } else {
          found = await findFileBySuffix(git, knownDirs, candidatePath);
        }
        if (!found && !cancelled) {
          const known = new Set(knownDirs);
          const allRepoDirs = await loadRepoFolders();
          // Cheap repo-name prefix match against all repo folders before any multi-repo git scan.
          for (const hit of repoPrefixMatches(candidatePath, allRepoDirs)) {
            if (cancelled || await tryCandidate(hit.dir, hit.path, true, { recordError: false })) return;
          }
          const missKey = `${conversation.scope || ""}|${candidatePath}`;
          const skipAllRepoScan =
            channelRetryTick > 0 ||
            Boolean(readBoundedTtl(hostColdScanMissCaches, host, missKey, COLD_SCAN_MISS_TTL_MS));
          if (!skipAllRepoScan) {
            const repoDirs = allRepoDirs.filter((dir) => !known.has(dir));
            const repoProbed = await probeRegularFiles(
              git,
              repoDirs.map((dir) => ({ dir, path: candidatePath })),
            );
            if (repoProbed && repoProbed.length > 0) {
              found = repoProbed[0];
            }
            if (!found && multiSegment && !cancelled) {
              if (repoProbed === null) {
                found = await findFileInRepos(git, repoDirs, candidatePath, { host, exactOnly: true });
              }
              if (!found && !cancelled) {
                const wtRepos = [...new Set([...chatDirs, ...allRepoDirs])];
                found = await findFileInRepositoryWorktrees(git, host, wtRepos, candidatePath, {
                  excludeDirs: [...knownDirs, ...allRepoDirs],
                });
              }
              if (!found && !cancelled) found = await findFileBySuffix(git, knownDirs, candidatePath);
            }
            if (!found && !cancelled) {
              found = await findFileBySuffix(git, repoDirs, candidatePath, { maxRepos: MAX_REPOSITORY_FOLDERS });
            }
            if (!found && !cancelled) {
              const untrackedDirs = [...new Set([...chatDirs, ...extraRoots].filter(Boolean))];
              if (untrackedDirs.length > 0) {
                found = await findFileBySuffix(git, untrackedDirs, candidatePath, { includeUntracked: true, maxRepos: 6 });
              }
            }
            if (!found && !cancelled) {
              writeBoundedTtl(hostColdScanMissCaches, host, missKey, true, COLD_SCAN_MISS_MAX);
            }
          } else if (multiSegment && !cancelled) {
            found = await findFileBySuffix(git, knownDirs, candidatePath);
          }
        }
        if (cancelled) return;
        if (!found) {
          if (firstError && (fastRoots.length > 0 || observedDirs.length > 0)) {
            throw firstError;
          }
          throw new Error(`Couldn't find ${parsed.path} in this chat's workspace or in your repositories folder.`);
        }
        const res = await tryReadPath(found.path, found.dir);
        if (!cancelled && res.status === "ok") {
          const finalDir = res.rootDir || found.dir;
          rememberCheckout(finalDir);
          cacheSuccess(finalDir, found.path);
        }
        applyReadResult(res, found);
      })().catch((err) => {
        if (!cancelled) {
          if (!isStrictTarget) {
            failedAtChannelVersionRef.current = startChannelVersion;
          }
          setError(err instanceof Error ? err.message : String(err));
          setResolvedPath("");
          setBytes(null);
          setLoading(false);
        }
      });

      return () => {
        cancelled = true;
      };
    }, [
      parsed.path,
      parsed.line,
      parsed.root,
      isAbs,
      explicitRef,
      hintRef,
      unresolvedRef,
      userSelectedRoot,
      channelRetryTick,
      ensureWorkspaceRoots,
      host,
      git,
      extraRoots,
      conversation.channelId,
      conversation.scope,
      repoRegistry,
      repoIndex,
      channelFolders,
      settingsStore,
      ctx,
    ]);

    const buildCommentUrl = React.useCallback(
      (comment) => {
        if (isAbs) return "";
        const ref = activeRepoRoot ? opaqueRepoId(activeRepoRoot) : undefined;
        const line = comment?.kind === "lines" ? comment.lines?.[0] : undefined;
        const endLine =
          comment?.kind === "lines" && comment.lines?.[1] > comment.lines?.[0] ? comment.lines[1] : undefined;
        return buildFileTarget({ path: activeRelPath, ref, line, endLine });
      },
      [isAbs, activeRepoRoot, activeRelPath],
    );

    const handleOpenInSystemApp = React.useCallback(async () => {
      if (!resolvedPath) return;
      setSystemOpenError("");
      if (folder) {
        try { await openFolderInFinder(host, resolvedPath); }
        catch (err) { setSystemOpenError(err.message || "Finder could not open this folder."); }
        return;
      }
      const res = await openInSystemApp(host, resolvedPath, { git });
      if (!res.ok) setSystemOpenError(res.error || "Could not open file in system app.");
    }, [host, git, resolvedPath, folder]);

    const handleCopyPath = React.useCallback(
      () => copyPath(host, resolvedPath || parsed.path),
      [copyPath, host, resolvedPath, parsed.path],
    );

    const canOpenInSystem = Boolean(resolvedPath && (bytes || folder) && !error && host?.spawn);

    // Where the file lives, shown in grey under its name: repo/relative/path, or absolute path with ~.
    const displayPath = isAbs
      ? (resolvedPath || parsed.path).replace(/^\/(?:Users|home)\/[^/]+(?=\/)/, "~")
      : [activeRepoRoot ? baseName(activeRepoRoot) : "", activeRelPath].filter(Boolean).join("/");

    const overrideBody =
      !isAbs && unresolvedRef && !userSelectedRoot
        ? h(UnresolvedRefCard, {
            refId: explicitRef,
            targetPath: parsed.path,
            roots,
            onSelectRoot: (dir) => {
              userPickedRootRef.current = true;
              setUserSelectedRoot(dir);
              setUnresolvedRef(false);
            },
          })
        : folder
          ? h("div", { className: "bwv-card" },
              "Local folder",
              h("div", { className: "bwv-muted", style: { overflowWrap: "anywhere" } }, resolvedPath),
            )
          : null;

    const unknownFallback = h(
      "div",
      { className: "bwv-scroll" },
      h(
        "div",
        { className: "bwv-card" },
        h("div", { className: "bwv-title" }, baseName(parsed.path)),
        h("div", { className: "bwv-muted" }, `Type: ${mimeForPath(parsed.path)}`),
        bytes ? h("div", { className: "bwv-muted" }, `Size: ${formatBytes(bytes.length)}`) : null,
        h("div", { className: "bwv-muted", style: { wordBreak: "break-all" } }, resolvedPath || parsed.path),
        h(
          "div",
          { className: "bwv-row", style: { marginTop: "6px" } },
          h(
            "button",
            {
              type: "button",
              className: "bwv-btn",
              onClick: () => void handleCopyPath(),
            },
            "Copy path",
          ),
        ),
      ),
    );

    const loadWorktreesForPicker = () => {
      void ensureWorkspaceRoots().catch(() => {});
    };

    const basePickerRoots = roots.length > 0 ? roots : quickRoots;
    const pickerRoots =
      activeRepoRoot && !basePickerRoots.some((r) => r.dir === activeRepoRoot)
        ? [{ dir: activeRepoRoot, label: baseName(activeRepoRoot) }, ...basePickerRoots]
        : basePickerRoots;

    const headerLeadingActions = !isAbs
      ? pickerRoots.length > 1
        ? h(
            "select",
            {
              className: "bwv-select",
              "aria-label": "Workspace root",
              value: activeRepoRoot,
              onChange: (e) => {
                if (e.target.value === LOAD_WORKTREES_OPTION) {
                  loadWorktreesForPicker();
                  return;
                }
                userPickedRootRef.current = true;
                setUserSelectedRoot(e.target.value);
                setUnresolvedRef(false);
              },
            },
            !activeRepoRoot ? h("option", { value: "" }, "Select checkout…") : null,
            pickerRoots.map((r) => h("option", { key: r.dir, value: r.dir }, r.label)),
            !rootsLoaded
              ? h("option", { value: LOAD_WORKTREES_OPTION }, rootsLoading ? "Loading checkouts…" : "More checkouts…")
              : null,
          )
        : activeRepoRoot && !rootsLoaded && !loading
          ? h(
              "button",
              {
                type: "button",
                className: "bwv-btn bwv-btn-ghost",
                "aria-label": "Load checkouts",
                title: "Load linked worktrees and other checkouts",
                disabled: rootsLoading,
                onClick: loadWorktreesForPicker,
              },
              rootsLoading ? "Loading…" : "Checkouts",
            )
          : null
      : null;

    const headerTrailingActions = h(
      React.Fragment,
      null,
      h(
        "button",
        {
          type: "button",
          className: `bwv-btn bwv-btn-icon ${copiedPath ? "bwv-btn-success" : ""}`,
          title: copiedPath ? "Copied path" : "Copy path",
          "aria-label": copiedPath ? "Copied path" : "Copy path",
          onClick: () => void handleCopyPath(),
        },
        copiedPath ? icons.check() : icons.copy(),
      ),
      canOpenInSystem
        ? h(
            "button",
            {
              type: "button",
              className: "bwv-btn bwv-btn-ghost",
              title: folder ? "Open in Finder" : "Open in macOS default app",
              onClick: () => void handleOpenInSystemApp(),
            },
            icons.external(),
            folder ? "Open in Finder" : "Open",
          )
        : null,
    );

    const handleOpenDocumentLink = React.useCallback(
      (href) => {
        if (!open) return false;
        const resolvedTarget = resolveDocumentLink(href, {
          activeRepoRoot,
          activeRelPath,
          isAbs,
          resolvedPath,
          repoRegistry,
        });
        return open(resolvedTarget);
      },
      [open, activeRepoRoot, activeRelPath, isAbs, resolvedPath, repoRegistry],
    );

    return h(DocumentStage, {
      title: baseName(parsed.path),
      titleTooltip: resolvedPath || parsed.path,
      subtitle: displayPath,
      subtitleTooltip: resolvedPath || displayPath,
      fileName: activeRelPath,
      fileKind: folder ? "folder" : fileKind,
      bytes,
      loading,
      loadingLabel: `Reading ${baseName(parsed.path)}…`,
      error,
      emptyLabel: "Empty file.",
      overrideBody,
      headerLeadingActions,
      headerTrailingActions,
      bannerError: systemOpenError,
      commentKey: `file:${activeRepoRoot}|${activeRelPath}`,
      commentTitle: baseName(activeRelPath),
      commentFilePath: isAbs ? baseName(parsed.path) : activeRelPath,
      buildCommentUrl,
      anchorLine: parsed.line,
      anchorEndLine: parsed.endLine,
      openLink: open ? handleOpenDocumentLink : undefined,
      unknownFallback,
      conversation,
      host,
    });
  };
}
