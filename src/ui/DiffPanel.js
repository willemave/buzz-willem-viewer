import { createByteLruCache, openInSystemApp } from "../composer-bridge.js";
import {
  discoverWorktrees,
  getWorkspaceFolders,
  listDiffFiles,
  listRefs,
  loadFilePatch,
} from "../git.js";
import {
  assertRegularFile,
  canonicalizeRoots,
  checkRootApproval,
  discoverWorkspaceRoots,
  readApprovedLocalFile,
} from "../safe-fs.js";
import {
  baseName,
  buildDiffTarget,
  buildFileTarget,
  dirName,
  isAbsoluteLocalPath,
  isPathInsideRoot,
  opaqueRepoId,
  resolveInsideRoot,
  summarizePatchFiles,
} from "../targets.js";
import { createApprovalCards } from "./ApprovalCard.js";
import { createDiffWorkspace } from "./DiffWorkspace.js";
import { createIcons } from "./icons.js";

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });
const MAX_PATCH_CACHE_ENTRIES = 64;
const MAX_PATCH_CACHE_BYTES = 4 * 1024 * 1024;
const MAX_CONCURRENT_PATCHES = 3;

/** Only commit-to-commit SHA ranges (branch/range) are immutable and safe to cache across file switches. */
export function isImmutableComparison(comparison) {
  return (
    comparison?.refArgs?.length === 1 &&
    /^[0-9a-f]{40,64}\.\.\.?[0-9a-f]{40,64}$/i.test(comparison.refArgs[0])
  );
}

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

export function createDiffPanel(React, deps) {
  const h = React.createElement;
  const icons = createIcons(React);
  const DiffWorkspace = createDiffWorkspace(React, deps);
  const { ApprovalCard, UnresolvedRefCard } = createApprovalCards(React);

  /** Handles in-memory chat patches and local `.diff`/`.patch` files without Git state. */
  function StaticDiffPanel({ target, parsed, conversation, host, git }) {
    const { ctx, settingsStore, composerBridge, chatDiffStore, repoRegistry } = deps;
    const settings = React.useSyncExternalStore(
      settingsStore.subscribe,
      settingsStore.snapshot,
      settingsStore.snapshot,
    );
    const isChatDiff = parsed.kind === "chat-diff";
    const isAbs = !isChatDiff && isAbsoluteLocalPath(parsed.path);
    const explicitRef = !isChatDiff ? parsed.ref || "" : "";

    const initialRootRef = React.useRef(null);
    if (initialRootRef.current === null) {
      initialRootRef.current = (!isChatDiff && ((explicitRef && repoRegistry.lookup(explicitRef)) || parsed.root)) || "";
    }

    const [roots, setRoots] = React.useState([]);
    const [userSelectedRoot, setUserSelectedRoot] = React.useState("");
    const [resolvedRoot, setResolvedRoot] = React.useState(initialRootRef.current);
    const [state, setState] = React.useState({
      kind: "loading",
      files: [],
      label: isChatDiff ? "Shared chat patch" : baseName(parsed.path),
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
        if (isChatDiff) {
          const entry = chatDiffStore.get(parsed.id);
          if (!entry) {
            throw new Error(
              "This chat diff is no longer in memory. Click the diff button on the message again.",
            );
          }
          const summary = summarizePatchFiles(entry.patch);
          if (cancelled) return;
          setState({
            kind: "ready",
            files: summary,
            label: entry.label || "Shared chat patch",
            approvalRoot: "",
            approvalDetail: "",
            error: "",
          });
          setActiveFile((prev) => (summary.some((f) => f.path === prev) ? prev : summary[0]?.path || ""));
          return;
        }

        const folders = await getWorkspaceFolders(ctx, conversation.channelId, settings.extraRoots);
        let activeRoot = userSelectedRoot || initialRootRef.current;
        let candidateRoots = [];

        if (isAbs) {
          const canonical = await canonicalizeRoots(host, folders);
          if (cancelled) return;
          candidateRoots = canonical.map((dir) => ({ dir, label: baseName(dir) }));
          setRoots(candidateRoots);
        } else {
          const discovered = await discoverWorkspaceRoots({
            host,
            git,
            folders,
            approvedRoots: settings.approvedRoots,
            extraRoots: settings.extraRoots,
            initialRoot: activeRoot,
            requestedRef: explicitRef,
            discoverWorktrees,
            repoRegistry,
          });
          if (cancelled) return;
          candidateRoots = discovered.roots;
          setRoots(discovered.roots);
          if (explicitRef) {
            if (userSelectedRoot) {
              activeRoot = userSelectedRoot;
            } else if (discovered.matchedRefDir) {
              activeRoot = discovered.matchedRefDir;
            } else if (!activeRoot) {
              setResolvedRoot("");
              setState((prev) => ({ ...prev, kind: "unresolved-ref", files: [] }));
              return;
            }
          } else if (!activeRoot && discovered.roots.length > 0) {
            activeRoot = discovered.roots[0].dir;
          }
          setResolvedRoot(activeRoot);
        }

        const res = await readApprovedLocalFile({
          host,
          git,
          rawPath: parsed.path,
          activeRoot,
          roots: candidateRoots,
          approvedRoots: settings.approvedRoots,
          extraRoots: settings.extraRoots,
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
          setResolvedRoot(activeRoot || res.approvalRoot);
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
      isChatDiff,
      isAbs,
      explicitRef,
      parsed.id,
      parsed.path,
      userSelectedRoot,
      conversation.channelId,
      host,
      git,
      settings.approvedRoots,
      settings.extraRoots,
      chatDiffStore,
      repoRegistry,
    ]);

    React.useEffect(() => {
      if (!isChatDiff && !isAbs && resolvedRoot && state.kind === "ready") {
        repoRegistry.refFor(resolvedRoot);
      }
    }, [isChatDiff, isAbs, resolvedRoot, state.kind, repoRegistry]);

    const patchesByPath = React.useMemo(() => {
      const map = new Map();
      for (const f of state.files) {
        map.set(
          f.path,
          f.binary
            ? { kind: "binary", patch: "", error: "" }
            : { kind: "ready", patch: f.patch || "", error: "" },
        );
      }
      return map;
    }, [state.files]);

    const shareableLink = React.useMemo(() => {
      if (isChatDiff) return target;
      if (!parsed.path || isAbs) return "";
      const ref = resolvedRoot ? opaqueRepoId(resolvedRoot) : parsed.ref || undefined;
      return buildFileTarget({ path: parsed.path, ref });
    }, [isChatDiff, isAbs, parsed.path, parsed.ref, resolvedRoot, target]);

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
              message:
                "Chat links never grant disk access automatically. Approve this folder once to view diff files inside it:",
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
        !isChatDiff && state.kind === "ready" && state.resolvedPath && host?.spawn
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
      defaultDiffStyle: settings.defaultDiffStyle,
      onOpenFile: null,
      actionError: systemOpenError,
      conversation,
      composerBridge,
      host,
    });
  }

  /** Handles live Git worktree comparisons using Daneel's pinned `comparison` lifecycle + immutable patch cache. */
  function GitDiffPanel({ target, parsed, conversation, host, git, open }) {
    const { ctx, settingsStore, composerBridge, repoRegistry } = deps;
    const settings = React.useSyncExternalStore(
      settingsStore.subscribe,
      settingsStore.snapshot,
      settingsStore.snapshot,
    );

    const explicitRef = parsed.ref || "";
    const rawRepoParam = parsed.repo || "";
    const filterKey = (parsed.files || []).join("\0");

    // Snapshot initial registry lookup once so remembering a newly matched ref doesn't re-run discovery.
    const initialRepoRef = React.useRef(null);
    if (initialRepoRef.current === null) {
      const fromRef = explicitRef ? repoRegistry.lookup(explicitRef) || "" : "";
      initialRepoRef.current = fromRef || (isAbsoluteLocalPath(rawRepoParam) ? rawRepoParam : "");
    }
    const initialRepo = initialRepoRef.current;

    const patchCacheRef = React.useRef(null);
    if (!patchCacheRef.current) {
      patchCacheRef.current = createByteLruCache({
        maxEntries: MAX_PATCH_CACHE_ENTRIES,
        maxTotalBytes: MAX_PATCH_CACHE_BYTES,
      });
    }

    const [worktrees, setWorktrees] = React.useState([]);
    const [discovering, setDiscovering] = React.useState(true);
    const [selectedRepo, setSelectedRepo] = React.useState(initialRepo);
    const userPickedRepoRef = React.useRef(false);
    const [unresolvedRef, setUnresolvedRef] = React.useState(false);
    const [mode, setMode] = React.useState(parsed.mode || (parsed.base ? "branch" : "working"));
    const [baseRef, setBaseRef] = React.useState(parsed.base || "");
    const [headRef, setHeadRef] = React.useState(parsed.head || "HEAD");
    const [refs, setRefs] = React.useState([]);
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

    const mountedRef = React.useRef(true);
    const runtimeRef = React.useRef({ git, host });
    runtimeRef.current = { git, host };
    const comparisonRef = React.useRef(null);
    const patchQueueRef = React.useRef([]);
    const inFlightPathsRef = React.useRef(new Set());
    const loadedPathsRef = React.useRef(new Set());
    const activeFetchesRef = React.useRef(0);

    React.useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        patchQueueRef.current = [];
        inFlightPathsRef.current.clear();
        loadedPathsRef.current.clear();
      };
    }, []);

    React.useEffect(() => {
      setSystemOpenError("");
    }, [selectedRepo, activeFile, mode]);

    const selectRepoExplicitly = React.useCallback((dir) => {
      userPickedRepoRef.current = true;
      setSelectedRepo((prev) => {
        if (prev !== dir) {
          setBaseRef("");
          setHeadRef("HEAD");
          setRefs([]);
        }
        return dir;
      });
      setUnresolvedRef(false);
    }, []);

    // 1. Discover worktrees inside approved workspace folders + preserve unapproved roots; re-runs on Refresh.
    React.useEffect(() => {
      let cancelled = false;
      setDiscovering(true);
      (async () => {
        const folders = await getWorkspaceFolders(ctx, conversation.channelId, settings.extraRoots);
        const discovered = await discoverWorkspaceRoots({
          host,
          git,
          folders,
          approvedRoots: settings.approvedRoots,
          extraRoots: settings.extraRoots,
          initialRoot: initialRepo,
          requestedRef: explicitRef,
          discoverWorktrees,
          repoRegistry,
        });
        if (cancelled) return;

        // Keep all discovered worktrees AND any unapproved workspace folders (deduped by canonical dir).
        const mergedMap = new Map();
        for (const wt of discovered.worktrees) mergedMap.set(wt.dir, wt);
        for (const root of discovered.roots) {
          if (!mergedMap.has(root.dir)) mergedMap.set(root.dir, root);
        }
        const mergedWts = [...mergedMap.values()];
        setWorktrees(mergedWts);
        if (mergedWts.length > 0) {
          repoRegistry.rememberMany(mergedWts.map((wt) => wt.dir));
        }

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
          setSelectedRepo((prev) => prev || mergedWts[0]?.dir || "");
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
      explicitRef,
      rawRepoParam,
      initialRepo,
      refreshTick,
      host,
      git,
      settings.approvedRoots,
      settings.extraRoots,
      repoRegistry,
    ]);

    const needsApproval = listState.kind === "needs-approval";

    // 2. Load git refs ONLY when mode displays ref pickers ("branch" or "range") and repo is approved.
    //    Never overwrite explicit link endpoints (SHAs, tags, or refs outside the 60-item menu);
    //    user-initiated checkout switches reset baseRef/headRef in selectRepoExplicitly.
    React.useEffect(() => {
      if (!git || !selectedRepo || (mode !== "branch" && mode !== "range")) {
        setRefs([]);
        return;
      }
      if (needsApproval) return;
      let cancelled = false;
      checkRootApproval({
        host,
        candidateDir: selectedRepo,
        approvedRoots: settings.approvedRoots,
        extraRoots: settings.extraRoots,
      })
        .then((res) => (res.approved ? listRefs(git, res.canonical) : []))
        .then((found) => {
          if (cancelled) return;
          setRefs(found);
          if (mode === "range" && found.length > 0) {
            setBaseRef((prev) => prev || found[0]);
          }
        })
        .catch(() => {
          if (!cancelled) setRefs([]);
        });
      return () => {
        cancelled = true;
      };
    }, [git, host, selectedRepo, mode, needsApproval, refreshTick, settings.approvedRoots, settings.extraRoots]);

    // 3. Load changed file list and pin the exact resolved `comparison` atomically.
    React.useEffect(() => {
      if (discovering) return;
      if (unresolvedRef && !selectedRepo) {
        setListState({
          kind: "unresolved-ref",
          files: [],
          label: "",
          comparison: null,
          approvalRoot: "",
          error: "",
        });
        return;
      }

      let cancelled = false;
      comparisonRef.current = null;
      patchQueueRef.current = [];
      inFlightPathsRef.current.clear();
      loadedPathsRef.current.clear();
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
        const approval = await checkRootApproval({
          host,
          candidateDir: selectedRepo,
          approvedRoots: settings.approvedRoots,
          extraRoots: settings.extraRoots,
        });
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
          filterFiles: parsed.files || [],
        });
        if (cancelled) return;
        comparisonRef.current = result.comparison;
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
        comparisonRef.current = null;
        patchQueueRef.current = [];
        inFlightPathsRef.current.clear();
        loadedPathsRef.current.clear();
      };
    }, [
      discovering,
      unresolvedRef,
      selectedRepo,
      mode,
      baseRef,
      headRef,
      filterKey,
      refreshTick,
      host,
      git,
      settings.approvedRoots,
      settings.extraRoots,
      repoRegistry,
    ]);

    const currentFile = listState.files.find((f) => f.path === activeFile) || listState.files[0];

    // 4. Load patches on demand per expanded file with bounded concurrency, caching ONLY immutable SHA ranges
    //    and binding writes to the exact `comparison` instance so refreshes never leak stale diffs.
    const pumpPatchQueue = React.useCallback(() => {
      const { git: activeGit, host: activeHost } = runtimeRef.current;
      if (!activeGit) return;
      while (activeFetchesRef.current < MAX_CONCURRENT_PATCHES && patchQueueRef.current.length > 0) {
        const job = patchQueueRef.current.shift();
        if (!mountedRef.current || comparisonRef.current !== job.comparison) continue;
        activeFetchesRef.current++;
        const jobCacheable = isImmutableComparison(job.comparison);
        const jobCacheKey = jobCacheable
          ? `${job.comparison.dir}|${job.comparison.refArgs[0]}|${job.file.path}`
          : "";
        loadFilePatch(activeGit, activeHost, job.comparison, job.file, { full: Boolean(job.full) })
          .then((res) => {
            if (!mountedRef.current || comparisonRef.current !== job.comparison) return;
            const nextState = res.binary
              ? { kind: "binary", patch: "", error: "" }
              : res.truncated
                ? {
                    kind: "truncated",
                    patch: res.patch || "",
                    limitBytes: res.limitBytes,
                    full: Boolean(res.full),
                    error: "",
                  }
                : { kind: "ready", patch: res.patch || "", error: "" };
            if (jobCacheable && !res.truncated) {
              patchCacheRef.current.put(jobCacheKey, nextState);
            }
            inFlightPathsRef.current.delete(job.file.path);
            loadedPathsRef.current.add(job.file.path);
            setPatchesByPath((prev) => {
              const next = new Map(prev);
              next.set(job.file.path, nextState);
              return next;
            });
          })
          .catch((err) => {
            if (!mountedRef.current || comparisonRef.current !== job.comparison) return;
            inFlightPathsRef.current.delete(job.file.path);
            loadedPathsRef.current.add(job.file.path);
            setPatchesByPath((prev) => {
              const next = new Map(prev);
              next.set(job.file.path, {
                kind: "error",
                patch: "",
                error: err instanceof Error ? err.message : String(err),
              });
              return next;
            });
          })
          .finally(() => {
            activeFetchesRef.current--;
            if (mountedRef.current) pumpPatchQueue();
          });
      }
    }, []);

    const cancelPatches = React.useCallback((paths) => {
      if (!paths || paths.length === 0) return;
      const drop = new Set(paths);
      const removed = [];
      patchQueueRef.current = patchQueueRef.current.filter((job) => {
        if (!drop.has(job.file.path)) return true;
        inFlightPathsRef.current.delete(job.file.path);
        removed.push(job.file.path);
        return false;
      });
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

    const requestPatch = React.useCallback(
      (file, { force = false, priority = false, full = false } = {}) => {
        const comparison = comparisonRef.current;
        if (!comparison || !runtimeRef.current.git || !file?.path || file.binary) return;

        if (inFlightPathsRef.current.has(file.path)) {
          if (priority) {
            const idx = patchQueueRef.current.findIndex(
              (job) => job.file.path === file.path && job.comparison === comparison,
            );
            if (idx > 0) {
              const [job] = patchQueueRef.current.splice(idx, 1);
              if (full) job.full = true;
              patchQueueRef.current.unshift(job);
            }
          }
          return;
        }
        if (!force && loadedPathsRef.current.has(file.path)) return;

        const cacheable = isImmutableComparison(comparison);
        const cacheKey = cacheable ? `${comparison.dir}|${comparison.refArgs[0]}|${file.path}` : "";
        if (!force && cacheable) {
          const cached = patchCacheRef.current.get(cacheKey);
          if (cached) {
            loadedPathsRef.current.add(file.path);
            setPatchesByPath((prev) => {
              const next = new Map(prev);
              next.set(file.path, cached);
              return next;
            });
            return;
          }
        }

        inFlightPathsRef.current.add(file.path);
        loadedPathsRef.current.delete(file.path);
        setPatchesByPath((prev) => {
          const next = new Map(prev);
          next.set(file.path, { kind: "loading", patch: "", error: "" });
          return next;
        });

        const job = { file, comparison, full: Boolean(full) };
        if (priority) patchQueueRef.current.unshift(job);
        else patchQueueRef.current.push(job);
        pumpPatchQueue();
      },
      [pumpPatchQueue],
    );

    const canonicalDir = listState.comparison?.dir || selectedRepo;

    const linkForFile = React.useCallback(
      (filePath) => {
        if (!canonicalDir) return target;
        const includeHead = mode === "range" || (mode === "branch" && headRef && headRef !== "HEAD");
        return buildDiffTarget({
          ref: opaqueRepoId(canonicalDir),
          mode,
          base: mode === "branch" || mode === "range" ? baseRef || undefined : undefined,
          head: includeHead ? headRef || undefined : undefined,
          file: filePath || undefined,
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
              const safeJoined = resolveInsideRoot(comparisonDir, file.path);
              if (!safeJoined) {
                setSystemOpenError(`Blocked path outside approved root: ${file.path}`);
                return;
              }
              const canonicalParent = host.resolveDirectory
                ? await host.resolveDirectory(dirName(safeJoined), { create: false }).catch(() => "")
                : dirName(safeJoined);
              if (!canonicalParent || !isPathInsideRoot(canonicalParent, comparisonDir)) {
                setSystemOpenError(`File is not present on disk inside this checkout: ${file.path}`);
                return;
              }
              const finalPath = `${canonicalParent}/${baseName(safeJoined)}`;
              const res = await openInSystemApp(host, finalPath, { git });
              if (!res.ok) setSystemOpenError(res.error || "Could not open file in system app.");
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
          ? h("option", { value: "" }, discovering ? "Discovering worktrees…" : "No git worktrees in channel")
          : [
              !selectedRepo ? h("option", { key: "__pick", value: "" }, "Select worktree…") : null,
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
          onClick: () => setRefreshTick((n) => n + 1),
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
              message:
                "Chat links never grant disk or Git access automatically. Approve this folder once to view diffs inside it:",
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
                  "No git repositories found in this channel’s workspace Canvas. Add repo paths to the channel Canvas or under Settings → Plugins → Willem Viewer.",
                )
              : null;

    return h(DiffWorkspace, {
      headerControls,
      shareableLink,
      linkForFile,
      commentScope: `${selectedRepo || target}|${mode}|${baseRef}|${headRef}|${filterKey}`,
      compareLabel: listState.label,
      files: listState.files,
      activeFile,
      onSelectFile: setActiveFile,
      initialScrollFile: parsed.file,
      loadingFiles: discovering || listState.kind === "loading",
      bodyOverride,
      patchesByPath,
      onRequestPatch: requestPatch,
      onCancelPatches: cancelPatches,
      defaultDiffStyle: settings.defaultDiffStyle,
      onOpenFile: handleOpenFile,
      onOpenSystem: handleOpenSystem,
      actionError: systemOpenError,
      conversation,
      composerBridge,
      host,
    });
  }

  return function DiffPanel(props) {
    if (props.parsed?.kind === "chat-diff" || props.parsed?.kind === "diff-file") {
      return h(StaticDiffPanel, props);
    }
    return h(GitDiffPanel, props);
  };
}
