import {
  discoverWorktrees,
  getWorkspaceFolders,
  listDiffFiles,
  listRefs,
  loadFilePatch,
} from "../git.js";
import { createPierreDiffView } from "../pierre.js";
import { canonicalizeRoots, checkRootApproval, readApprovedLocalFile } from "../safe-fs.js";
import {
  baseName,
  buildDiffTarget,
  buildFileTarget,
  isAbsoluteLocalPath,
  isPathInsideRoot,
  opaqueRepoId,
  summarizePatchFiles,
} from "../targets.js";

const SPLIT_BREAKPOINT_PX = 760;
const RAIL_BREAKPOINT_PX = 880;

const STATUS_LETTER = {
  added: "A",
  deleted: "D",
  renamed: "R",
  copied: "C",
  modified: "M",
};

export function createDiffPanel(React, deps) {
  const h = React.createElement;
  const PierreDiffView = createPierreDiffView(React);
  const { CommentStrip } = deps;

  return function DiffPanel({ target, parsed, context, channelContext, activeScope, open }) {
    const { ctx, git, settingsStore, composerBridge, chatDiffStore, repoRegistry } = deps;
    const settings = React.useSyncExternalStore(
      settingsStore.subscribe,
      settingsStore.snapshot,
      settingsStore.snapshot,
    );

    const requestedRepo = parsed?.ref ? repoRegistry.lookup(parsed.ref) || "" : parsed?.repo || "";

    const panelRef = React.useRef(null);
    const [paneWidth, setPaneWidth] = React.useState(520);
    const [styleOverride, setStyleOverride] = React.useState(null);
    const [drawerOpen, setDrawerOpen] = React.useState(false);
    const [treeQuery, setTreeQuery] = React.useState("");

    const [worktrees, setWorktrees] = React.useState([]);
    const [selectedRepo, setSelectedRepo] = React.useState(requestedRepo);
    const [mode, setMode] = React.useState(
      parsed?.mode || (parsed?.base ? "branch" : "working"),
    );
    const [baseRef, setBaseRef] = React.useState(parsed?.base || "");
    const [headRef, setHeadRef] = React.useState(parsed?.head || "HEAD");
    const [refs, setRefs] = React.useState([]);
    const [refreshTick, setRefreshTick] = React.useState(0);

    const [files, setFiles] = React.useState([]);
    // Tracks the exact approved canonical repo that produced `files` so patch loading
    // never runs with a stale file list against a newly selected unapproved repo.
    const [approvedListRepo, setApprovedListRepo] = React.useState("");
    const [compareLabel, setCompareLabel] = React.useState("");
    const [activeFile, setActiveFile] = React.useState(parsed?.file || "");
    const [loadingFiles, setLoadingFiles] = React.useState(true);
    const [listError, setListError] = React.useState(null);

    const [patchText, setPatchText] = React.useState("");
    const [patchBinary, setPatchBinary] = React.useState(false);
    const [patchTruncated, setPatchTruncated] = React.useState(false);
    const [patchLoading, setPatchLoading] = React.useState(false);
    const [patchError, setPatchError] = React.useState(null);
    const [pendingApproval, setPendingApproval] = React.useState(null);

    const [commentCtx, setCommentCtx] = React.useState({
      filePath: "",
      lineRange: "",
      quote: "",
      signal: 0,
    });
    const [copiedLink, setCopiedLink] = React.useState(false);

    const isChatDiff = parsed?.kind === "chat-diff";
    const isDiffFile = parsed?.kind === "diff-file";
    const filterKey = (parsed?.files || []).join(",");

    React.useEffect(() => {
      const el = panelRef.current;
      if (!el || typeof ResizeObserver === "undefined") return;
      const obs = new ResizeObserver((entries) => {
        const width = entries[0]?.contentRect?.width;
        if (width && width > 0) setPaneWidth(Math.round(width));
      });
      obs.observe(el);
      return () => obs.disconnect();
    }, []);

    const effectiveDiffStyle =
      styleOverride ||
      (settings.defaultDiffStyle === "auto"
        ? paneWidth >= SPLIT_BREAKPOINT_PX
          ? "split"
          : "unified"
        : settings.defaultDiffStyle);

    const dockRail = paneWidth >= RAIL_BREAKPOINT_PX;

    // Discover worktrees ONLY inside already-approved folders (never spawn git before approval).
    React.useEffect(() => {
      if (isChatDiff || isDiffFile || !git) return;
      let cancelled = false;

      (async () => {
        const channelId = context?.channelId || channelContext?.channelId;
        const folders = await getWorkspaceFolders(ctx, channelId, settings.extraRoots);
        const approved = await canonicalizeRoots(ctx.host, [
          ...(settings.approvedRoots || []),
          ...(settings.extraRoots || []),
        ]);

        const approvedFolders = [];
        let firstUnapproved = "";
        for (const folder of folders) {
          const canonical = ctx.host?.resolveDirectory
            ? await ctx.host.resolveDirectory(folder, { create: false }).catch(() => "")
            : folder;
          if (!canonical) continue;
          if (approved.some((root) => isPathInsideRoot(canonical, root))) {
            approvedFolders.push(canonical);
          } else if (!firstUnapproved) {
            firstUnapproved = canonical;
          }
        }

        const discovered =
          approvedFolders.length > 0 ? await discoverWorktrees(git, approvedFolders) : [];
        if (cancelled) return;
        for (const wt of discovered) repoRegistry.remember(opaqueRepoId(wt.dir), wt.dir);
        setWorktrees(discovered);
        setSelectedRepo((prev) => {
          if (parsed?.ref) {
            const byRef = discovered.find((w) => opaqueRepoId(w.dir) === parsed.ref);
            if (byRef) return byRef.dir;
            if (requestedRepo) return requestedRepo;
          }
          if (requestedRepo) {
            const matched = discovered.find(
              (w) => w.dir === requestedRepo || w.name === requestedRepo || w.branch === requestedRepo,
            );
            return matched ? matched.dir : requestedRepo;
          }
          if (prev && discovered.some((w) => w.dir === prev)) return prev;
          return discovered[0]?.dir || firstUnapproved || "";
        });
      })().catch(() => {
        if (!cancelled) setWorktrees([]);
      });

      return () => {
        cancelled = true;
      };
    }, [
      isChatDiff,
      isDiffFile,
      context?.channelId,
      channelContext?.channelId,
      parsed?.ref,
      requestedRepo,
      settings.approvedRoots,
      settings.extraRoots,
      refreshTick,
    ]);

    // Load git refs ONLY after selectedRepo passes folder approval.
    React.useEffect(() => {
      if (isChatDiff || isDiffFile || !git || !selectedRepo || pendingApproval) return;
      let cancelled = false;
      checkRootApproval({
        host: ctx.host,
        candidateDir: selectedRepo,
        approvedRoots: settings.approvedRoots,
        extraRoots: settings.extraRoots,
      })
        .then((res) => (res.approved ? listRefs(git, res.canonical) : []))
        .then((found) => {
          if (!cancelled) setRefs(found);
        })
        .catch(() => {
          if (!cancelled) setRefs([]);
        });
      return () => {
        cancelled = true;
      };
    }, [isChatDiff, isDiffFile, selectedRepo, pendingApproval, settings.approvedRoots, settings.extraRoots]);

    // Load file list (either chat-diff, local .diff file, or live git worktree).
    React.useEffect(() => {
      let cancelled = false;
      setLoadingFiles(true);
      setListError(null);
      setPendingApproval(null);
      setApprovedListRepo("");
      setFiles([]);

      (async () => {
        if (isChatDiff) {
          const entry = chatDiffStore.get(parsed.id);
          if (!entry) {
            throw new Error("This chat diff is no longer in memory. Click the diff button on the message again.");
          }
          const summary = summarizePatchFiles(entry.patch);
          if (cancelled) return;
          setFiles(summary);
          setCompareLabel(entry.label || "Shared chat patch");
          setActiveFile((prev) =>
            summary.some((f) => f.path === prev) ? prev : summary[0]?.path || "",
          );
          setLoadingFiles(false);
          return;
        }

        if (isDiffFile) {
          const channelId = context?.channelId || channelContext?.channelId;
          const folders = await getWorkspaceFolders(ctx, channelId, settings.extraRoots);
          const candidateRoots = folders.map((dir) => ({ dir, label: baseName(dir) }));
          const diffFileRoot = (parsed.ref ? repoRegistry.lookup(parsed.ref) : undefined) || parsed.root || folders[0];
          const res = await readApprovedLocalFile({
            host: ctx.host,
            git,
            rawPath: parsed.path,
            activeRoot: diffFileRoot,
            roots: candidateRoots,
            approvedRoots: settings.approvedRoots,
            extraRoots: settings.extraRoots,
          });
          if (cancelled) return;
          if (res.status === "needs-approval") {
            setPendingApproval({ root: res.approvalRoot, detail: res.path });
            setLoadingFiles(false);
            return;
          }
          const text = new TextDecoder("utf-8", { fatal: false }).decode(res.bytes);
          const summary = summarizePatchFiles(text);
          setFiles(summary);
          setCompareLabel(baseName(parsed.path));
          setActiveFile((prev) =>
            summary.some((f) => f.path === prev) ? prev : summary[0]?.path || "",
          );
          setLoadingFiles(false);
          return;
        }

        if (!git) {
          throw new Error("Git process access requires Buzz desktop.");
        }
        if (!selectedRepo) {
          setFiles([]);
          setCompareLabel("No workspace repository found");
          setLoadingFiles(false);
          return;
        }

        const repoCheck = await checkRootApproval({
          host: ctx.host,
          candidateDir: selectedRepo,
          approvedRoots: settings.approvedRoots,
          extraRoots: settings.extraRoots,
        });
        if (!repoCheck.approved) {
          if (!cancelled) {
            setPendingApproval({ root: repoCheck.canonical, detail: selectedRepo });
            setFiles([]);
            setLoadingFiles(false);
          }
          return;
        }

        const filterFiles = filterKey ? filterKey.split(",") : [];
        const result = await listDiffFiles(git, repoCheck.canonical, {
          mode,
          base: baseRef || undefined,
          head: headRef || "HEAD",
          filterFiles,
        });
        if (cancelled) return;
        setApprovedListRepo(repoCheck.canonical);
        setFiles(result.files);
        setCompareLabel(result.label);
        setActiveFile((prev) => {
          if (parsed?.file && result.files.some((f) => f.path === parsed.file)) return parsed.file;
          if (prev && result.files.some((f) => f.path === prev)) return prev;
          return result.files[0]?.path || "";
        });
        setLoadingFiles(false);
      })().catch((err) => {
        if (!cancelled) {
          setListError(err instanceof Error ? err.message : String(err));
          setFiles([]);
          setLoadingFiles(false);
        }
      });

      return () => {
        cancelled = true;
      };
    }, [
      isChatDiff,
      isDiffFile,
      parsed?.id,
      parsed?.path,
      parsed?.root,
      parsed?.file,
      selectedRepo,
      mode,
      baseRef,
      headRef,
      filterKey,
      refreshTick,
      context?.channelId,
      channelContext?.channelId,
      settings.approvedRoots,
      settings.extraRoots,
    ]);

    const currentIndex = Math.max(
      0,
      files.findIndex((f) => f.path === activeFile),
    );
    const currentFile = files[currentIndex];

    // Load active file's patch — strictly bound to the approved repo that produced `files`.
    React.useEffect(() => {
      if (!currentFile || pendingApproval || loadingFiles) {
        setPatchText("");
        setPatchBinary(false);
        setPatchTruncated(false);
        setPatchError(null);
        return;
      }
      if (isChatDiff || isDiffFile) {
        setPatchBinary(Boolean(currentFile.binary));
        setPatchTruncated(false);
        setPatchText(currentFile.patch || "");
        setPatchError(null);
        setPatchLoading(false);
        return;
      }
      if (!git || !approvedListRepo) return;

      let cancelled = false;
      setPatchLoading(true);
      setPatchError(null);
      setPatchTruncated(false);
      loadFilePatch(git, ctx.host, approvedListRepo, currentFile, {
        mode,
        base: baseRef || undefined,
        head: headRef || "HEAD",
      })
        .then((res) => {
          if (cancelled) return;
          setPatchBinary(Boolean(res.binary));
          setPatchTruncated(Boolean(res.truncated));
          setPatchText(res.patch || "");
          setPatchLoading(false);
        })
        .catch((err) => {
          if (!cancelled) {
            setPatchError(err instanceof Error ? err.message : String(err));
            setPatchText("");
            setPatchLoading(false);
          }
        });

      return () => {
        cancelled = true;
      };
    }, [currentFile, pendingApproval, loadingFiles, isChatDiff, isDiffFile, approvedListRepo, mode, baseRef, headRef, refreshTick]);

    const totals = React.useMemo(() => {
      let add = 0;
      let del = 0;
      for (const f of files) {
        add += f.additions || 0;
        del += f.deletions || 0;
      }
      return { add, del };
    }, [files]);

    const filteredFiles = React.useMemo(() => {
      const q = treeQuery.trim().toLowerCase();
      if (!q) return files;
      return files.filter((f) => f.path.toLowerCase().includes(q));
    }, [files, treeQuery]);

    const shareableLink = React.useMemo(() => {
      if (isChatDiff) return target;
      if (isDiffFile) {
        if (!parsed?.path || isAbsoluteLocalPath(parsed.path)) return "";
        if (parsed.ref) return buildFileTarget({ path: parsed.path, ref: parsed.ref });
        if (parsed.root) {
          const ref = opaqueRepoId(parsed.root);
          repoRegistry.remember(ref, parsed.root);
          return buildFileTarget({ path: parsed.path, ref });
        }
        return buildFileTarget({ path: parsed.path });
      }
      if (!selectedRepo) return target;
      const ref = opaqueRepoId(selectedRepo);
      repoRegistry.remember(ref, selectedRepo);
      return buildDiffTarget({
        ref,
        mode,
        base: mode === "branch" || mode === "range" ? baseRef || undefined : undefined,
        head: mode === "range" ? headRef || undefined : undefined,
        file: currentFile?.path,
      });
    }, [isChatDiff, isDiffFile, parsed?.path, parsed?.ref, parsed?.root, selectedRepo, mode, baseRef, headRef, currentFile?.path, target, repoRegistry]);

    const handleCopyLink = async () => {
      if (!ctx.host?.writeClipboardText || !shareableLink) return;
      await ctx.host.writeClipboardText(`[View diff](${shareableLink})`);
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 1800);
    };

    const handleSelectLines = React.useCallback((sel) => {
      setCommentCtx((prev) => ({
        filePath: sel.filePath,
        lineRange: sel.lineRange,
        quote: sel.quote,
        signal: prev.signal + 1,
      }));
    }, []);

    const renderFileTree = (className) =>
      h(
        "aside",
        { className, "aria-label": "Changed files" },
        h(
          "div",
          { className: "bwv-tree-search" },
          h("input", {
            type: "search",
            className: "bwv-input",
            style: { width: "100%", boxSizing: "border-box" },
            placeholder: `Filter ${files.length} files…`,
            value: treeQuery,
            onChange: (e) => setTreeQuery(e.target.value),
          }),
        ),
        h(
          "div",
          { className: "bwv-tree-list" },
          filteredFiles.map((file) =>
            h(
              "button",
              {
                key: file.path,
                type: "button",
                className: "bwv-tree-item",
                "data-active": file.path === currentFile?.path ? "true" : "false",
                onClick: () => {
                  setActiveFile(file.path);
                  setDrawerOpen(false);
                },
                title: file.path,
              },
              h(
                "span",
                { className: `bwv-status-badge bwv-status-${file.status}` },
                file.untracked ? "?" : STATUS_LETTER[file.status] || "M",
              ),
              h("span", { className: "bwv-tree-path" }, file.path),
              file.additions > 0
                ? h("span", { className: "bwv-stat-add" }, `+${file.additions}`)
                : null,
              file.deletions > 0
                ? h("span", { className: "bwv-stat-del" }, `-${file.deletions}`)
                : null,
            ),
          ),
        ),
      );

    return h(
      "div",
      { ref: panelRef, className: "bwv-panel" },
      // Primary top bar: Worktree + Compare mode + Refresh
      h(
        "div",
        { className: "bwv-header" },
        !isChatDiff && !isDiffFile
          ? h(
              React.Fragment,
              null,
              h(
                "select",
                {
                  className: "bwv-select bwv-grow",
                  "aria-label": "Worktree",
                  value: selectedRepo,
                  onChange: (e) => {
                    setSelectedRepo(e.target.value);
                    setBaseRef("");
                    setHeadRef("HEAD");
                  },
                },
                worktrees.length === 0
                  ? h("option", { value: "" }, "No git worktrees in channel")
                  : worktrees.map((wt) =>
                      h(
                        "option",
                        { key: wt.dir, value: wt.dir },
                        `${wt.label}${wt.isMain ? "" : " [worktree]"}`,
                      ),
                    ),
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
                    h("option", { value: "" }, "Auto base"),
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
            )
          : h("span", { className: "bwv-title bwv-grow" }, compareLabel || "Diff"),
        shareableLink
          ? h(
              "button",
              {
                type: "button",
                className: "bwv-btn",
                onClick: () => void handleCopyLink(),
                title: "Copy clickable Markdown diff link",
              },
              copiedLink ? "Copied" : "Copy link",
            )
          : null,
      ),

      // Secondary file picker bar (narrow-first sticky controls)
      h(
        "div",
        { className: "bwv-subbar" },
        h(
          "div",
          { className: "bwv-row bwv-grow" },
          !dockRail && files.length > 0
            ? h(
                "button",
                {
                  type: "button",
                  className: `bwv-btn ${drawerOpen ? "bwv-btn-active" : ""}`,
                  onClick: () => setDrawerOpen((v) => !v),
                },
                `Files (${files.length})`,
              )
            : null,
          files.length > 0
            ? h(
                "select",
                {
                  className: "bwv-select bwv-grow",
                  "aria-label": "Changed file",
                  value: currentFile?.path || "",
                  onChange: (e) => setActiveFile(e.target.value),
                },
                files.map((f) =>
                  h(
                    "option",
                    { key: f.path, value: f.path },
                    `${f.path} (+${f.additions} -${f.deletions})`,
                  ),
                ),
              )
            : h("span", { className: "bwv-muted" }, loadingFiles ? "Scanning changes…" : "Clean — 0 changed files"),
          files.length > 1
            ? h(
                React.Fragment,
                null,
                h(
                  "button",
                  {
                    type: "button",
                    className: "bwv-btn",
                    disabled: currentIndex <= 0,
                    onClick: () => setActiveFile(files[currentIndex - 1].path),
                    "aria-label": "Previous file",
                  },
                  "‹",
                ),
                h(
                  "button",
                  {
                    type: "button",
                    className: "bwv-btn",
                    disabled: currentIndex >= files.length - 1,
                    onClick: () => setActiveFile(files[currentIndex + 1].path),
                    "aria-label": "Next file",
                  },
                  "›",
                ),
              )
            : null,
        ),
        h(
          "div",
          { className: "bwv-row" },
          files.length > 0
            ? h(
                "span",
                { className: "bwv-row" },
                h("span", { className: "bwv-stat-add" }, `+${totals.add}`),
                h("span", { className: "bwv-stat-del" }, `-${totals.del}`),
              )
            : null,
          h(
            "button",
            {
              type: "button",
              className: `bwv-btn ${effectiveDiffStyle === "unified" ? "bwv-btn-active" : ""}`,
              onClick: () => setStyleOverride("unified"),
            },
            "Unified",
          ),
          h(
            "button",
            {
              type: "button",
              className: `bwv-btn ${effectiveDiffStyle === "split" ? "bwv-btn-active" : ""}`,
              onClick: () => setStyleOverride("split"),
            },
            "Split",
          ),
          !isChatDiff && !isDiffFile && approvedListRepo && currentFile && currentFile.status !== "deleted" && open
            ? h(
                "button",
                {
                  type: "button",
                  className: "bwv-btn",
                  onClick: () => {
                    const ref = opaqueRepoId(approvedListRepo);
                    repoRegistry.remember(ref, approvedListRepo);
                    open(buildFileTarget({ path: currentFile.path, ref }));
                  },
                },
                "Open file",
              )
            : null,
        ),
      ),

      // Main body: optional docked left rail (wide) or collapsible overlay drawer (narrow) + Pierre diff
      h(
        "div",
        { className: "bwv-body" },
        dockRail && files.length > 0 ? renderFileTree("bwv-tree-rail") : null,
        !dockRail && drawerOpen && files.length > 0 ? renderFileTree("bwv-tree-drawer") : null,
        h(
          "div",
          {
            className: "bwv-scroll bwv-scroll-flush",
            onClick: () => {
              if (drawerOpen) setDrawerOpen(false);
            },
          },
          pendingApproval
            ? h(
                "div",
                { className: "bwv-scroll" },
                h(
                  "div",
                  { className: "bwv-card" },
                  h("div", { className: "bwv-title" }, "Approve repository before viewing diff"),
                  h(
                    "div",
                    { className: "bwv-muted" },
                    "Chat links never grant local repository access automatically. Approve this folder once to inspect its diffs:",
                  ),
                  h("div", { className: "bwv-chip", title: pendingApproval.root }, pendingApproval.root),
                  h(
                    "div",
                    { className: "bwv-row", style: { marginTop: "6px" } },
                    h(
                      "button",
                      {
                        type: "button",
                        className: "bwv-btn bwv-btn-primary",
                        onClick: () =>
                          settingsStore.update({
                            approvedRoots: [...new Set([...(settings.approvedRoots || []), pendingApproval.root])],
                          }),
                      },
                      "Approve folder & open diff",
                    ),
                  ),
                ),
              )
            : listError
            ? h("div", { className: "bwv-error", role: "alert" }, listError)
            : loadingFiles
              ? h("div", { className: "bwv-empty" }, "Loading diff…")
              : !currentFile
                ? h(
                    "div",
                    { className: "bwv-empty" },
                    worktrees.length === 0 && !isChatDiff && !isDiffFile
                      ? "No git repositories found in this channel’s workspace Canvas. Add repo paths to the channel Canvas or under Settings → Plugins → Willem Viewer."
                      : `No changed files in ${compareLabel || "this comparison"}.`,
                  )
                : patchBinary
                  ? h("div", { className: "bwv-empty" }, `Binary file (${currentFile.path}): no text diff.`)
                  : patchTruncated
                    ? h(
                        "div",
                        { className: "bwv-scroll" },
                        h(
                          "div",
                          { className: "bwv-muted", style: { marginBottom: "8px" } },
                          `${currentFile.path} exceeded the diff size limit — showing truncated preview:`,
                        ),
                        h("pre", { className: "bwv-raw-diff" }, patchText),
                      )
                  : patchError
                    ? h("div", { className: "bwv-error", role: "alert" }, patchError)
                    : patchLoading
                      ? h("div", { className: "bwv-empty" }, `Loading patch for ${currentFile.path}…`)
                      : h(PierreDiffView, {
                          patch: patchText,
                          filePath: currentFile.path,
                          diffStyle: effectiveDiffStyle,
                          onSelectLines: handleSelectLines,
                        }),
        ),
      ),

      // Docked comment strip
      h(CommentStrip, {
        kind: "diff",
        title: compareLabel,
        url: shareableLink,
        filePath: commentCtx.filePath || currentFile?.path || "",
        lineRange: commentCtx.lineRange,
        initialQuote: commentCtx.quote,
        openSignal: commentCtx.signal,
        scope: activeScope,
        channelId: context?.channelId || channelContext?.channelId,
        threadRootId: context?.rootId || channelContext?.threadId,
        composerBridge,
        host: ctx.host,
      }),
    );
  };
}
