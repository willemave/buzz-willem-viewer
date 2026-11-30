import { openInSystemApp, writeClipboard } from "../composer-bridge.js";
import {
  collectChannelFolders,
  discoverWorktrees,
  findFileBySuffix,
  findFileInRepos,
  findFileInRepositoryWorktrees,
  getRepositoryFolders,
  getWorkspaceFolders,
  MAX_REPOSITORY_FOLDERS,
} from "../git.js";
import {
  canonicalizeRoots,
  discoverWorkspaceRoots,
  readApprovedLocalFile,
  resolveTrustedChannelFolders,
} from "../safe-fs.js";
import {
  baseName,
  buildFileTarget,
  classifyPath,
  dirName,
  isAbsoluteLocalPath,
  isBrowsableWebUrl,
  isPathInsideRoot,
  mimeForPath,
  opaqueRepoId,
  resolveInsideRoot,
} from "../targets.js";
import { createApprovalCards } from "./ApprovalCard.js";
import { createDocumentStage, formatBytes } from "./DocumentView.js";
import { createIcons } from "./icons.js";

const LOAD_WORKTREES_OPTION = "__bwv_load_worktrees__";

function targetKey(root, relPath) {
  return `${root}\0${relPath}`;
}

export function createFilePanel(React, deps) {
  const h = React.createElement;
  const icons = deps.icons || createIcons(React);
  const DocumentStage = deps.DocumentStage || createDocumentStage(React, deps);
  const { ApprovalCard, UnresolvedRefCard } = createApprovalCards(React);

  return function FilePanel({ parsed, conversation, host, git, open }) {
    const { ctx, settingsStore, repoRegistry, repoIndex, channelFolders } = deps;
    const approvedRoots = React.useSyncExternalStore(
      settingsStore.subscribe,
      () => settingsStore.snapshot().approvedRoots,
      () => [],
    );
    const extraRoots = React.useSyncExternalStore(
      settingsStore.subscribe,
      () => settingsStore.snapshot().extraRoots,
      () => [],
    );
    const channelFoldersVersion = React.useSyncExternalStore(
      channelFolders ? channelFolders.subscribe : () => () => {},
      () => (channelFolders ? channelFolders.versionFor(conversation.channelId) : 0),
      () => 0,
    );
    const channelFoldersVersionRef = React.useRef(channelFoldersVersion);
    channelFoldersVersionRef.current = channelFoldersVersion;

    const fileKind = parsed.fileKind || classifyPath(parsed.path);
    const isAbs = isAbsoluteLocalPath(parsed.path);
    const explicitRef = parsed.ref || "";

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
    const [pendingApproval, setPendingApproval] = React.useState(null);
    const [bytes, setBytes] = React.useState(null);
    const [loading, setLoading] = React.useState(true);
    const [error, setError] = React.useState("");
    const [systemOpenError, setSystemOpenError] = React.useState("");
    const [copiedPath, setCopiedPath] = React.useState(false);
    const copiedTimerRef = React.useRef(null);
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
        if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      };
    }, []);

    React.useEffect(() => {
      discoveryRef.current = { key: "", host: null, git: null, promise: null };
      setRootsLoaded(false);
      setRootsLoading(false);
    }, [conversation.channelId, conversation.scope, approvedRoots, extraRoots, host, git]);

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
          approvedRoots,
          extraRoots,
          channelFoldersVersionRef.current,
        ]);
        const cur = discoveryRef.current;
        if (cur.promise && cur.key === key && cur.host === host && cur.git === git) {
          return cur.promise;
        }
        setRootsLoading(true);
        const promise = (async () => {
          const { folders, repoFolders } = await collectChannelFolders({
            ctx,
            host,
            channelId: conversation.channelId,
            scope: conversation.scope,
            approvedRoots,
            extraRoots,
            channelFolders,
          });
          return discoverWorkspaceRoots({
            host,
            git,
            folders,
            approvedRoots,
            extraRoots,
            trustedRoots: repoFolders,
            initialRoot: seedRoot,
            requestedRef: explicitRef,
            discoverWorktrees,
            repoRegistry,
          });
        })()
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
        approvedRoots,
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
        if (unresolvedRef) setLoading(false);
        return undefined;
      }

      let cancelled = false;
      const startChannelVersion = channelFoldersVersionRef.current;
      const isStrictTarget = !isAbs && Boolean(explicitRef || userPickedRootRef.current || (parsed.root && userSelectedRoot));
      failedAtChannelVersionRef.current = null;
      setLoading(true);
      setError("");
      setSystemOpenError("");
      setPendingApproval(null);
      setMatchedFile(null);

      const tryReadPath = async (rawPath, activeRoot, customRoots) =>
        readApprovedLocalFile({
          host,
          git,
          roots: customRoots || rootsRef.current,
          approvedRoots,
          extraRoots,
          rawPath,
          activeRoot,
        });

      const applyReadResult = (res, matched) => {
        if (cancelled) return;
        if (res.status === "needs-approval") {
          if (settingsStore.autoApprove(res.approvalRoot)) return;
          setPendingApproval({ root: res.approvalRoot, path: res.path });
          setBytes(null);
          setLoading(false);
          return;
        }
        if (matched) {
          const canonicalDir = res.approvalRoot || matched.dir;
          if (canonicalDir) repoRegistry.refFor(canonicalDir);
          setMatchedFile({ dir: canonicalDir, path: matched.path });
        }
        setResolvedPath(res.path);
        setBytes(res.bytes);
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
            approvedRoots,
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
          const strictRoot = userSelectedRoot;
          try {
            const res = await tryReadPath(parsed.path, strictRoot);
            if (!cancelled && res.status === "ok" && userPickedRootRef.current) {
              rememberCheckout(res.approvalRoot || strictRoot);
            }
            applyReadResult(res, { dir: strictRoot, path: parsed.path });
            return;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (explicitRef || /^Blocked\b/i.test(msg)) throw err;
            if (strippedDiffPath && strictRoot) {
              const res = await tryReadPath(strippedDiffPath, strictRoot);
              if (!cancelled && res.status === "ok" && userPickedRootRef.current) {
                rememberCheckout(res.approvalRoot || strictRoot);
              }
              applyReadResult(res, { dir: strictRoot, path: strippedDiffPath });
              return;
            }
            throw err;
          }
        }

        // Relative path precedence: Canvas/extraRoots first, then trusted remembered checkouts.
        const canvasFolders = await getWorkspaceFolders(ctx, conversation.channelId, extraRoots);
        const channelEntries = channelFolders ? channelFolders.entries(conversation.channelId) : [];
        const rememberedDirs = channelEntries.filter((entry) => entry?.trusted && entry.path).map((entry) => entry.path);
        const observedEntries = channelEntries.filter((entry) => !entry?.trusted && entry?.path);

        const fastRoots = [...new Set([userSelectedRoot, ...canvasFolders, ...rememberedDirs].filter(Boolean))];
        syncQuickRoots(fastRoots);
        const triedTargets = new Set();
        let firstError = null;

        const tryCandidate = async (dir, path, remember) => {
          const key = targetKey(dir, path);
          if (triedTargets.has(key)) return false;
          triedTargets.add(key);
          try {
            const res = await tryReadPath(path, dir);
            if (cancelled) return true;
            if (remember && res.status === "ok") rememberCheckout(res.approvalRoot || dir);
            applyReadResult(res, { dir, path });
            return true;
          } catch (err) {
            if (/^Blocked\b/i.test(err?.message || String(err))) throw err;
            firstError ??= err;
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
          return false;
        };

        if (await tryDirectInRoots(fastRoots)) return;

        // Try trusted paths mentioned in channel messages before falling back to repo searches.
        let repoFoldersCache = null;
        const loadRepoFolders = async () => {
          if (repoFoldersCache === null) {
            repoFoldersCache = await getRepositoryFolders(host, conversation.scope);
          }
          return repoFoldersCache;
        };

        let observedDirs = [];
        if (observedEntries.length > 0 && !cancelled) {
          const ownerPubkey = ctx?.relay?.snapshot?.()?.viewer || "";
          observedDirs = await resolveTrustedChannelFolders({
            host,
            entries: observedEntries,
            approvedRoots,
            extraRoots,
            repoFolders: await loadRepoFolders(),
            ownerPubkey,
          });
          syncQuickRoots([...fastRoots, ...observedDirs]);
          if (await tryDirectInRoots(observedDirs, true)) return;
        }

        const indexed = repoIndex?.lookup(conversation.channelId)?.resolveFile(parsed.path);
        if (indexed && !cancelled && await tryCandidate(indexed.dir, indexed.path, true)) return;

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
              ...discoveredDirs,
              ...repoRegistry.dirs(),
              ...extraRoots,
              ...approvedRoots,
            ].filter(Boolean),
          ),
        ];
        const multiSegment = candidatePath.includes("/");
        let found = multiSegment
          ? await findFileInRepos(git, knownDirs, candidatePath, { host, exactOnly: true })
          : await findFileBySuffix(git, knownDirs, candidatePath);
        if (!found && !cancelled) {
          const known = new Set(knownDirs);
          const allRepoDirs = await loadRepoFolders();
          const repoDirs = allRepoDirs.filter((dir) => !known.has(dir));
          if (multiSegment) {
            found = await findFileInRepos(git, repoDirs, candidatePath, { host, exactOnly: true });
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
            found = await findFileBySuffix(git, knownDirs, candidatePath, { includeUntracked: true });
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
        if (!cancelled && res.status === "ok") rememberCheckout(res.approvalRoot || found.dir);
        applyReadResult(res, found);
      })().catch((err) => {
        if (!cancelled) {
          if (!isStrictTarget) {
            failedAtChannelVersionRef.current = startChannelVersion;
          }
          setError(err instanceof Error ? err.message : String(err));
          setBytes(null);
          setLoading(false);
        }
      });

      return () => {
        cancelled = true;
      };
    }, [
      parsed.path,
      parsed.root,
      isAbs,
      explicitRef,
      unresolvedRef,
      userSelectedRoot,
      channelRetryTick,
      ensureWorkspaceRoots,
      host,
      git,
      approvedRoots,
      extraRoots,
      conversation.channelId,
      conversation.scope,
      repoRegistry,
      repoIndex,
      channelFolders,
      settingsStore,
      ctx,
    ]);

    const openDocumentLink = React.useCallback(
      (href) => {
        if (!open || !href) return false;
        const trimmed = String(href).trim();
        if (!trimmed || trimmed.startsWith("#")) return false;
        if (isBrowsableWebUrl(trimmed)) return open(trimmed);
        // Strip non-line #heading fragments on relative Markdown links while keeping #L10-L20 anchors.
        const cleaned = /#L\d+/i.test(trimmed) ? trimmed : trimmed.replace(/#[^#]*$/, "");
        if (!cleaned) return false;
        if (isAbsoluteLocalPath(cleaned)) return open(buildFileTarget({ path: cleaned }));
        const baseDir = dirName(resolvedPath || activeRelPath);
        const root = activeRepoRoot || (isAbs ? "/" : baseDir);
        const safePath = baseDir ? resolveInsideRoot(root, `${baseDir}/${cleaned}`) : resolveInsideRoot(root, cleaned);
        if (!safePath) return false;
        if (activeRepoRoot && isPathInsideRoot(safePath, activeRepoRoot)) {
          const prefix = activeRepoRoot.endsWith("/") ? activeRepoRoot : `${activeRepoRoot}/`;
          const relPath = safePath.startsWith(prefix) ? safePath.slice(prefix.length) : safePath;
          const ref = repoRegistry.refFor(activeRepoRoot);
          return open(buildFileTarget({ path: relPath, ref }));
        }
        return open(buildFileTarget({ path: safePath }));
      },
      [open, resolvedPath, activeRelPath, activeRepoRoot, isAbs, repoRegistry],
    );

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
      const res = await openInSystemApp(host, resolvedPath, { git });
      if (!res.ok) setSystemOpenError(res.error || "Could not open file in system app.");
    }, [host, git, resolvedPath]);

    const handleCopyPath = React.useCallback(async () => {
      const ok = await writeClipboard(host, resolvedPath || parsed.path);
      if (!ok || !mountedRef.current) return;
      setCopiedPath(true);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = null;
        if (mountedRef.current) setCopiedPath(false);
      }, 1500);
    }, [host, resolvedPath, parsed.path]);

    const canOpenInSystem = Boolean(resolvedPath && bytes && !pendingApproval && !error && host?.spawn);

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
        : pendingApproval
          ? h(ApprovalCard, {
              title: "Approve folder before reading",
              message: "Approve this folder once to view files inside it:",
              root: pendingApproval.root,
              detailLabel: "Requested file",
              detail: pendingApproval.path,
              actionLabel: "Approve folder & open",
              onApprove: () => settingsStore.approveRoot(pendingApproval.root),
            })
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
              onClick: () => void writeClipboard(host, resolvedPath || parsed.path),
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
        : activeRepoRoot && !rootsLoaded && !loading && !pendingApproval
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
              title: "Open in macOS default app",
              onClick: () => void handleOpenInSystemApp(),
            },
            icons.external(),
            "Open",
          )
        : null,
    );

    return h(DocumentStage, {
      title: baseName(parsed.path),
      titleTooltip: resolvedPath || parsed.path,
      subtitle: displayPath,
      subtitleTooltip: resolvedPath || displayPath,
      fileName: activeRelPath,
      fileKind,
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
      openLink: openDocumentLink,
      unknownFallback,
      conversation,
      host,
    });
  };
}
