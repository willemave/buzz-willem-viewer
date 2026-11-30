import { openInSystemApp } from "../composer-bridge.js";
import {
  collectChannelFolders,
  discoverGitRepos,
  discoverWorktrees,
  listDiffFiles,
  listRefs,
} from "../git.js";
import { createPatchQueue, isImmutableComparison } from "../patch-queue.js";
import {
  canonicalizeRoots,
  checkRootApproval,
  discoverWorkspaceRoots,
  readApprovedLocalFile,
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
import { createApprovalCards } from "./ApprovalCard.js";
import { createDiffWorkspace } from "./DiffWorkspace.js";
import { UTF8_DECODER } from "./DocumentView.js";
import { createIcons } from "./icons.js";

export { isImmutableComparison };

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
  const { ApprovalCard, UnresolvedRefCard } = createApprovalCards(React);

  /** Handles in-memory chat ```diff / ```patch blocks with zero Git or disk overhead. */
  function ChatDiffPanel({ target, parsed, conversation, host }) {
    const { settingsStore, composerBridge, chatDiffStore } = deps;
    const defaultDiffStyle = React.useSyncExternalStore(
      settingsStore.subscribe,
      () => settingsStore.snapshot().defaultDiffStyle,
      () => "auto",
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
      onOpenFile: null,
      actionError: "",
      conversation,
      composerBridge,
      host,
    });
  }

  /** Handles local `.diff` / `.patch` files on disk. */
  function DiffFilePanel({ target, parsed, conversation, host, git }) {
    const { ctx, settingsStore, composerBridge, repoRegistry, channelFolders } = deps;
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
    const defaultDiffStyle = React.useSyncExternalStore(
      settingsStore.subscribe,
      () => settingsStore.snapshot().defaultDiffStyle,
      () => "auto",
    );

    const isAbs = isAbsoluteLocalPath(parsed.path);
    const explicitRef = parsed.ref || "";
    const initialRootRef = React.useRef(null);
    if (initialRootRef.current === null) {
      initialRootRef.current = (explicitRef && repoRegistry.lookup(explicitRef)) || parsed.root || "";
    }
    const initialRoot = initialRootRef.current;

    const [roots, setRoots] = React.useState([]);
    const [userSelectedRoot, setUserSelectedRoot] = React.useState("");
    const [resolvedRoot, setResolvedRoot] = React.useState(initialRoot);
    const [state, setState] = React.useState({
      kind: "loading",
      files: [],
      label: baseName(parsed.path),
      resolvedPath: "",
      approvalRoot: "",
      approvalDetail: "",
      error: "",
    });
    const [activeFile, setActiveFile] = React.useState("");
    const [systemOpenError, setSystemOpenError] = React.useState("");

    React.useEffect(() => {
      let cancelled = false;
      setSystemOpenError("");
      setState((prev) => ({ ...prev, kind: "loading", error: "", approvalRoot: "", resolvedPath: "" }));

      (async () => {
        const { folders, repoFolders } = await collectChannelFolders({
          ctx,
          host,
          channelId: conversation.channelId,
          scope: conversation.scope,
          approvedRoots,
          extraRoots,
          channelFolders,
        });
        let activeRoot = userSelectedRoot || initialRoot;
        let knownRoots = [];

        if (isAbs) {
          const canonical = await canonicalizeRoots(host, folders);
          knownRoots = canonical.map((dir) => ({ dir, label: baseName(dir) }));
          if (!cancelled) setRoots(knownRoots);
        } else {
          const discovered = await discoverWorkspaceRoots({
            host,
            git,
            folders,
            approvedRoots,
            extraRoots,
            trustedRoots: repoFolders,
            initialRoot,
            requestedRef: explicitRef,
            discoverWorktrees,
            repoRegistry,
          });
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
                approvalRoot: "",
                approvalDetail: "",
                error: "",
              });
              return;
            }
          } else if (!activeRoot) {
            activeRoot = knownRoots[0]?.dir || "";
          }
        }

        const res = await readApprovedLocalFile({
          host,
          git,
          rawPath: parsed.path,
          activeRoot,
          roots: knownRoots,
          approvedRoots,
          extraRoots,
        });
        if (cancelled) return;
        if (res.status === "needs-approval") {
          if (settingsStore.autoApprove(res.approvalRoot)) return;
          setState((prev) => ({
            ...prev,
            kind: "needs-approval",
            files: [],
            approvalRoot: res.approvalRoot,
            approvalDetail: res.path,
          }));
          return;
        }
        if (!isAbs && res.approvalRoot) {
          const matched = activeRoot || res.approvalRoot;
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
          approvalRoot: "",
          approvalDetail: "",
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
      initialRoot,
      parsed.path,
      userSelectedRoot,
      conversation.channelId,
      conversation.scope,
      host,
      git,
      approvedRoots,
      extraRoots,
      repoRegistry,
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
        : state.kind === "needs-approval"
          ? h(ApprovalCard, {
              title: "Approve folder before reading",
              message: "Approve this folder once to view diff files inside it:",
              root: state.approvalRoot,
              detailLabel: "Target",
              detail: state.approvalDetail,
              actionLabel: "Approve folder & open",
              onApprove: () => settingsStore.approveRoot(state.approvalRoot),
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
    const defaultDiffStyle = React.useSyncExternalStore(
      settingsStore.subscribe,
      () => settingsStore.snapshot().defaultDiffStyle,
      () => "auto",
    );
    const channelFoldersVersion = React.useSyncExternalStore(
      channelFolders ? channelFolders.subscribe : () => () => {},
      () => (channelFolders ? channelFolders.versionFor(conversation.channelId) : 0),
      () => 0,
    );

    const explicitRef = parsed.ref || "";
    const rawRepoParam = parsed.repo || "";
    const filterKey = (parsed.files || []).join("\0");
    const filterFiles = React.useMemo(() => (filterKey ? filterKey.split("\0") : []), [filterKey]);

    const initialRepoRef = React.useRef(null);
    if (initialRepoRef.current === null) {
      const fromRef = explicitRef ? repoRegistry.lookup(explicitRef) || "" : "";
      initialRepoRef.current = fromRef || (isAbsoluteLocalPath(rawRepoParam) ? rawRepoParam : "");
    }
    const initialRepo = initialRepoRef.current;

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
    const [baseRef, setBaseRef] = React.useState(parsed.base || "");
    const [headRef, setHeadRef] = React.useState(parsed.head || "HEAD");
    const [refs, setRefs] = React.useState([]);
    const [refsLoaded, setRefsLoaded] = React.useState(false);
    const [refreshTick, setRefreshTick] = React.useState(0);

    const [listState, setListState] = React.useState({
      kind: "loading",
      files: [],
      label: "",
      comparison: null,
      approvalRoot: "",
      error: "",
    });
    const [activeFile, setActiveFile] = React.useState(parsed.file || "");
    const [patchesByPath, setPatchesByPath] = React.useState(() => new Map());
    const [systemOpenError, setSystemOpenError] = React.useState("");

    const queueRef = React.useRef(null);
    if (!queueRef.current) {
      queueRef.current = createPatchQueue({
        onState: (filePath, nextState) => {
          setPatchesByPath((prev) => {
            const next = new Map(prev);
            next.set(filePath, nextState);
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
            setBaseRef("");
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
        const { canvasFolders, repoFolders, folders } = await collectChannelFolders({
          ctx,
          host,
          channelId: conversation.channelId,
          scope: conversation.scope,
          approvedRoots,
          extraRoots,
          channelFolders,
        });
        const canonicalCanvas = new Set(await canonicalizeRoots(host, canvasFolders));

        const discovered = await discoverWorkspaceRoots({
          host,
          git,
          folders,
          approvedRoots,
          extraRoots,
          trustedRoots: repoFolders,
          initialRoot: initialRepo,
          requestedRef: explicitRef,
          discoverWorktrees,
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
          const fallbackCandidates = [...new Set([...repoRegistry.dirs(), ...repoFolders])];
          const fallbackRepos = await discoverGitRepos(git, fallbackCandidates);
          if (cancelled) return;
          if (fallbackRepos.length > 0) {
            mergedWts = fallbackRepos;
            fromFallbackRepos = true;
          }
        }

        setWorktrees(mergedWts);
        if (mergedWts.length > 0) repoRegistry.rememberMany(mergedWts.map((wt) => wt.dir));

        if (explicitRef) {
          const matched =
            discovered.matchedRefDir ||
            mergedWts.find((wt) => opaqueRepoId(wt.dir) === explicitRef)?.dir ||
            "";
          if (matched) {
            if (!userPickedRepoRef.current) setSelectedRepo(matched);
            setUnresolvedRef(false);
          } else if (!userPickedRepoRef.current) {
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
        if (!cancelled) setDiscovering(false);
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
      approvedRoots,
      extraRoots,
      repoRegistry,
      channelFolders,
      ctx,
    ]);

    const needsApproval = listState.kind === "needs-approval";

    // Clear cached refs when host or approval policy changes so newly approved repos never reuse stale results.
    React.useEffect(() => {
      refsCacheRef.current.clear();
    }, [git, host, approvedRoots, extraRoots]);

    // 2. Load git refs ONLY when mode displays ref pickers ("branch" or "range") and repo is approved.
    React.useEffect(() => {
      if (!git || !selectedRepo || (mode !== "branch" && mode !== "range")) {
        setRefs([]);
        setRefsLoaded(false);
        return undefined;
      }
      if (needsApproval) return undefined;
      let cancelled = false;
      setRefsLoaded(false);
      checkRootApproval({ host, candidateDir: selectedRepo, approvedRoots, extraRoots })
        .then(async (res) => {
          if (!res.approved) return { approved: false, found: [] };
          const cacheKey = `${res.canonical}\0${refreshTick}`;
          const cached = refsCacheRef.current.get(cacheKey);
          if (cached) return { approved: true, found: cached };
          const found = await listRefs(git, res.canonical);
          if (found.length > 0) {
            if (refsCacheRef.current.size > 16) refsCacheRef.current.clear();
            refsCacheRef.current.set(cacheKey, found);
          }
          return { approved: true, found };
        })
        .then(({ found }) => {
          if (cancelled) return;
          setRefs(found);
          setRefsLoaded(true);
          if (mode === "range" && found.length > 0) {
            setBaseRef((prev) => prev || found[0]);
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
    }, [git, host, selectedRepo, mode, needsApproval, refreshTick, approvedRoots, extraRoots]);

    // Derived gates so finishing background discovery/ref-loading never cancels an already-running diff load.
    const waitForDiscovery = !selectedRepo && discovering;
    const rangeGate = mode === "range" && !baseRef ? (refsLoaded ? "empty" : "loading") : "ready";

    // 3. Load changed file list immediately when selectedRepo is known (don't block on background worktree scan).
    React.useEffect(() => {
      if (waitForDiscovery) return undefined;
      if (unresolvedRef && !selectedRepo) {
        queueRef.current.reset(null);
        setPatchesByPath(new Map());
        setListState({
          kind: "unresolved-ref",
          files: [],
          label: "",
          comparison: null,
          approvalRoot: "",
          error: "",
        });
        return undefined;
      }
      // Avoid flashing "Working tree" when switching to Compare refs before a base ref is selected.
      if (rangeGate !== "ready") {
        queueRef.current.reset(null);
        setPatchesByPath(new Map());
        setListState({
          kind: rangeGate === "empty" ? "ready" : "loading",
          files: [],
          label: rangeGate === "empty" ? "Select a base ref to compare" : "",
          comparison: null,
          approvalRoot: "",
          error: "",
        });
        return undefined;
      }

      let cancelled = false;
      queueRef.current.reset(null);
      setPatchesByPath(new Map());
      setListState({
        kind: "loading",
        files: [],
        label: "",
        comparison: null,
        approvalRoot: "",
        error: "",
      });

      (async () => {
        if (!git) throw new Error("Git process access requires Buzz desktop.");
        if (!selectedRepo) {
          setListState({
            kind: "ready",
            files: [],
            label: "No workspace repository found",
            comparison: null,
            approvalRoot: "",
            error: "",
          });
          return;
        }
        const approval = await checkRootApproval({ host, candidateDir: selectedRepo, approvedRoots, extraRoots });
        if (cancelled) return;
        if (!approval.approved) {
          if (settingsStore.autoApprove(approval.canonical)) return;
          setListState({
            kind: "needs-approval",
            files: [],
            label: "",
            comparison: null,
            approvalRoot: approval.canonical,
            error: "",
          });
          return;
        }

        repoRegistry.refFor(approval.canonical);
        const result = await listDiffFiles(git, approval.canonical, {
          mode,
          base: mode === "branch" || mode === "range" ? baseRef || undefined : undefined,
          head: mode === "branch" || mode === "range" ? headRef || "HEAD" : undefined,
          filterFiles,
        });
        if (cancelled) return;
        queueRef.current.reset(result.comparison);
        setListState({
          kind: "ready",
          files: result.files,
          label: result.label,
          comparison: result.comparison,
          approvalRoot: "",
          error: "",
        });
        setActiveFile((prev) =>
          result.files.some((f) => f.path === prev)
            ? prev
            : parsed.file && result.files.some((f) => f.path === parsed.file)
              ? parsed.file
              : result.files[0]?.path || "",
        );
      })().catch((err) => {
        if (!cancelled) {
          setListState({
            kind: "error",
            files: [],
            label: "",
            comparison: null,
            approvalRoot: "",
            error: err instanceof Error ? err.message : String(err),
          });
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
      baseRef,
      headRef,
      rangeGate,
      filterKey,
      refreshTick,
      host,
      git,
      approvedRoots,
      extraRoots,
      repoRegistry,
      settingsStore,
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

    const linkForFile = React.useCallback(
      (filePath, line) => {
        if (!canonicalDir) return target;
        const includeHead = mode === "range" || (mode === "branch" && headRef && headRef !== "HEAD");
        return buildDiffTarget({
          ref: opaqueRepoId(canonicalDir),
          mode,
          base: mode === "branch" || mode === "range" ? baseRef || undefined : undefined,
          head: includeHead ? headRef || undefined : undefined,
          file: filePath || undefined,
          line,
        });
      },
      [canonicalDir, mode, baseRef, headRef, target],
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
              onChange: (e) => setBaseRef(e.target.value),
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
        : listState.kind === "needs-approval"
          ? h(ApprovalCard, {
              title: "Approve folder before inspecting",
              message: "Approve this folder once to view diffs inside it:",
              root: listState.approvalRoot,
              actionLabel: "Approve folder & open",
              onApprove: () => settingsStore.approveRoot(listState.approvalRoot),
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
      shareableLink,
      linkForFile,
      commentScope: `${selectedRepo || target}|${mode}|${baseRef}|${headRef}|${filterKey}`,
      compareLabel: !selectedRepo && repoOptions.length > 0 ? "Select a repository" : listState.label,
      files: listState.files,
      activeFile,
      onSelectFile: setActiveFile,
      initialScrollFile: parsed.file,
      loadingFiles: (!selectedRepo && discovering) || listState.kind === "loading",
      bodyOverride,
      patchesByPath,
      onRequestPatch: requestPatch,
      onCancelPatches: cancelPatches,
      defaultDiffStyle,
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
