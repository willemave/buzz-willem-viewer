import { openInSystemApp } from "../composer-bridge.js";
import {
  collectChannelFolders,
  discoverGitRepos,
  discoverWorktrees,
  findWorktreeByRef,
  listDiffFiles,
  listRefs,
  resolveBaseRef,
} from "../git.js";
import { createPatchQueue, isImmutableComparison } from "../patch-queue.js";
import {
  canonicalizeRoots,
  discoverWorkspaceRoots,
  readLocalFile,
  resolveDirCached,
  resolveSafeFilePath,
} from "../safe-fs.js";
import {
  baseName,
  buildDiffTarget,
  buildFileTarget,
  isAbsoluteLocalPath,
  opaqueRepoId,
  summarizePatchFiles,
} from "../targets.js";
import { createDiffWorkspace } from "./DiffWorkspace.js";
import { UTF8_DECODER } from "./DocumentView.js";
import { createUnresolvedRefCard } from "./UnresolvedRefCard.js";
import { useChannelFoldersVersion, useViewerSettings } from "./hooks.js";
import { createIcons } from "./icons.js";

const LARGE_BRANCH_DIFF_FILES = 500;
// Switch to the default base only when it shows at most a tenth as many files.
const STALE_BASE_RATIO = 10;

export { isImmutableComparison };

const emptyListState = (kind, extra) => ({
  kind,
  files: [],
  label: "",
  comparison: null,
  error: "",
  ...extra,
});

/** Matches a `?repo=...` selector against discovered worktrees by canonical dir, branch, or folder name. */
export function resolveWorktreeSelector(selector, worktrees) {
  const query = String(selector || "").trim();
  if (!query || !Array.isArray(worktrees) || worktrees.length === 0) return "";
  const exactDir = worktrees.find((wt) => wt.dir === query);
  if (exactDir) return exactDir.dir;
  const byBranch = worktrees.find((wt) => wt.branch && wt.branch === query);
  if (byBranch) return byBranch.dir;
  const byName = worktrees.find((wt) => wt.name === query || baseName(wt.dir) === query);
  if (byName) return byName.dir;
  return "";
}

function buildStaticPatchesMap(files) {
  const map = new Map();
  for (const f of files) {
    map.set(
      f.path,
      f.binary ? { kind: "binary", patch: "", error: "" } : { kind: "ready", patch: f.patch || "", error: "" },
    );
  }
  return map;
}

export function createDiffPanel(React, deps) {
  const h = React.createElement;
  const icons = deps.icons || createIcons(React);
  const DiffWorkspace = createDiffWorkspace(React, icons);
  const UnresolvedRefCard = createUnresolvedRefCard(React);
  const setWrapDiffLines = (next) => deps.settingsStore.update({ wrapDiffLines: next });
  const setHideTestFiles = (next) => deps.settingsStore.update({ hideTestFiles: next });
  const setDiffRailWidth = (next) => deps.settingsStore.update({ diffRailWidth: next });
  const setDiffRailCollapsed = (next) => deps.settingsStore.update({ diffRailCollapsed: next });

  /** Handles in-memory chat ```diff / ```patch blocks with zero Git or disk overhead. */
  function ChatDiffPanel({ target, parsed, conversation, host }) {
    const { settingsStore, composerBridge, chatDiffStore } = deps;
    const { defaultDiffStyle, wrapDiffLines, hideTestFiles, diffRailWidth, diffRailCollapsed } = useViewerSettings(
      React,
      settingsStore,
    );
    const entry = React.useMemo(() => chatDiffStore.get(parsed.id) || null, [chatDiffStore, parsed.id]);
    const files = React.useMemo(() => (entry ? summarizePatchFiles(entry.patch) : []), [entry]);
    const patchesByPath = React.useMemo(() => buildStaticPatchesMap(files), [files]);
    const [activeFile, setActiveFile] = React.useState(() => files[0]?.path || "");

    const bodyOverride = !entry
      ? h("div", { className: "bwv-error", role: "alert" }, "This chat diff is no longer in memory. Click its button in chat again.")
      : null;

    return h(DiffWorkspace, {
      headerControls: h("span", { className: "bwv-title bwv-grow" }, entry?.label || "Shared chat diff"),
      shareableLink: target,
      commentScope: target,
      compareLabel: entry?.label || "Shared chat diff",
      files,
      activeFile,
      onSelectFile: setActiveFile,
      loadingFiles: false,
      bodyOverride,
      patchesByPath,
      defaultDiffStyle,
      wrapDiffLines,
      onWrapDiffLinesChange: setWrapDiffLines,
      hideTestFiles,
      onHideTestFilesChange: setHideTestFiles,
      diffRailWidth,
      onDiffRailWidthChange: setDiffRailWidth,
      diffRailCollapsed,
      onDiffRailCollapsedChange: setDiffRailCollapsed,
      onOpenFile: null,
      actionError: "",
      conversation,
      composerBridge,
      host,
    });
  }

  /** Handles local `.diff` / `.patch` files on disk. */
  function DiffFilePanel({ target, parsed, conversation, host, git }) {
    const { ctx, settingsStore, composerBridge, repoRegistry, repoIndex, channelFolders } = deps;
    const { extraRoots, defaultDiffStyle, wrapDiffLines, hideTestFiles, diffRailWidth, diffRailCollapsed } =
      useViewerSettings(React, settingsStore);

    const owner = ctx?.relay?.snapshot?.()?.viewer;
    const channelVersion = useChannelFoldersVersion(React, channelFolders, conversation.channelId);
    const accessKey = channelFolders?.accessKeyFor(conversation.channelId, owner);
    const isAbs = isAbsoluteLocalPath(parsed.path);
    const explicitRef = parsed.ref || "";
    const hintRef = !explicitRef ? parsed.hintRef || "" : "";
    const initialRoot = explicitRef ? "" : parsed.root || "";

    const [roots, setRoots] = React.useState([]);
    const [userSelectedRoot, setUserSelectedRoot] = React.useState("");
    const [resolvedRoot, setResolvedRoot] = React.useState(initialRoot);
    const [state, setState] = React.useState({
      kind: "loading",
      files: [],
      label: baseName(parsed.path),
      resolvedPath: "",
      error: "",
    });
    const attemptedVersion = React.useRef(channelVersion);
    const [retryVersion, setRetryVersion] = React.useState(0);
    React.useEffect(() => {
      if (attemptedVersion.current !== channelVersion && (state.kind === "error" || state.kind === "unresolved-ref")) {
        setRetryVersion(channelVersion);
      }
    }, [channelVersion, state.kind]);
    const [activeFile, setActiveFile] = React.useState("");
    const [systemOpenError, setSystemOpenError] = React.useState("");

    React.useEffect(() => {
      let cancelled = false;
      setSystemOpenError("");
      attemptedVersion.current = channelVersion;
      setState((prev) => ({ ...prev, kind: "loading", error: "", resolvedPath: "" }));

      (async () => {
        const { canvasFolders, mentionedFolders, folders, repoFolders } = await collectChannelFolders({
          ctx,
          host,
          channelId: conversation.channelId,
          scope: conversation.scope,
          extraRoots,
          channelFolders,
        });
        let activeRoot = userSelectedRoot || initialRoot;
        let knownRoots = [];
        let res = null;

        if (isAbs) {
          const canonical = await canonicalizeRoots(host, folders);
          knownRoots = canonical.map((dir) => ({ dir, label: baseName(dir) }));
          if (!cancelled) setRoots(knownRoots);
          res = await readLocalFile({
            host,
            git,
            rawPath: parsed.path,
            activeRoot,
            roots: knownRoots,
          });
        } else {
          // Fast path: try strict/selected root, hintRef, repoIndex, direct chat folders, and ~/.buzz
          // before enumerating all worktrees with discoverWorkspaceRoots.
          const isStrict = Boolean(userSelectedRoot || initialRoot);
          const discover = (requestedRef, refOnly = false) => discoverWorkspaceRoots({
            host, git, folders, extraRoots: canvasFolders, trustedRoots: repoFolders,
            exactDiscoveryFolders: mentionedFolders, initialRoot, requestedRef, refOnly,
            discoverWorktrees, findWorktreeByRef, repoRegistry,
          });
          const hintRoots = !isStrict && hintRef ? await discover(hintRef, true) : null;
          const hintDir = hintRoots?.matchedRefDir || "";
          const tryQuickRead = async (dir, relPath = parsed.path) => {
            if (!dir) return null;
            try {
              const read = await readLocalFile({ host, git, rawPath: relPath, activeRoot: dir, roots: knownRoots });
              activeRoot = dir;
              return read;
            } catch (err) {
              if (/^Blocked\b/i.test(err?.message || String(err))) throw err;
              return null;
            }
          };

          if (isStrict) {
            knownRoots = [activeRoot, ...folders].filter(Boolean).map((dir) => ({ dir, label: baseName(dir) }));
            if (!cancelled) setRoots(knownRoots);
            res = await readLocalFile({ host, git, rawPath: parsed.path, activeRoot, roots: knownRoots });
          } else if (!explicitRef) {
            const indexed = repoIndex?.lookup(conversation.channelId)?.resolveFile(parsed.path, { preferDir: hintDir });
            const quickDirs = [...new Set([hintDir, ...folders].filter(Boolean))];
            knownRoots = quickDirs.map((dir) => ({ dir, label: baseName(dir) }));
            if (hintDir && parsed.path.includes("/")) res = await tryQuickRead(hintDir);
            if (!res && !cancelled && indexed) res = await tryQuickRead(indexed.dir, indexed.path);
            if (!res && !cancelled) {
              for (const dir of quickDirs) {
                res = await tryQuickRead(dir);
                if (res || cancelled) break;
              }
            }
            if (!res && !cancelled && host?.resolveDirectory) {
              const buzzDir = await resolveDirCached(host, "~/.buzz", { allowMissing: true });
              if (buzzDir && buzzDir.startsWith("/")) res = await tryQuickRead(buzzDir);
            }
            if (res && !cancelled && knownRoots.length > 0) setRoots(knownRoots);
          }

          if (!res && !cancelled) {
            const discovered = hintRoots && !hintDir ? hintRoots : await discover(explicitRef);
            if (cancelled) return;
            knownRoots = discovered.roots;
            setRoots(knownRoots);
            if (explicitRef && !userSelectedRoot) {
              if (discovered.matchedRefDir) {
                activeRoot = discovered.matchedRefDir;
              } else if (!initialRoot) {
                setState({
                  kind: "unresolved-ref",
                  files: [],
                  label: baseName(parsed.path),
                  resolvedPath: "",
                  error: "",
                });
                return;
              }
            } else if (!activeRoot) {
              activeRoot = knownRoots[0]?.dir || "";
            }
            res = await readLocalFile({
              host,
              git,
              rawPath: parsed.path,
              activeRoot,
              roots: knownRoots,
            });
          }
        }
        if (cancelled || !res) return;
        if (!isAbs && res.rootDir) {
          const matched = activeRoot || res.rootDir;
          setResolvedRoot(matched);
          repoRegistry.refFor(matched);
        }
        const text = UTF8_DECODER.decode(res.bytes);
        const summary = summarizePatchFiles(text);
        setState({
          kind: "ready",
          files: summary,
          label: baseName(parsed.path),
          resolvedPath: res.path || "",
          error: "",
        });
        setActiveFile((prev) => (summary.some((f) => f.path === prev) ? prev : summary[0]?.path || ""));
      })().catch((err) => {
        if (!cancelled) {
          setState((prev) => ({
            ...prev,
            kind: "error",
            files: [],
            error: err instanceof Error ? err.message : String(err),
          }));
        }
      });

      return () => {
        cancelled = true;
      };
    }, [
      isAbs,
      explicitRef,
      hintRef,
      accessKey,
      retryVersion,
      initialRoot,
      parsed.path,
      userSelectedRoot,
      conversation.channelId,
      conversation.scope,
      host,
      git,
      extraRoots,
      repoRegistry,
      repoIndex,
      channelFolders,
      settingsStore,
      ctx,
    ]);

    const patchesByPath = React.useMemo(() => buildStaticPatchesMap(state.files), [state.files]);
    const shareableLink = React.useMemo(() => {
      if (!parsed.path || isAbs) return "";
      const ref = resolvedRoot ? opaqueRepoId(resolvedRoot) : parsed.ref || undefined;
      return buildFileTarget({ path: parsed.path, ref });
    }, [isAbs, parsed.path, parsed.ref, resolvedRoot]);

    const bodyOverride =
      state.kind === "unresolved-ref"
        ? h(UnresolvedRefCard, {
            refId: explicitRef,
            targetPath: parsed.path,
            roots,
            onSelectRoot: (dir) => setUserSelectedRoot(dir),
          })
        : state.kind === "error"
          ? h("div", { className: "bwv-error", role: "alert" }, state.error)
          : null;

    return h(DiffWorkspace, {
      headerControls: h(
        React.Fragment,
        null,
        h("span", { className: "bwv-title bwv-grow" }, state.label || "Diff"),
        state.kind === "ready" && state.resolvedPath && host?.spawn
          ? h(
              "button",
              {
                type: "button",
                className: "bwv-btn bwv-btn-ghost",
                title: "Open diff file in macOS default app",
                onClick: async () => {
                  setSystemOpenError("");
                  const res = await openInSystemApp(host, state.resolvedPath, { git });
                  if (!res.ok) setSystemOpenError(res.error || "Could not open diff file in system app.");
                },
              },
              icons.external(),
              "Open",
            )
          : null,
      ),
      shareableLink,
      commentScope: state.resolvedPath || target,
      compareLabel: state.label,
      files: state.files,
      activeFile,
      onSelectFile: setActiveFile,
      loadingFiles: state.kind === "loading",
      bodyOverride,
      patchesByPath,
      defaultDiffStyle,
      wrapDiffLines,
      onWrapDiffLinesChange: setWrapDiffLines,
      hideTestFiles,
      onHideTestFilesChange: setHideTestFiles,
      diffRailWidth,
      onDiffRailWidthChange: setDiffRailWidth,
      diffRailCollapsed,
      onDiffRailCollapsedChange: setDiffRailCollapsed,
      onOpenFile: null,
      actionError: systemOpenError,
      conversation,
      composerBridge,
      host,
    });
  }

  /** Handles live Git worktree comparisons backed by createPatchQueue (AbortController + LRU cache). */
  function GitDiffPanel({ target, parsed, conversation, host, git, open }) {
    const { ctx, settingsStore, composerBridge, repoRegistry, repoIndex, channelFolders } = deps;
    const { extraRoots, defaultDiffStyle, wrapDiffLines, hideTestFiles, diffRailWidth, diffRailCollapsed } =
      useViewerSettings(React, settingsStore);
    const channelFoldersVersion = useChannelFoldersVersion(React, channelFolders, conversation.channelId);

    const explicitRef = parsed.ref || "";
    const rawRepoParam = parsed.repo || "";
    const filterKey = (parsed.files || []).join("\0");
    const filterFiles = React.useMemo(() => (filterKey ? filterKey.split("\0") : []), [filterKey]);

    const initialRepo = !explicitRef && isAbsoluteLocalPath(rawRepoParam) ? rawRepoParam : "";

    const [worktrees, setWorktrees] = React.useState([]);
    const worktreesCountRef = React.useRef(0);
    worktreesCountRef.current = worktrees.length;
    const [discovering, setDiscovering] = React.useState(true);
    const [selectedRepo, setSelectedRepo] = React.useState(initialRepo);
    const userPickedRepoRef = React.useRef(false);
    const selfFolderVersionRef = React.useRef(-1);
    const refsCacheRef = React.useRef(new Map());
    const [unresolvedRef, setUnresolvedRef] = React.useState(false);
    const [mode, setMode] = React.useState(parsed.mode || (parsed.base ? "branch" : "working"));
    const [baseSelection, setBaseSelection] = React.useState(() => ({ ref: parsed.base || "" }));
    const { ref: baseRef, replacedBase } = baseSelection;
    const [headRef, setHeadRef] = React.useState(parsed.head || "HEAD");
    const [refs, setRefs] = React.useState([]);
    const [refsLoaded, setRefsLoaded] = React.useState(false);
    const [refreshTick, setRefreshTick] = React.useState(0);

    const [listState, setListState] = React.useState(() => emptyListState("loading"));
    const [activeFile, setActiveFile] = React.useState(parsed.file || "");
    const [patchesByPath, setPatchesByPath] = React.useState(() => new Map());
    const [systemOpenError, setSystemOpenError] = React.useState("");

    const queueRef = React.useRef(null);
    if (!queueRef.current) {
      queueRef.current = createPatchQueue({
        onBatchState: (entries) => {
          setPatchesByPath((prev) => {
            const next = new Map(prev);
            for (const [filePath, nextState] of entries) next.set(filePath, nextState);
            return next;
          });
        },
      });
    }
    queueRef.current.setRuntime(git, host);

    React.useEffect(() => () => queueRef.current?.dispose(), []);

    React.useEffect(() => {
      setSystemOpenError("");
    }, [selectedRepo, activeFile, mode]);

    const selectRepoExplicitly = React.useCallback(
      (dir) => {
        userPickedRepoRef.current = true;
        if (dir && channelFolders) {
          const prevVersion = channelFolders.versionFor(conversation.channelId);
          channelFolders.remember(conversation.channelId, dir, { trusted: true });
          const nextVersion = channelFolders.versionFor(conversation.channelId);
          if (nextVersion !== prevVersion) selfFolderVersionRef.current = nextVersion;
        }
        setSelectedRepo((prev) => {
          if (prev !== dir) {
            setBaseSelection({ ref: "" });
            setHeadRef("HEAD");
            setRefs([]);
            setRefsLoaded(false);
          }
          return dir;
        });
        setUnresolvedRef(false);
      },
      [channelFolders, conversation.channelId],
    );

    // 1. Discover worktrees from Canvas + chat-mentioned paths, falling back to Buzz's repositories folder.
    React.useEffect(() => {
      if (selfFolderVersionRef.current === channelFoldersVersion && worktreesCountRef.current > 0) {
        selfFolderVersionRef.current = -1;
        return undefined;
      }
      selfFolderVersionRef.current = -1;
      let cancelled = false;
      setDiscovering((prev) => (worktreesCountRef.current === 0 ? true : prev));
      (async () => {
        const { canvasFolders, mentionedFolders, repoFolders, folders } = await collectChannelFolders({
          ctx,
          host,
          channelId: conversation.channelId,
          scope: conversation.scope,
          extraRoots,
          channelFolders,
        });
        const canonicalCanvas = new Set(await canonicalizeRoots(host, canvasFolders));

        const discovered = await discoverWorkspaceRoots({
          host,
          git,
          folders,
          extraRoots: canvasFolders,
          trustedRoots: repoFolders,
          exactDiscoveryFolders: mentionedFolders,
          initialRoot: initialRepo,
          requestedRef: explicitRef,
          discoverWorktrees,
          findWorktreeByRef,
          repoRegistry,
        });
        if (cancelled) return;

        const mergedMap = new Map();
        for (const wt of discovered.worktrees) mergedMap.set(wt.dir, wt);
        for (const root of discovered.roots) {
          // Keep unapproved Canvas/initial roots, but don't list non-git directories extracted from chat text.
          if (!mergedMap.has(root.dir) && (canonicalCanvas.has(root.dir) || root.dir === initialRepo)) {
            mergedMap.set(root.dir, root);
          }
        }
        let mergedWts = [...mergedMap.values()];
        let fromFallbackRepos = false;

        if (mergedWts.length === 0 && git) {
          const fallbackRepos = await discoverGitRepos(git, repoFolders);
          if (cancelled) return;
          if (fallbackRepos.length > 0) {
            mergedWts = fallbackRepos;
            fromFallbackRepos = true;
          }
        }

        setWorktrees(mergedWts);

        if (explicitRef) {
          const matched =
            discovered.matchedRefDir ||
            mergedWts.find((wt) => opaqueRepoId(wt.dir) === explicitRef)?.dir ||
            "";
          if (matched) {
            repoRegistry.remember(explicitRef, matched);
            if (!userPickedRepoRef.current) setSelectedRepo(matched);
            setUnresolvedRef(false);
          } else if (!userPickedRepoRef.current) {
            setSelectedRepo("");
            setUnresolvedRef(true);
          }
        } else if (rawRepoParam && !userPickedRepoRef.current) {
          const matched = resolveWorktreeSelector(rawRepoParam, mergedWts);
          setUnresolvedRef(false);
          setSelectedRepo(matched || rawRepoParam);
        } else {
          setUnresolvedRef(false);
          // Auto-select channel-pinned/mentioned worktrees (or a sole fallback repo); otherwise let user pick.
          if (!fromFallbackRepos || mergedWts.length === 1) {
            setSelectedRepo((prev) => prev || mergedWts[0]?.dir || "");
          }
        }
        setDiscovering(false);
      })().catch(() => {
        if (cancelled) return;
        if (explicitRef && !userPickedRepoRef.current) {
          setSelectedRepo("");
          setUnresolvedRef(true);
        }
        setDiscovering(false);
      });

      return () => {
        cancelled = true;
      };
    }, [
      conversation.channelId,
      conversation.scope,
      explicitRef,
      rawRepoParam,
      initialRepo,
      channelFoldersVersion,
      refreshTick,
      host,
      git,
      extraRoots,
      repoRegistry,
      channelFolders,
      ctx,
    ]);

    // Clear cached refs when host changes.
    React.useEffect(() => {
      refsCacheRef.current.clear();
    }, [git, host]);

    // 2. Load git refs ONLY when mode displays ref pickers ("branch" or "range").
    React.useEffect(() => {
      if (!git || !selectedRepo || (mode !== "branch" && mode !== "range")) {
        setRefs([]);
        setRefsLoaded(false);
        return undefined;
      }
      let cancelled = false;
      setRefsLoaded(false);
      resolveDirCached(host, selectedRepo)
        .then(async (canonical) => {
          if (!canonical) return [];
          const cacheKey = `${canonical}\0${refreshTick}`;
          const cached = refsCacheRef.current.get(cacheKey);
          if (cached) return cached;
          const found = await listRefs(git, canonical);
          if (found.length > 0) {
            if (refsCacheRef.current.size > 16) refsCacheRef.current.clear();
            refsCacheRef.current.set(cacheKey, found);
          }
          return found;
        })
        .then((found) => {
          if (cancelled) return;
          setRefs(found);
          setRefsLoaded(true);
          if (mode === "range" && found.length > 0) {
            setBaseSelection((prev) => prev.ref ? prev : { ref: found[0] });
          }
        })
        .catch(() => {
          if (!cancelled) {
            setRefs([]);
            setRefsLoaded(true);
          }
        });
      return () => {
        cancelled = true;
      };
    }, [git, host, selectedRepo, mode, refreshTick]);

    // Derived gates so finishing background discovery/ref-loading never cancels an already-running diff load.
    const waitForDiscovery = !selectedRepo && discovering;
    const rangeGate = mode === "range" && !baseRef ? (refsLoaded ? "empty" : "loading") : "ready";

    // 3. Load changed file list immediately when selectedRepo is known (don't block on background worktree scan).
    React.useEffect(() => {
      if (waitForDiscovery) return undefined;
      if (unresolvedRef && !selectedRepo) {
        queueRef.current.reset(null);
        setPatchesByPath(new Map());
        setListState(emptyListState("unresolved-ref"));
        return undefined;
      }

      let cancelled = false;
      queueRef.current.reset(null);
      setPatchesByPath(new Map());
      if (rangeGate === "ready" || selectedRepo) {
        setListState(emptyListState("loading"));
      }

      (async () => {
        if (!git) throw new Error("Git process access requires Buzz desktop.");
        if (!selectedRepo) {
          setListState(emptyListState("ready", { label: "No workspace repository found" }));
          return;
        }
        // Avoid flashing "Working tree" when switching to Compare refs before a base ref is selected.
        if (rangeGate !== "ready") {
          setListState(
            emptyListState(rangeGate === "empty" ? "ready" : "loading", {
              label: rangeGate === "empty" ? "Select a base ref to compare" : "",
            }),
          );
          return;
        }
        const canonical = await resolveDirCached(host, selectedRepo);
        if (cancelled) return;
        if (!canonical) throw new Error(`Repository folder not found: ${selectedRepo}`);

        repoRegistry.refFor(canonical);
        const result = await listDiffFiles(git, canonical, {
          mode,
          base: mode === "branch" || mode === "range" ? baseRef || undefined : undefined,
          head: mode === "branch" || mode === "range" ? headRef || "HEAD" : undefined,
          filterFiles,
        });
        if (cancelled) return;
        if (mode === "branch" && baseRef && !baseSelection.explicit && result.files.length > LARGE_BRANCH_DIFF_FILES) {
          try {
            const defaultRef = await resolveBaseRef(git, canonical);
            if (cancelled) return;
            // HEAD~1 is only the last-resort fallback, so it is no better a base.
            if (defaultRef !== baseRef && defaultRef !== "HEAD~1") {
              const fromDefault = await listDiffFiles(git, canonical, { mode, base: defaultRef, head: headRef || "HEAD", filterFiles });
              if (cancelled) return;
              if (fromDefault.files.length * STALE_BASE_RATIO <= result.files.length) {
                // A picker event can precede cleanup of this effect. Only replace the selection we probed.
                setBaseSelection((current) => current === baseSelection
                  ? { ref: "", replacedBase: { ref: baseRef, files: result.files.length, defaultRef } }
                  : current);
                return;
              }
            }
          } catch {
            // The optional comparison may be unavailable. Keep the diff we already loaded.
            if (cancelled) return;
          }
        }
        queueRef.current.reset(result.comparison);
        setListState(
          emptyListState("ready", {
            files: result.files,
            label: result.label,
            comparison: result.comparison,
          }),
        );
        setActiveFile((prev) =>
          result.files.some((f) => f.path === prev)
            ? prev
            : parsed.file && result.files.some((f) => f.path === parsed.file)
              ? parsed.file
              : result.files[0]?.path || "",
        );
      })().catch((err) => {
        if (!cancelled) {
          setListState(emptyListState("error", { error: err instanceof Error ? err.message : String(err) }));
        }
      });

      return () => {
        cancelled = true;
        queueRef.current.reset(null);
      };
    }, [
      waitForDiscovery,
      unresolvedRef,
      selectedRepo,
      mode,
      baseSelection,
      headRef,
      rangeGate,
      filterKey,
      refreshTick,
      host,
      git,
      repoRegistry,
      parsed.file,
      filterFiles,
    ]);

    const currentFile = listState.files.find((f) => f.path === activeFile) || listState.files[0];

    const requestPatch = React.useCallback((file, opts) => {
      queueRef.current?.request(file, opts);
    }, []);

    const cancelPatches = React.useCallback((paths) => {
      const removed = queueRef.current?.cancel(paths) || [];
      if (removed.length > 0) {
        setPatchesByPath((prev) => {
          let changed = false;
          const next = new Map(prev);
          for (const p of removed) {
            if (next.get(p)?.kind === "loading") {
              next.delete(p);
              changed = true;
            }
          }
          return changed ? next : prev;
        });
      }
    }, []);

    const canonicalDir = listState.comparison?.dir || selectedRepo;

    const chooseBase = (ref) => setBaseSelection({ ref, explicit: Boolean(ref) });

    const summaryBanner =
      replacedBase && mode === "branch" && !baseRef && listState.kind === "ready"
        ? h(
            "div",
            { className: "bwv-base-hint" },
            h(
              "span",
              null,
              `Showing ${listState.files.length} files against ${replacedBase.defaultRef}. The linked base ${replacedBase.ref} showed ${replacedBase.files}, which usually means it was already merged.`,
            ),
            h(
              "button",
              {
                type: "button",
                className: "bwv-btn",
                onClick: () => chooseBase(replacedBase.ref),
              },
              `Use ${replacedBase.ref}`,
            ),
          )
        : null;

    const linkForFile = React.useCallback(
      (filePath, line, side) => {
        if (!canonicalDir) return target;
        const includeHead = mode === "range" || (mode === "branch" && headRef && headRef !== "HEAD");
        return buildDiffTarget({
          ref: opaqueRepoId(canonicalDir),
          mode,
          base: mode === "branch" || mode === "range" ? baseRef || undefined : undefined,
          head: includeHead ? headRef || undefined : undefined,
          files: filterFiles.length > 0 ? filterFiles : undefined,
          file: filePath || undefined,
          line,
          side,
        });
      },
      [canonicalDir, mode, baseRef, headRef, filterFiles, target],
    );

    const shareableLink = React.useMemo(() => linkForFile(currentFile?.path), [linkForFile, currentFile?.path]);
    const comparisonDir = listState.comparison?.dir || "";

    const handleOpenFile = React.useMemo(
      () =>
        comparisonDir && open
          ? (file) => {
              const ref = repoRegistry.refFor(comparisonDir);
              open(buildFileTarget({ path: file.path, ref }));
            }
          : null,
      [comparisonDir, open, repoRegistry],
    );

    const handleOpenSystem = React.useMemo(
      () =>
        comparisonDir && host?.spawn && git
          ? async (file) => {
              setSystemOpenError("");
              try {
                const { finalPath } = await resolveSafeFilePath(host, comparisonDir, file.path);
                const res = await openInSystemApp(host, finalPath, { git });
                if (!res.ok) setSystemOpenError(res.error || "Could not open file in system app.");
              } catch (err) {
                setSystemOpenError(err instanceof Error ? err.message : String(err));
              }
            }
          : null,
      [comparisonDir, host, git],
    );

    const repoOptions = React.useMemo(() => {
      if (!selectedRepo || worktrees.some((wt) => wt.dir === selectedRepo)) return worktrees;
      return [{ dir: selectedRepo, label: baseName(selectedRepo), isMain: true }, ...worktrees];
    }, [worktrees, selectedRepo]);

    const headerControls = h(
      React.Fragment,
      null,
      h(
        "select",
        {
          className: "bwv-select bwv-grow",
          "aria-label": "Repository worktree",
          value: selectedRepo,
          onChange: (e) => selectRepoExplicitly(e.target.value),
        },
        repoOptions.length === 0
          ? h("option", { value: "" }, discovering ? "Discovering worktrees…" : "No git repositories found")
          : [
              !selectedRepo ? h("option", { key: "__pick", value: "" }, "Select repository…") : null,
              ...repoOptions.map((wt) =>
                h(
                  "option",
                  { key: wt.dir, value: wt.dir },
                  `${wt.label}${wt.isMain === false ? " [worktree]" : ""}`,
                ),
              ),
            ],
      ),
      h(
        "select",
        {
          className: "bwv-select",
          "aria-label": "Comparison mode",
          value: mode,
          onChange: (e) => setMode(e.target.value),
        },
        h("option", { value: "working" }, "Working tree"),
        h("option", { value: "staged" }, "Staged"),
        h("option", { value: "unstaged" }, "Unstaged"),
        h("option", { value: "branch" }, "Branch vs base"),
        h("option", { value: "range" }, "Compare refs"),
      ),
      mode === "branch" || mode === "range"
        ? h(
            "select",
            {
              className: "bwv-select",
              "aria-label": "Base ref",
              value: baseRef,
              onChange: (e) => chooseBase(e.target.value),
            },
            mode === "branch" ? h("option", { value: "" }, "Auto base") : null,
            baseRef && !refs.includes(baseRef) ? h("option", { key: baseRef, value: baseRef }, baseRef) : null,
            refs.map((r) => h("option", { key: r, value: r }, r)),
          )
        : null,
      mode === "range"
        ? h(
            "select",
            {
              className: "bwv-select",
              "aria-label": "Head ref",
              value: headRef,
              onChange: (e) => setHeadRef(e.target.value),
            },
            h("option", { value: "HEAD" }, "HEAD"),
            headRef && headRef !== "HEAD" && !refs.includes(headRef)
              ? h("option", { key: headRef, value: headRef }, headRef)
              : null,
            refs.map((r) => h("option", { key: r, value: r }, r)),
          )
        : null,
      h(
        "button",
        {
          type: "button",
          className: "bwv-btn",
          title: "Refresh diff",
          onClick: () => {
            selfFolderVersionRef.current = -1;
            refsCacheRef.current.clear();
            repoIndex?.invalidate(conversation.channelId);
            setRefreshTick((n) => n + 1);
          },
        },
        "↻",
      ),
    );

    const bodyOverride =
      listState.kind === "unresolved-ref"
        ? h(UnresolvedRefCard, {
            refId: explicitRef,
            targetPath: parsed.file || "",
            roots: worktrees.map((wt) => ({ dir: wt.dir, label: wt.label })),
            onSelectRoot: (dir) => selectRepoExplicitly(dir),
          })
        : listState.kind === "error"
          ? h("div", { className: "bwv-error", role: "alert" }, listState.error)
          : !discovering && listState.kind === "ready" && listState.files.length === 0 && !selectedRepo
            ? h(
                "div",
                { className: "bwv-empty" },
                repoOptions.length > 0
                  ? "No workspace folder is configured for this chat. Pick a repository above, or add one to the channel Canvas."
                  : "No git repositories found in this chat or in your repositories folder. Add repo paths to the channel Canvas or under Settings → Plugins → Willem Viewer.",
              )
            : null;

    return h(DiffWorkspace, {
      headerControls,
      summaryBanner,
      shareableLink,
      linkForFile,
      commentScope: `${selectedRepo || target}|${mode}|${baseRef}|${headRef}|${filterKey}`,
      compareLabel: !selectedRepo && repoOptions.length > 0 ? "Select a repository" : listState.label,
      files: listState.files,
      activeFile,
      onSelectFile: setActiveFile,
      initialScrollFile: parsed.file,
      initialScrollLine: parsed.line,
      initialScrollSide: parsed.side,
      loadingFiles: (!selectedRepo && discovering) || listState.kind === "loading",
      bodyOverride,
      patchesByPath,
      onRequestPatch: requestPatch,
      onCancelPatches: cancelPatches,
      defaultDiffStyle,
      wrapDiffLines,
      onWrapDiffLinesChange: setWrapDiffLines,
      hideTestFiles,
      onHideTestFilesChange: setHideTestFiles,
      diffRailWidth,
      onDiffRailWidthChange: setDiffRailWidth,
      diffRailCollapsed,
      onDiffRailCollapsedChange: setDiffRailCollapsed,
      onOpenFile: handleOpenFile,
      onOpenSystem: handleOpenSystem,
      actionError: systemOpenError,
      conversation,
      composerBridge,
      host,
    });
  }

  return function DiffPanel(props) {
    if (props.parsed?.kind === "chat-diff") return h(ChatDiffPanel, props);
    if (props.parsed?.kind === "diff-file") return h(DiffFilePanel, props);
    return h(GitDiffPanel, props);
  };
}
