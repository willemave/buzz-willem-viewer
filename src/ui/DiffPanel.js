import {
  discoverWorktrees,
  getWorkspaceFolders,
  listDiffFiles,
  listRefs,
  loadFilePatch,
} from "../git.js";
import {
  checkRootApproval,
  discoverWorkspaceRoots,
  readApprovedLocalFile,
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

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });
const MAX_PATCH_CACHE_ENTRIES = 24;
const MAX_PATCH_CACHE_BYTES = 4 * 1024 * 1024;

function createPatchCache() {
  const map = new Map();
  let totalBytes = 0;

  const sizeOf = (entry) => (typeof entry?.patch === "string" ? entry.patch.length * 2 : 0);

  return {
    get(key) {
      if (!map.has(key)) return undefined;
      const val = map.get(key);
      map.delete(key);
      map.set(key, val);
      return val;
    },
    set(key, val) {
      if (map.has(key)) {
        totalBytes -= sizeOf(map.get(key));
        map.delete(key);
      }
      map.set(key, val);
      totalBytes += sizeOf(val);
      while (map.size > MAX_PATCH_CACHE_ENTRIES || (map.size > 1 && totalBytes > MAX_PATCH_CACHE_BYTES)) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        totalBytes -= sizeOf(map.get(oldest));
        map.delete(oldest);
      }
    },
    clear() {
      map.clear();
      totalBytes = 0;
    },
  };
}

export function createDiffPanel(React, deps) {
  const h = React.createElement;
  const DiffWorkspace = createDiffWorkspace(React, deps);
  const { ApprovalCard, UnresolvedRefCard } = createApprovalCards(React);

  /** Handles in-memory chat patches and local `.diff`/`.patch` files without Git state. */
  function StaticDiffPanel({ target, parsed, conversation, git }) {
    const { ctx, settingsStore, composerBridge, chatDiffStore, repoRegistry } = deps;
    const settings = React.useSyncExternalStore(
      settingsStore.subscribe,
      settingsStore.snapshot,
      settingsStore.snapshot,
    );
    const isChatDiff = parsed.kind === "chat-diff";
    const isAbs = !isChatDiff && isAbsoluteLocalPath(parsed.path);
    const explicitRef = !isChatDiff ? parsed.ref || "" : "";

    const [roots, setRoots] = React.useState([]);
    const [selectedRoot, setSelectedRoot] = React.useState(
      () => (explicitRef && repoRegistry.lookup(explicitRef)) || parsed.root || "",
    );
    const [unresolvedRef, setUnresolvedRef] = React.useState(false);
    const [state, setState] = React.useState({
      kind: "loading",
      files: [],
      label: isChatDiff ? "Shared chat patch" : baseName(parsed.path),
      approvalRoot: "",
      approvalDetail: "",
      error: "",
    });
    const [activeFile, setActiveFile] = React.useState("");

    React.useEffect(() => {
      let cancelled = false;
      setState((prev) => ({ ...prev, kind: "loading", error: "", approvalRoot: "" }));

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
        let activeRoot = selectedRoot;
        let candidateRoots = folders.map((dir) => ({ dir, label: baseName(dir) }));

        if (!isAbs) {
          const discovered = await discoverWorkspaceRoots({
            host: ctx.host,
            git,
            folders,
            approvedRoots: settings.approvedRoots,
            extraRoots: settings.extraRoots,
            initialRoot: selectedRoot,
            requestedRef: explicitRef,
            discoverWorktrees,
            repoRegistry,
          });
          if (cancelled) return;
          candidateRoots = discovered.roots;
          setRoots(discovered.roots);
          if (explicitRef) {
            if (discovered.matchedRefDir) {
              activeRoot = discovered.matchedRefDir;
              setSelectedRoot(activeRoot);
              setUnresolvedRef(false);
            } else if (!activeRoot) {
              setUnresolvedRef(true);
              setState((prev) => ({ ...prev, kind: "unresolved-ref", files: [] }));
              return;
            }
          } else if (!activeRoot && discovered.roots.length > 0) {
            activeRoot = discovered.roots[0].dir;
            setSelectedRoot(activeRoot);
          }
        }

        const res = await readApprovedLocalFile({
          host: ctx.host,
          git,
          rawPath: parsed.path,
          activeRoot,
          roots: candidateRoots,
          approvedRoots: settings.approvedRoots,
          extraRoots: settings.extraRoots,
        });
        if (cancelled) return;
        if (res.status === "needs-approval") {
          setState((prev) => ({
            ...prev,
            kind: "needs-approval",
            files: [],
            approvalRoot: res.approvalRoot,
            approvalDetail: res.path,
          }));
          return;
        }
        const text = UTF8_DECODER.decode(res.bytes);
        const summary = summarizePatchFiles(text);
        setState({
          kind: "ready",
          files: summary,
          label: baseName(parsed.path),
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
      selectedRoot,
      conversation.channelId,
      git,
      settings.approvedRoots,
      settings.extraRoots,
      chatDiffStore,
      repoRegistry,
    ]);

    const currentFile = state.files.find((f) => f.path === activeFile) || state.files[0];
    const patchState = !currentFile
      ? { kind: "idle", patch: "" }
      : currentFile.binary
        ? { kind: "binary", patch: "" }
        : { kind: "ready", patch: currentFile.patch || "" };

    const shareableLink = React.useMemo(() => {
      if (isChatDiff) return target;
      if (!parsed.path || isAbs) return "";
      const ref = selectedRoot ? opaqueRepoId(selectedRoot) : parsed.ref || undefined;
      return buildFileTarget({ path: parsed.path, ref });
    }, [isChatDiff, isAbs, parsed.path, parsed.ref, selectedRoot, target]);

    const bodyOverride =
      state.kind === "unresolved-ref" || (unresolvedRef && !selectedRoot)
        ? h(UnresolvedRefCard, {
            refId: explicitRef,
            targetPath: parsed.path,
            roots,
            onSelectRoot: (dir) => {
              setSelectedRoot(dir);
              setUnresolvedRef(false);
            },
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
      headerControls: h("span", { className: "bwv-title bwv-grow" }, state.label || "Diff"),
      shareableLink,
      compareLabel: state.label,
      files: state.files,
      activeFile,
      onSelectFile: setActiveFile,
      loadingFiles: state.kind === "loading",
      bodyOverride,
      patchState,
      defaultDiffStyle: settings.defaultDiffStyle,
      onOpenFile: null,
      conversation,
      composerBridge,
      host: ctx.host,
    });
  }

  /** Handles live Git worktree comparisons using Daneel's pinned `comparison` lifecycle + patch cache. */
  function GitDiffPanel({ target, parsed, conversation, git, open }) {
    const { ctx, settingsStore, composerBridge, repoRegistry } = deps;
    const settings = React.useSyncExternalStore(
      settingsStore.subscribe,
      settingsStore.snapshot,
      settingsStore.snapshot,
    );

    const explicitRef = parsed.ref || "";
    const requestedRepo = (explicitRef && repoRegistry.lookup(explicitRef)) || parsed.repo || "";
    const filterKey = (parsed.files || []).join("\0");

    const patchCacheRef = React.useRef(null);
    if (!patchCacheRef.current) patchCacheRef.current = createPatchCache();

    const [worktrees, setWorktrees] = React.useState([]);
    const [discovering, setDiscovering] = React.useState(true);
    const [selectedRepo, setSelectedRepo] = React.useState(requestedRepo);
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
    const [patchState, setPatchState] = React.useState({ kind: "idle", patch: "", error: "" });

    // 1. Discover worktrees inside approved workspace folders once per channel / settings change.
    React.useEffect(() => {
      let cancelled = false;
      setDiscovering(true);
      (async () => {
        const folders = await getWorkspaceFolders(ctx, conversation.channelId, settings.extraRoots);
        const discovered = await discoverWorkspaceRoots({
          host: ctx.host,
          git,
          folders,
          approvedRoots: settings.approvedRoots,
          extraRoots: settings.extraRoots,
          initialRoot: requestedRepo,
          requestedRef: explicitRef,
          discoverWorktrees,
          repoRegistry,
        });
        if (cancelled) return;

        const mergedWts = discovered.worktrees.length > 0 ? discovered.worktrees : discovered.roots;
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
            setSelectedRepo(matched);
            setUnresolvedRef(false);
          } else if (!userPickedRepoRef.current) {
            setUnresolvedRef(true);
          }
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
      requestedRepo,
      git,
      settings.approvedRoots,
      settings.extraRoots,
      repoRegistry,
    ]);

    const needsApproval = listState.kind === "needs-approval";

    // 2. Load git refs ONLY when mode actually displays ref pickers ("branch" or "range") and repo is approved.
    React.useEffect(() => {
      if (!git || !selectedRepo || (mode !== "branch" && mode !== "range")) {
        setRefs([]);
        return;
      }
      if (needsApproval) return;
      let cancelled = false;
      checkRootApproval({
        host: ctx.host,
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
    }, [git, selectedRepo, mode, needsApproval, settings.approvedRoots, settings.extraRoots]);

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
      patchCacheRef.current.clear();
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
          host: ctx.host,
          candidateDir: selectedRepo,
          approvedRoots: settings.approvedRoots,
          extraRoots: settings.extraRoots,
        });
        if (cancelled) return;
        if (!approval.approved) {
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
          head: mode === "range" ? headRef || "HEAD" : undefined,
          filterFiles: parsed.files || [],
        });
        if (cancelled) return;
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
      git,
      settings.approvedRoots,
      settings.extraRoots,
      repoRegistry,
    ]);

    const currentFile = listState.files.find((f) => f.path === activeFile) || listState.files[0];

    // 4. Load active file's patch from the pinned `comparison`, with bounded LRU caching.
    React.useEffect(() => {
      if (listState.kind !== "ready" || !currentFile || !git || !listState.comparison) {
        setPatchState({ kind: "idle", patch: "", error: "" });
        return;
      }
      const cacheKey = `${listState.comparison.dir}|${listState.comparison.refArgs.join("\0")}|${currentFile.path}`;
      const cached = patchCacheRef.current.get(cacheKey);
      if (cached) {
        setPatchState(cached);
        return;
      }

      let cancelled = false;
      setPatchState({ kind: "loading", patch: "", error: "" });
      loadFilePatch(git, ctx.host, listState.comparison, currentFile)
        .then((res) => {
          if (cancelled) return;
          const next = res.binary
            ? { kind: "binary", patch: "", error: "" }
            : res.truncated
              ? { kind: "truncated", patch: res.patch || "", error: "" }
              : { kind: "ready", patch: res.patch || "", error: "" };
          patchCacheRef.current.set(cacheKey, next);
          setPatchState(next);
        })
        .catch((err) => {
          if (!cancelled) {
            setPatchState({
              kind: "error",
              patch: "",
              error: err instanceof Error ? err.message : String(err),
            });
          }
        });

      return () => {
        cancelled = true;
      };
    }, [listState, currentFile, git]);

    const shareableLink = React.useMemo(() => {
      const canonicalDir = listState.comparison?.dir || selectedRepo;
      if (!canonicalDir) return target;
      return buildDiffTarget({
        ref: opaqueRepoId(canonicalDir),
        mode,
        base: mode === "branch" || mode === "range" ? baseRef || undefined : undefined,
        head: mode === "range" ? headRef || undefined : undefined,
        file: currentFile?.path,
      });
    }, [listState.comparison?.dir, selectedRepo, mode, baseRef, headRef, currentFile?.path, target]);

    const handleOpenFile =
      listState.comparison && open
        ? (file) => {
            const ref = repoRegistry.refFor(listState.comparison.dir);
            open(buildFileTarget({ path: file.path, ref }));
          }
        : null;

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
          onChange: (e) => {
            userPickedRepoRef.current = true;
            setSelectedRepo(e.target.value);
            setUnresolvedRef(false);
          },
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
            onSelectRoot: (dir) => {
              userPickedRepoRef.current = true;
              setSelectedRepo(dir);
              setUnresolvedRef(false);
            },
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
      compareLabel: listState.label,
      files: listState.files,
      activeFile,
      onSelectFile: setActiveFile,
      loadingFiles: discovering || listState.kind === "loading",
      bodyOverride,
      patchState,
      defaultDiffStyle: settings.defaultDiffStyle,
      onOpenFile: handleOpenFile,
      conversation,
      composerBridge,
      host: ctx.host,
    });
  }

  return function DiffPanel(props) {
    if (props.parsed?.kind === "chat-diff" || props.parsed?.kind === "diff-file") {
      return h(StaticDiffPanel, props);
    }
    return h(GitDiffPanel, props);
  };
}
