import { openInSystemApp, writeClipboard } from "../composer-bridge.js";
import {
  collectChannelFolders,
  discoverWorktrees,
  findFileInRepos,
  findFileInRepositoryWorktrees,
  getRepositoryFolders,
  MAX_REPOSITORY_FOLDERS,
} from "../git.js";
import { canonicalizeRoots, discoverWorkspaceRoots, readApprovedLocalFile } from "../safe-fs.js";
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

    const fileKind = parsed.fileKind || classifyPath(parsed.path);
    const isAbs = isAbsoluteLocalPath(parsed.path);
    const explicitRef = parsed.ref || "";

    const initialRootRef = React.useRef(null);
    if (initialRootRef.current === null) {
      initialRootRef.current = (explicitRef && repoRegistry.lookup(explicitRef)) || parsed.root || "";
    }
    const initialRoot = initialRootRef.current;

    const [roots, setRoots] = React.useState([]);
    const [rootsLoaded, setRootsLoaded] = React.useState(false);
    const [selectedRoot, setSelectedRoot] = React.useState(initialRoot);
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

    React.useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      };
    }, []);

    const retryChannelVersion = error ? channelFoldersVersion : 0;

    // 1. Discover workspace roots (or canonicalize folders for absolute paths).
    React.useEffect(() => {
      let cancelled = false;
      setRootsLoaded(false);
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
        if (isAbs) {
          const canonical = await canonicalizeRoots(host, folders);
          if (cancelled) return;
          setRoots(canonical.map((dir) => ({ dir, label: baseName(dir) })));
          setRootsLoaded(true);
          return;
        }
        const result = await discoverWorkspaceRoots({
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
        setRoots(result.roots);
        if (explicitRef) {
          if (result.matchedRefDir) {
            setSelectedRoot(result.matchedRefDir);
            setUnresolvedRef(false);
          } else if (!initialRoot && !userPickedRootRef.current) {
            setSelectedRoot("");
            setUnresolvedRef(true);
          }
        } else {
          setUnresolvedRef(false);
          if (result.roots.length > 0) {
            setSelectedRoot((prev) => prev || result.roots[0].dir);
          }
        }
        setRootsLoaded(true);
      })().catch(() => {
        if (!cancelled) setRootsLoaded(true);
      });
      return () => {
        cancelled = true;
      };
    }, [
      conversation.channelId,
      conversation.scope,
      isAbs,
      explicitRef,
      initialRoot,
      retryChannelVersion,
      host,
      git,
      approvedRoots,
      extraRoots,
      repoRegistry,
      channelFolders,
      ctx,
    ]);

    // 2. Read file with fast workspace-index lookup, a/b diff-prefix retry, and single-pass autoApprove.
    React.useEffect(() => {
      if (!isAbs && unresolvedRef && !selectedRoot) {
        setLoading(false);
        return undefined;
      }
      if (!rootsLoaded && !selectedRoot) return undefined;

      let cancelled = false;
      setLoading(true);
      setError("");
      setSystemOpenError("");
      setPendingApproval(null);
      setMatchedFile(null);

      const readOpts = {
        host,
        git,
        roots,
        approvedRoots,
        extraRoots,
      };

      const tryReadPath = async (rawPath, activeRoot) =>
        readApprovedLocalFile({ ...readOpts, rawPath, activeRoot });

      (async () => {
        const primaryRoot = selectedRoot || roots[0]?.dir;
        const strippedDiffPath = !isAbs && /^[ab]\//.test(parsed.path) ? parsed.path.slice(2) : "";

        // Fast O(1) resolution via per-channel workspace repo index before disk probes or git fanout.
        // Skip when the user explicitly switched roots or the link specifies a root.
        if (!isAbs && !explicitRef && !parsed.root && !userPickedRootRef.current && repoIndex) {
          const indexed = repoIndex.lookup(conversation.channelId)?.resolveFile(parsed.path);
          if (indexed) {
            try {
              const res = await tryReadPath(indexed.path, indexed.dir);
              if (cancelled) return;
              if (res.status === "needs-approval") {
                if (settingsStore.autoApprove(res.approvalRoot)) return;
                setPendingApproval({ root: res.approvalRoot, path: res.path });
                setBytes(null);
                setLoading(false);
                return;
              }
              if (res.status === "ok") {
                setMatchedFile(indexed);
                setResolvedPath(res.path);
                setBytes(res.bytes);
                setLoading(false);
                return;
              }
            } catch {
              // Fall through to standard resolution if indexed entry moved.
            }
          }
        }

        let res;
        try {
          res = await tryReadPath(parsed.path, primaryRoot);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (isAbs || explicitRef || /^Blocked\b/i.test(msg)) throw err;

          // Retry with leading git diff `a/` or `b/` stripped inside the current root.
          if (strippedDiffPath && primaryRoot) {
            try {
              res = await tryReadPath(strippedDiffPath, primaryRoot);
              if (res.status === "ok") {
                if (cancelled) return;
                setMatchedFile({ dir: primaryRoot, path: strippedDiffPath });
                setResolvedPath(res.path);
                setBytes(res.bytes);
                setLoading(false);
                return;
              }
            } catch {
              // Continue to repo search.
            }
          }

          // Bare or unrooted relative path: search known repos, Buzz's repositories folder, then linked worktrees.
          const candidatePath = strippedDiffPath || parsed.path;
          const knownDirs = [
            selectedRoot,
            ...roots.map((r) => r.dir),
            ...repoRegistry.dirs(),
            ...extraRoots,
            ...approvedRoots,
          ].filter(Boolean);
          let found = await findFileInRepos(git, knownDirs, candidatePath, { host });
          if (!found && !cancelled) {
            const known = new Set(knownDirs);
            const allRepoDirs = await getRepositoryFolders(host, conversation.scope);
            const repoDirs = allRepoDirs.filter((dir) => !known.has(dir));
            if (candidatePath.includes("/")) {
              found = await findFileInRepos(git, repoDirs, candidatePath, {
                host,
                exactOnly: true,
                maxRepos: MAX_REPOSITORY_FOLDERS,
              });
              if (!found && !cancelled && allRepoDirs.length > 0) {
                found = await findFileInRepositoryWorktrees(git, host, allRepoDirs, candidatePath, {
                  excludeDirs: [...knownDirs, ...allRepoDirs],
                });
              }
            }
            if (!found && !cancelled) {
              found = await findFileInRepos(git, repoDirs, candidatePath, {
                maxRepos: MAX_REPOSITORY_FOLDERS,
                includeUntrackedGlob: false,
              });
            }
          }
          if (cancelled) throw err;
          if (!found) {
            throw /^No workspace folder/.test(msg)
              ? new Error(`Couldn't find ${parsed.path} in this chat's workspace or in your repositories folder.`)
              : err;
          }
          repoRegistry.refFor(found.dir);
          channelFolders?.remember(conversation.channelId, found.dir, { trusted: true });
          setMatchedFile(found);
          res = await tryReadPath(found.path, found.dir);
        }

        if (cancelled) return;
        if (res.status === "needs-approval") {
          if (settingsStore.autoApprove(res.approvalRoot)) return;
          setPendingApproval({ root: res.approvalRoot, path: res.path });
          setBytes(null);
          setLoading(false);
          return;
        }
        setResolvedPath(res.path);
        setBytes(res.bytes);
        setLoading(false);
      })().catch((err) => {
        if (!cancelled) {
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
      isAbs,
      explicitRef,
      unresolvedRef,
      selectedRoot,
      roots,
      rootsLoaded,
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
    ]);

    const activeRepoRoot = matchedFile?.dir || selectedRoot;
    const activeRelPath = matchedFile?.path || parsed.path;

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
      !isAbs && unresolvedRef && !selectedRoot
        ? h(UnresolvedRefCard, {
            refId: explicitRef,
            targetPath: parsed.path,
            roots,
            onSelectRoot: (dir) => {
              userPickedRootRef.current = true;
              setSelectedRoot(dir);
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

    const headerLeadingActions =
      !isAbs && roots.length > 1
        ? h(
            "select",
            {
              className: "bwv-select",
              "aria-label": "Workspace root",
              value: selectedRoot,
              onChange: (e) => {
                userPickedRootRef.current = true;
                setSelectedRoot(e.target.value);
                setUnresolvedRef(false);
              },
            },
            !selectedRoot ? h("option", { value: "" }, "Select checkout…") : null,
            roots.map((r) => h("option", { key: r.dir, value: r.dir }, r.label)),
          )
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
