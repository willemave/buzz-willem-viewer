import { discoverWorktrees, getWorkspaceFolders } from "../git.js";
import { createPdfViewer } from "../pdf-viewer.js";
import { highlightCodeLines, useColorMode } from "../pierre.js";
import {
  baseName,
  buildBrowserTarget,
  buildFileTarget,
  classifyPath,
  dirName,
  isAbsoluteLocalPath,
  isBrowsableWebUrl,
  isPathInsideRoot,
  mimeForPath,
  resolveInsideRoot,
} from "../targets.js";

function parseCsv(text, delimiter = ",") {
  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      if (rows.length >= 500) break;
    } else if (ch !== "\r") {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

function formatBytes(size) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(2)} MB`;
}

function createJsonTree(React) {
  const h = React.createElement;
  function JsonNode({ name, value, depth }) {
    const [open, setOpen] = React.useState(depth < 2);
    const prefix = name !== undefined ? h("span", { className: "bwv-json-key" }, `${JSON.stringify(name)}: `) : null;

    if (value === null || typeof value !== "object") {
      const cls =
        typeof value === "string"
          ? "bwv-json-str"
          : typeof value === "number"
            ? "bwv-json-num"
            : "bwv-json-bool";
      return h("div", null, prefix, h("span", { className: cls }, JSON.stringify(value)));
    }
    const isArr = Array.isArray(value);
    const entries = isArr ? value.map((v, i) => [String(i), v]) : Object.entries(value);
    const openBrace = isArr ? "[" : "{";
    const closeBrace = isArr ? "]" : "}";
    return h(
      "div",
      null,
      h(
        "button",
        {
          type: "button",
          className: "bwv-btn",
          style: { height: "20px", padding: "0 5px", marginRight: "4px", fontSize: "11px" },
          onClick: () => setOpen((v) => !v),
        },
        open ? "▾" : "▸",
      ),
      prefix,
      h("span", { className: "bwv-muted" }, `${openBrace}${entries.length}${closeBrace}`),
      open
        ? h(
            "div",
            { className: "bwv-json-node" },
            entries.slice(0, 200).map(([k, v]) =>
              h(JsonNode, { key: k, name: isArr ? undefined : k, value: v, depth: depth + 1 }),
            ),
            entries.length > 200
              ? h("div", { className: "bwv-muted" }, `… ${entries.length - 200} more items`)
              : null,
          )
        : null,
    );
  }
  return JsonNode;
}

export function createFilePanel(React, deps) {
  const h = React.createElement;
  const PdfViewer = createPdfViewer(React);
  const { CommentStrip } = deps;
  const JsonNode = createJsonTree(React);

  return function FilePanel({ parsed, context, channelContext, open }) {
    const { ctx, git, settingsStore, composerBridge } = deps;
    const settings = React.useSyncExternalStore(
      settingsStore.subscribe,
      settingsStore.snapshot,
      settingsStore.snapshot,
    );
    const themeType = useColorMode(React);

    const panelRef = React.useRef(null);
    const [roots, setRoots] = React.useState([]);
    const [rootsLoaded, setRootsLoaded] = React.useState(false);
    const [selectedRoot, setSelectedRoot] = React.useState(parsed.root || "");
    const [resolvedPath, setResolvedPath] = React.useState("");
    const [pendingApproval, setPendingApproval] = React.useState(null);
    const [bytes, setBytes] = React.useState(null);
    const [blobUrl, setBlobUrl] = React.useState("");
    const [tokens, setTokens] = React.useState(null);
    const [rawMode, setRawMode] = React.useState(false);
    const [csvFilter, setCsvFilter] = React.useState("");
    const [loading, setLoading] = React.useState(true);
    const [error, setError] = React.useState(null);
    const [commentCtx, setCommentCtx] = React.useState({
      lineRange: parsed.line ? (parsed.endLine ? `L${parsed.line}-L${parsed.endLine}` : `L${parsed.line}`) : "",
      quote: "",
      signal: 0,
    });

    const fileKind = parsed.fileKind || classifyPath(parsed.path);
    const isAbs = isAbsoluteLocalPath(parsed.path);

    // Discover candidate roots for relative paths.
    React.useEffect(() => {
      let cancelled = false;
      setRootsLoaded(false);
      (async () => {
        const channelId = context?.channelId || channelContext?.channelId;
        const folders = await getWorkspaceFolders(ctx, channelId, settings.extraRoots);
        const candidates = [];
        const seen = new Set();
        const add = async (dir, label) => {
          if (!dir) return;
          let canonical = dir;
          if (ctx.host?.resolveDirectory) {
            try {
              canonical = await ctx.host.resolveDirectory(dir, { create: false });
            } catch {
              return;
            }
          }
          if (seen.has(canonical)) return;
          seen.add(canonical);
          candidates.push({ dir: canonical, label: label || baseName(canonical) });
        };

        if (parsed.root) await add(parsed.root, baseName(parsed.root));
        if (git && folders.length > 0) {
          const wts = await discoverWorktrees(git, folders);
          for (const wt of wts) await add(wt.dir, wt.label);
        }
        for (const f of folders) await add(f, baseName(f));
        if (cancelled) return;
        setRoots(candidates);
        if (!isAbs && candidates.length > 0 && !selectedRoot) {
          setSelectedRoot(candidates[0].dir);
        }
        setRootsLoaded(true);
      })().catch(() => {
        if (!cancelled) setRootsLoaded(true);
      });

      return () => {
        cancelled = true;
      };
    }, [context?.channelId, channelContext?.channelId, parsed.root, settings.extraRoots, isAbs]);

    // Read file bytes with canonical containment checks for relative paths.
    React.useEffect(() => {
      if (!ctx.host?.readFile) {
        setError("Local file viewing requires Buzz desktop.");
        setLoading(false);
        return;
      }
      if (!rootsLoaded) return;

      let cancelled = false;
      setLoading(true);
      setError(null);
      setPendingApproval(null);
      setBytes(null);

      (async () => {
        let targetPath = parsed.path;
        let approvalRoot = "";
        let cwd;

        if (!isAbs) {
          const activeRoot = selectedRoot || roots[0]?.dir;
          if (!activeRoot) {
            throw new Error(
              "No workspace folder configured for this chat. Add a repository folder to the channel Canvas or under Settings → Plugins → Willem Viewer.",
            );
          }
          const canonicalRoot = ctx.host.resolveDirectory
            ? await ctx.host.resolveDirectory(activeRoot, { create: false })
            : activeRoot;
          const safeJoined = resolveInsideRoot(canonicalRoot, parsed.path);
          if (!safeJoined) {
            throw new Error(`Blocked path outside workspace root: ${parsed.path}`);
          }
          let finalPath = safeJoined;
          if (ctx.host.resolveDirectory) {
            const parent = dirName(safeJoined);
            const canonicalParent = await ctx.host.resolveDirectory(parent, { create: false });
            if (!isPathInsideRoot(canonicalParent, canonicalRoot)) {
              throw new Error(`Blocked symlink path outside approved root: ${parsed.path}`);
            }
            finalPath = `${canonicalParent}/${baseName(safeJoined)}`;
          }
          // Reject tracked git symlinks (mode 120000) so readFile cannot follow a final-component symlink escape.
          if (git) {
            const relInside = finalPath.slice(canonicalRoot.length).replace(/^\/+/, "");
            const stage = await git(
              ["-C", canonicalRoot, "ls-files", "--stage", "--", `:(top,literal)${relInside}`],
            ).catch(() => "");
            if (/^120000\s/.test(stage.trim())) {
              throw new Error(`Blocked symbolic link file: ${parsed.path}`);
            }
          }
          approvalRoot = canonicalRoot;
          targetPath = finalPath;
          cwd = canonicalRoot;
        } else {
          let canonicalParent = dirName(parsed.path);
          if (ctx.host.resolveDirectory) {
            canonicalParent = await ctx.host.resolveDirectory(canonicalParent, { create: false });
            targetPath = `${canonicalParent}/${baseName(parsed.path)}`;
          }
          const matchingRoot = roots.find((r) => isPathInsideRoot(canonicalParent, r.dir));
          approvalRoot = matchingRoot ? matchingRoot.dir : canonicalParent;
        }

        // Canonicalize extraRoots so tilde paths match canonical approvalRoot.
        const rawApproved = [...(settings.approvedRoots || []), ...(settings.extraRoots || [])];
        const canonicalApproved = [];
        for (const root of rawApproved) {
          if (ctx.host.resolveDirectory && root.startsWith("~")) {
            const resolved = await ctx.host.resolveDirectory(root, { create: false }).catch(() => root);
            canonicalApproved.push(resolved);
          } else {
            canonicalApproved.push(root);
          }
        }
        const isApproved = canonicalApproved.some((root) => isPathInsideRoot(approvalRoot, root));
        if (!isApproved) {
          if (!cancelled) {
            setPendingApproval({ root: approvalRoot, path: targetPath });
            setLoading(false);
          }
          return;
        }

        const data = await ctx.host.readFile(targetPath, cwd ? { cwd } : {});
        if (cancelled) return;
        setResolvedPath(targetPath);
        setBytes(data);
        setLoading(false);
      })().catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        }
      });

      return () => {
        cancelled = true;
      };
    }, [parsed.path, isAbs, selectedRoot, roots, rootsLoaded, settings.approvedRoots, settings.extraRoots]);

    // Manage Blob URL lifecycle for image/video/audio previews.
    React.useEffect(() => {
      if (!bytes || (fileKind !== "image" && fileKind !== "video" && fileKind !== "audio")) {
        setBlobUrl("");
        return;
      }
      const url = URL.createObjectURL(new Blob([bytes], { type: mimeForPath(parsed.path) }));
      setBlobUrl(url);
      return () => URL.revokeObjectURL(url);
    }, [bytes, fileKind, parsed.path]);

    const text = React.useMemo(() => {
      if (!bytes) return "";
      if (fileKind === "pdf" || fileKind === "image" || fileKind === "video" || fileKind === "audio" || fileKind === "unknown") {
        return "";
      }
      return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    }, [bytes, fileKind]);

    const lines = React.useMemo(() => (text ? text.replace(/\r\n/g, "\n").split("\n") : []), [text]);

    // Syntax-highlight code files using Pierre's shared Shiki-JS engine.
    React.useEffect(() => {
      if (!text || (fileKind !== "code" && !rawMode)) {
        setTokens(null);
        return;
      }
      let cancelled = false;
      highlightCodeLines(text, parsed.path, themeType).then((res) => {
        if (!cancelled) setTokens(res);
      });
      return () => {
        cancelled = true;
      };
    }, [text, fileKind, rawMode, parsed.path, themeType]);

    // Scroll to #L anchor line on load within this panel container.
    React.useEffect(() => {
      if (!parsed.line || loading || !panelRef.current) return;
      const row = panelRef.current.querySelector(`[data-bwv-line="${parsed.line}"]`);
      row?.scrollIntoView?.({ block: "center" });
    }, [parsed.line, loading, tokens]);

    const openDocumentLink = React.useCallback(
      (href) => {
        if (!open || !href) return false;
        if (isBrowsableWebUrl(href)) return open(buildBrowserTarget(href));
        if (isAbsoluteLocalPath(href)) return open(buildFileTarget({ path: href }));
        const baseDir = dirName(resolvedPath || parsed.path);
        const root = selectedRoot || baseDir;
        const safePath = baseDir ? resolveInsideRoot(root, `${baseDir}/${href}`) : resolveInsideRoot(root, href);
        if (!safePath) return false;
        return open(buildFileTarget({ path: safePath, root: selectedRoot || undefined }));
      },
      [open, resolvedPath, parsed.path, selectedRoot],
    );

    const renderCodeView = () =>
      h(
        "div",
        { className: "bwv-scroll bwv-scroll-flush" },
        h(
          "table",
          { className: "bwv-code-table" },
          h(
            "tbody",
            null,
            lines.map((lineText, idx) => {
              const lineNo = idx + 1;
              const start = parsed.line;
              const end = parsed.endLine || parsed.line;
              const highlighted = Boolean(start && lineNo >= start && lineNo <= end);
              const lineTokens = tokens?.[idx];
              return h(
                "tr",
                {
                  key: lineNo,
                  className: "bwv-code-row",
                  "data-bwv-line": lineNo,
                  "data-highlight": highlighted ? "true" : "false",
                },
                h(
                  "td",
                  {
                    className: "bwv-line-num",
                    title: `Click to comment on line ${lineNo}`,
                    onClick: () =>
                      setCommentCtx((prev) => ({
                        lineRange: `L${lineNo}`,
                        quote: lineText,
                        signal: prev.signal + 1,
                      })),
                  },
                  lineNo,
                ),
                h(
                  "td",
                  { className: "bwv-line-code" },
                  lineTokens
                    ? lineTokens.map((tok, ti) =>
                        h("span", { key: ti, style: tok.color ? { color: tok.color } : undefined }, tok.content),
                      )
                    : lineText || " ",
                ),
              );
            }),
          ),
        ),
      );

    const renderContent = () => {
      if (loading) return h("div", { className: "bwv-empty" }, `Reading ${baseName(parsed.path)}…`);
      if (pendingApproval) {
        return h(
          "div",
          { className: "bwv-scroll" },
          h(
            "div",
            { className: "bwv-card" },
            h("div", { className: "bwv-title" }, "Approve folder before reading"),
            h(
              "div",
              { className: "bwv-muted" },
              "Chat links never grant disk access automatically. Approve this folder once to view files inside it:",
            ),
            h("div", { className: "bwv-chip", title: pendingApproval.root }, pendingApproval.root),
            h(
              "div",
              { className: "bwv-muted", style: { wordBreak: "break-all" } },
              `Requested file: ${pendingApproval.path}`,
            ),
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
                "Approve folder & open",
              ),
            ),
          ),
        );
      }
      if (error) return h("div", { className: "bwv-error", role: "alert" }, error);
      if (!bytes) return h("div", { className: "bwv-empty" }, "Empty file.");

      if (rawMode && text) return renderCodeView();

      if (fileKind === "markdown") {
        const HostMarkdown = ctx.conversation?.ui?.Markdown;
        return h(
          "div",
          { className: "bwv-scroll" },
          HostMarkdown
            ? h(HostMarkdown, {
                content: text,
                scale: "document",
                openLink: openDocumentLink,
              })
            : h("pre", { className: "bwv-raw-diff" }, text),
        );
      }

      if (fileKind === "pdf") {
        return h(PdfViewer, {
          bytes,
          fileName: baseName(parsed.path),
          onSelectQuote: ({ lineRange, quote }) =>
            setCommentCtx((prev) => ({ lineRange, quote, signal: prev.signal + 1 })),
        });
      }

      if (fileKind === "html") {
        // Static sandboxed preview: strip meta-refresh redirects and prepend CSP unconditionally.
        const cspMeta =
          '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:;">';
        const sanitized = text.replace(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/gi, "");
        return h("iframe", {
          className: "bwv-iframe",
          sandbox: "",
          srcDoc: `${cspMeta}\n${sanitized}`,
          title: baseName(parsed.path),
        });
      }

      if (fileKind === "json") {
        try {
          const data = JSON.parse(text);
          return h(
            "div",
            { className: "bwv-scroll bwv-json-tree" },
            h(JsonNode, { value: data, depth: 0 }),
          );
        } catch {
          return renderCodeView();
        }
      }

      if (fileKind === "csv") {
        const delim = parsed.path.toLowerCase().endsWith(".tsv") ? "\t" : ",";
        const rows = parseCsv(text, delim);
        const header = rows[0] || [];
        const q = csvFilter.trim().toLowerCase();
        const bodyRows = q
          ? rows.slice(1).filter((r) => r.some((cell) => cell.toLowerCase().includes(q)))
          : rows.slice(1);
        return h(
          "div",
          { style: { display: "flex", flexDirection: "column", flex: 1, minHeight: 0, width: "100%" } },
          h(
            "div",
            { className: "bwv-subbar" },
            h("input", {
              type: "search",
              className: "bwv-input bwv-grow",
              placeholder: `Filter ${Math.max(0, rows.length - 1)} rows…`,
              value: csvFilter,
              onChange: (e) => setCsvFilter(e.target.value),
            }),
          ),
          h(
            "div",
            { className: "bwv-scroll bwv-scroll-flush" },
            h(
              "table",
              { className: "bwv-csv-table" },
              h(
                "thead",
                null,
                h("tr", null, header.map((col, ci) => h("th", { key: ci }, col))),
              ),
              h(
                "tbody",
                null,
                bodyRows.slice(0, 300).map((r, ri) =>
                  h("tr", { key: ri }, r.map((cell, ci) => h("td", { key: ci }, cell))),
                ),
              ),
            ),
          ),
        );
      }

      if (fileKind === "image") {
        return h(
          "div",
          { className: "bwv-media-stage" },
          h("img", { src: blobUrl, alt: baseName(parsed.path) }),
        );
      }

      if (fileKind === "video") {
        return h(
          "div",
          { className: "bwv-media-stage" },
          h("video", { src: blobUrl, controls: true }),
        );
      }

      if (fileKind === "audio") {
        return h(
          "div",
          { className: "bwv-media-stage" },
          h("audio", { src: blobUrl, controls: true }),
        );
      }

      if (fileKind === "code") {
        return renderCodeView();
      }

      // Unknown binary / office format -> clean metadata card.
      return h(
        "div",
        { className: "bwv-scroll" },
        h(
          "div",
          { className: "bwv-card" },
          h("div", { className: "bwv-title" }, baseName(parsed.path)),
          h("div", { className: "bwv-muted" }, `Type: ${mimeForPath(parsed.path)}`),
          h("div", { className: "bwv-muted" }, `Size: ${formatBytes(bytes.length)}`),
          h("div", { className: "bwv-muted", style: { wordBreak: "break-all" } }, resolvedPath || parsed.path),
          h(
            "div",
            { className: "bwv-row", style: { marginTop: "6px" } },
            h(
              "button",
              {
                type: "button",
                className: "bwv-btn",
                onClick: () => ctx.host?.writeClipboardText?.(resolvedPath || parsed.path),
              },
              "Copy path",
            ),
          ),
        ),
      );
    };

    const canToggleRaw =
      fileKind === "markdown" || fileKind === "html" || fileKind === "json" || fileKind === "csv";

    return h(
      "div",
      { ref: panelRef, className: "bwv-panel" },
      h(
        "div",
        { className: "bwv-header" },
        h("span", { className: "bwv-title bwv-grow", title: resolvedPath || parsed.path }, baseName(parsed.path)),
        !isAbs && roots.length > 1
          ? h(
              "select",
              {
                className: "bwv-select",
                "aria-label": "Workspace root",
                value: selectedRoot,
                onChange: (e) => setSelectedRoot(e.target.value),
              },
              roots.map((r) => h("option", { key: r.dir, value: r.dir }, r.label)),
            )
          : null,
        h("span", { className: "bwv-chip" }, fileKind.toUpperCase()),
        canToggleRaw
          ? h(
              "button",
              {
                type: "button",
                className: `bwv-btn ${rawMode ? "bwv-btn-active" : ""}`,
                onClick: () => setRawMode((v) => !v),
              },
              rawMode ? "Preview" : "Source",
            )
          : null,
        h(
          "button",
          {
            type: "button",
            className: "bwv-btn",
            onClick: () => ctx.host?.writeClipboardText?.(resolvedPath || parsed.path),
          },
          "Copy path",
        ),
      ),
      h("div", { className: "bwv-body" }, renderContent()),
      h(CommentStrip, {
        kind: "file",
        title: baseName(parsed.path),
        url: buildFileTarget({
          path: parsed.path,
          root: selectedRoot || undefined,
          line: parsed.line,
          endLine: parsed.endLine,
        }),
        filePath: parsed.path,
        lineRange: commentCtx.lineRange,
        initialQuote: commentCtx.quote,
        openSignal: commentCtx.signal,
        scope: channelContext?.scope,
        channelId: context?.channelId || channelContext?.channelId,
        threadRootId: context?.rootId || channelContext?.threadId,
        composerBridge,
        host: ctx.host,
      }),
    );
  };
}
