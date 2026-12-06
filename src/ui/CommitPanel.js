import { formatCommitDate, loadCommit, loadLocalCommit } from "../commit.js";
import { openInSystemApp } from "../composer-bridge.js";
import { discoverChannelRoots, isKnownNonGitDir } from "../git.js";
import { externalLinkProps } from "../link-activation.js";
import { createPatchQueue } from "../patch-queue.js";
import { resolveDirCached, resolveSafeFilePath } from "../safe-fs.js";
import { baseName, buildCommitTarget, buildFileTarget } from "../targets.js";
import { createDiffWorkspace } from "./DiffWorkspace.js";
import { useChannelFoldersVersion, useCopyFeedback, useViewerSettings } from "./hooks.js";
import { createIcons } from "./icons.js";

const BODY_COLLAPSE_LINES = 6;

export function createCommitPanel(React, deps) {
  const h = React.createElement;
  const icons = deps.icons || createIcons(React);
  const DiffWorkspace = createDiffWorkspace(React, icons);
  const setWrapDiffLines = (next) => deps.settingsStore.update({ wrapDiffLines: next });
  const setHideTestFiles = (next) => deps.settingsStore.update({ hideTestFiles: next });
  const setDiffRailWidth = (next) => deps.settingsStore.update({ diffRailWidth: next });
  const setDiffRailCollapsed = (next) => deps.settingsStore.update({ diffRailCollapsed: next });

  return function CommitPanel({ target, parsed, conversation, host, git, open }) {
    const { ctx, settingsStore, composerBridge, repoRegistry, repoIndex, channelFolders } = deps;
    const { extraRoots, defaultDiffStyle, wrapDiffLines, hideTestFiles, diffRailWidth, diffRailCollapsed } =
      useViewerSettings(React, settingsStore);
    const channelFoldersVersion = useChannelFoldersVersion(React, channelFolders, conversation.channelId);

    const [state, setState] = React.useState({ kind: "loading", commit: null, error: "" });
    const [activeFile, setActiveFile] = React.useState(parsed.file || "");
    const [patchesByPath, setPatchesByPath] = React.useState(() => new Map());
    const [bodyExpanded, setBodyExpanded] = React.useState(false);
    const [systemOpenError, setSystemOpenError] = React.useState("");
    const [retryTick, setRetryTick] = React.useState(0);
    const [copiedSha, copySha] = useCopyFeedback(React, 1500);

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
      const controller = new AbortController();
      const { signal } = controller;
      queueRef.current.reset(null);
      setPatchesByPath(new Map());
      setBodyExpanded(false);
      setSystemOpenError("");
      setState({ kind: "loading", commit: null, error: "" });

      (async () => {
        const index = repoIndex.lookup(conversation.channelId);
        const explicitDir = parsed.ref ? repoRegistry.lookup(parsed.ref) || "" : "";
        const explicitRepo = parsed.repo || "";
        const channelRepo = index?.primaryGitHubRepo || "";
        const searchRepo = explicitRepo || channelRepo;
        const explicitUrl = explicitRepo ? parsed.url || "" : "";

        const seenDirs = new Set();
        const addDir = async (dir, bucket) => {
          if (!dir || seenDirs.has(dir)) return;
          const canonical = await resolveDirCached(host, dir, { allowMissing: true }).catch(() => "");
          if (canonical && !seenDirs.has(canonical)) {
            seenDirs.add(dir);
            seenDirs.add(canonical);
            bucket.push(canonical);
          }
        };

        // Fast path: check explicit ref or the indexed checkout matching `owner/repo` first.
        const fastDirs = [];
        if (explicitDir) await addDir(explicitDir, fastDirs);
        const matchedRepoDir = searchRepo ? index?.dirForGitHubRepo?.(searchRepo) || "" : "";
        if (matchedRepoDir) await addDir(matchedRepoDir, fastDirs);
        for (const dir of index?.dirs || []) {
          await addDir(dir, fastDirs);
        }

        let commit = null;
        if (git && fastDirs.length > 0) {
          for (const dir of fastDirs) {
            if (signal.aborted) return;
            try {
              commit = await loadLocalCommit(git, dir, parsed.sha, {
                repoHint: explicitRepo,
                urlHint: explicitUrl,
                signal,
              });
              break;
            } catch (err) {
              if (signal?.aborted || err?.message === "Cancelled") throw err;
            }
          }
        }

        if (!commit) {
          const extraDirs = [];
          const fallbackDirs = [];
          if (git) {
            const { roots = [], repoFolders = [] } = await discoverChannelRoots({
              ctx,
              host,
              git,
              scope: conversation.scope,
              channelId: conversation.channelId,
              extraRoots,
              repoRegistry,
              channelFolders,
            }).catch(() => ({ roots: [], repoFolders: [] }));
            for (const root of roots) await addDir(root.dir, extraDirs);
            for (const dir of repoRegistry.dirs?.() || []) await addDir(dir, extraDirs);

            const repoName = searchRepo ? searchRepo.split("/")[1]?.toLowerCase() || "" : "";
            const remainingRepos = [];
            for (const dir of repoFolders) {
              if (!dir || seenDirs.has(dir) || isKnownNonGitDir(git, dir)) continue;
              const name = baseName(dir).toLowerCase();
              if (repoName && (name === repoName || name.startsWith(`${repoName}-`) || name.startsWith(`${repoName}_`))) {
                await addDir(dir, extraDirs);
              } else {
                remainingRepos.push(dir);
              }
            }
            // Prefer shorter top-level repo names (e.g. `buzz-app`) before suffixed worktree clones.
            remainingRepos.sort((a, b) => baseName(a).length - baseName(b).length);
            for (const dir of remainingRepos) {
              if (!seenDirs.has(dir)) fallbackDirs.push(dir);
            }
          }
          if (signal.aborted) return;
          commit = await loadCommit({
            sha: parsed.sha,
            repo: explicitRepo,
            fallbackRepo: channelRepo,
            candidateDirs: extraDirs,
            fallbackDirs,
            git,
            host,
            signal,
            urlHint: explicitUrl,
          });
        }
        if (signal.aborted) return;

        if (commit.source === "local" && commit.comparison) {
          const canonical = await resolveDirCached(host, commit.dir, { allowMissing: true }).catch(() => "");
          if (signal.aborted) return;
          if (canonical && canonical !== commit.dir) {
            commit = { ...commit, dir: canonical, comparison: { ...commit.comparison, dir: canonical } };
          }
          repoRegistry.refFor(commit.dir);
          queueRef.current.reset(commit.comparison);
          setPatchesByPath(new Map());
        } else {
          queueRef.current.reset(null);
          setPatchesByPath(commit.patchesByPath || new Map());
        }

        setState({ kind: "ready", commit, error: "" });
        setActiveFile((prev) =>
          commit.files.some((f) => f.path === prev)
            ? prev
            : parsed.file && commit.files.some((f) => f.path === parsed.file)
              ? parsed.file
              : commit.files[0]?.path || "",
        );
      })().catch((err) => {
        if (!signal.aborted) {
          setState({ kind: "error", commit: null, error: err instanceof Error ? err.message : String(err) });
        }
      });

      return () => {
        controller.abort();
        queueRef.current.reset(null);
      };
    }, [
      parsed.sha,
      parsed.repo,
      parsed.ref,
      parsed.url,
      parsed.file,
      conversation.channelId,
      conversation.scope,
      extraRoots,
      channelFoldersVersion,
      git,
      host,
      ctx,
      repoRegistry,
      repoIndex,
      channelFolders,
      retryTick,
    ]);

    const commit = state.commit;
    const isLocal = commit?.source === "local" && Boolean(commit?.comparison);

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

    const localDir = isLocal ? commit.dir : "";
    const handleOpenFile = React.useMemo(
      () =>
        localDir && open
          ? (file) => {
              const ref = repoRegistry.refFor(localDir);
              open(buildFileTarget({ path: file.path, ref }));
            }
          : null,
      [localDir, open, repoRegistry],
    );

    const handleOpenSystem = React.useMemo(
      () =>
        localDir && host?.spawn && git
          ? async (file) => {
              setSystemOpenError("");
              try {
                const { finalPath } = await resolveSafeFilePath(host, localDir, file.path);
                const res = await openInSystemApp(host, finalPath, { git });
                if (!res.ok) setSystemOpenError(res.error || "Could not open file in system app.");
              } catch (err) {
                setSystemOpenError(err instanceof Error ? err.message : String(err));
              }
            }
          : null,
      [localDir, host, git],
    );

    const displaySha = (commit?.sha || parsed.sha).slice(0, 7);
    const fullSha = commit?.sha || parsed.sha;
    const displayRepo = commit ? commit.repo || "" : parsed.repo || "";
    const externalUrl = commit ? commit.url || "" : parsed.url || "";
    const shareableLink = externalUrl || buildCommitTarget({
      sha: fullSha,
      repo: displayRepo || undefined,
      ref: localDir ? repoRegistry.refFor(localDir) : parsed.ref,
    });

    const headerControls = h(
      React.Fragment,
      null,
      icons.commit(),
      displayRepo ? h("span", { className: "bwv-title" }, displayRepo) : null,
      h(
        "button",
        {
          type: "button",
          className: "bwv-btn bwv-btn-ghost",
          onClick: () => copySha(host, fullSha),
          title: `Copy full SHA (${fullSha})`,
        },
        copiedSha ? icons.check() : icons.copy(),
        h("span", { style: { fontFamily: "var(--font-mono)" } }, copiedSha ? "Copied" : displaySha),
      ),
      commit
        ? h("span", { className: "bwv-chip" }, commit.source === "local" ? "Local Git" : "GitHub")
        : null,
      h("span", { className: "bwv-grow" }),
      externalUrl
        ? h(
            "a",
            {
              ...externalLinkProps(externalUrl),
              className: "bwv-btn bwv-btn-ghost",
              title: "Open commit on GitHub in your browser",
            },
            icons.external(),
            "GitHub",
          )
        : null,
    );

    const openParent = (parentSha) => {
      if (!open) return;
      if (displayRepo) {
        open(`https://github.com/${displayRepo}/commit/${parentSha}`);
      } else {
        open(buildCommitTarget({ sha: parentSha, ref: localDir ? repoRegistry.refFor(localDir) : parsed.ref }));
      }
    };

    const bodyLines = commit?.body ? commit.body.split("\n") : [];
    const longBody = bodyLines.length > BODY_COLLAPSE_LINES;
    const formattedDate = commit ? formatCommitDate(commit.authoredAt) : "";

    const summaryBanner =
      state.kind === "ready" && commit
        ? h(
            "div",
            { className: "bwv-commit-banner" },
            h("div", { className: "bwv-commit-subject" }, commit.subject || "(no commit message)"),
            h(
              "div",
              { className: "bwv-commit-meta" },
              commit.authorName
                ? h(
                    "span",
                    null,
                    commit.authorName,
                    commit.authorLogin && commit.authorLogin.toLowerCase() !== commit.authorName.toLowerCase()
                      ? ` (@${commit.authorLogin})`
                      : "",
                  )
                : null,
              formattedDate
                ? h("span", { title: commit.authoredAt || undefined }, formattedDate)
                : null,
              commit.parents.length === 0
                ? h("span", { className: "bwv-chip" }, "Initial commit")
                : h(
                    "span",
                    { className: "bwv-row", style: { gap: "4px" } },
                    h("span", null, commit.parents.length > 1 ? "Parents:" : "Parent:"),
                    ...commit.parents.map((p) =>
                      h(
                        "button",
                        {
                          key: p,
                          type: "button",
                          className: "bwv-commit-parent",
                          title: `View parent commit ${p}`,
                          onClick: () => openParent(p),
                        },
                        p.slice(0, 7),
                      ),
                    ),
                    commit.parents.length > 1
                      ? h("span", null, "· diff vs first parent")
                      : null,
                  ),
              longBody
                ? h(
                    "button",
                    {
                      type: "button",
                      className: "bwv-btn bwv-btn-ghost",
                      onClick: () => setBodyExpanded((v) => !v),
                    },
                    bodyExpanded ? "Hide message" : `Show message (${bodyLines.length} lines)`,
                  )
                : null,
            ),
            commit.body && (!longBody || bodyExpanded)
              ? h("pre", { className: "bwv-commit-body" }, commit.body)
              : null,
            commit.filesMayBeTruncated
              ? h(
                  "div",
                  { className: "bwv-row", role: "status", style: { marginTop: "6px", flexWrap: "wrap", gap: "8px" } },
                  h(
                    "span",
                    { className: "bwv-muted" },
                    `Showing ${commit.files.length} files. This commit may contain more (counts and totals cover displayed files only).`,
                  ),
                  externalUrl
                    ? h(
                        "a",
                        { ...externalLinkProps(externalUrl), className: "bwv-btn bwv-btn-ghost" },
                        icons.external(),
                        "Open on GitHub",
                      )
                    : null,
                )
              : null,
          )
        : null;

    let bodyOverride = null;
    if (state.kind === "loading") {
      bodyOverride = h("div", { className: "bwv-empty" }, `Loading commit ${displaySha}…`);
    } else if (state.kind === "error") {
      bodyOverride = h(
        "div",
        { className: "bwv-empty" },
        h(
          "div",
          { className: "bwv-card" },
          h("div", { className: "bwv-error", role: "alert", style: { padding: 0 } }, state.error),
          h(
            "div",
            { className: "bwv-row", style: { marginTop: "6px" } },
            h(
              "button",
              {
                type: "button",
                className: "bwv-btn",
                onClick: () => setRetryTick((n) => n + 1),
              },
              "Retry",
            ),
            externalUrl
              ? h(
                  "a",
                  { ...externalLinkProps(externalUrl), className: "bwv-btn bwv-btn-ghost" },
                  icons.external(),
                  "Open on GitHub",
                )
              : null,
          ),
        ),
      );
    }

    const compareLabel = displayRepo ? `${displayRepo}@${displaySha}` : `commit ${displaySha}`;

    return h(DiffWorkspace, {
      headerControls,
      summaryBanner,
      shareableLink,
      commentScope: `commit:${displayRepo || localDir || "local"}:${fullSha}`,
      compareLabel,
      files: commit?.files || [],
      filesMayBeTruncated: Boolean(commit?.filesMayBeTruncated),
      activeFile,
      onSelectFile: setActiveFile,
      initialScrollFile: parsed.file || "",
      loadingFiles: state.kind === "loading",
      bodyOverride,
      patchesByPath,
      onRequestPatch: isLocal ? requestPatch : null,
      onCancelPatches: isLocal ? cancelPatches : null,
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
  };
}
