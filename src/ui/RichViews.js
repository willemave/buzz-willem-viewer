import { parseArchiveBytes, parseDocxPreview, parseXlsxSheets } from "../archive.js";
import { classifyPath, mimeForPath } from "../targets.js";
import { formatBytes, sanitizeHtmlForSandbox, UTF8_DECODER } from "./DocumentView.js";
import { useDeferredFilter } from "./hooks.js";

const ANSI_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const MAX_NOTEBOOK_CELLS = 50;
const MAX_NOTEBOOK_OUTPUTS_PER_CELL = 10;
const MAX_NOTEBOOK_LIVE_IFRAMES = 10;

function isNotebookHtmlOutput(out) {
  if (!out || typeof out !== "object") return false;
  if (out.output_type === "stream" || out.output_type === "error") return false;
  const data = out.data || {};
  return !data["image/png"] && !data["image/jpeg"] && Boolean(data["text/html"]);
}

/** Interactive image / SVG stage with Fit/100%/zoom, checkerboard/light/dark background, and dimensions. */
export function createImageStage(React) {
  const h = React.createElement;

  return function ImageStage({ blobUrl, alt }) {
    const [fit, setFit] = React.useState(true);
    const [zoom, setZoom] = React.useState(1);
    const [bg, setBg] = React.useState("checker");
    const [dims, setDims] = React.useState(null);

    React.useEffect(() => {
      setFit(true);
      setZoom(1);
      setDims(null);
    }, [blobUrl]);

    const cycleBg = () => {
      setBg((prev) => (prev === "checker" ? "dark" : prev === "dark" ? "light" : "checker"));
    };

    const imgStyle = fit
      ? { maxWidth: "100%", maxHeight: "100%", objectFit: "contain" }
      : {
          maxWidth: "none",
          maxHeight: "none",
          width: dims ? `${Math.round(dims.w * zoom)}px` : `${Math.round(zoom * 100)}%`,
        };

    return h(
      "div",
      { className: "bwv-col" },
      h(
        "div",
        { className: "bwv-subbar bwv-subbar-wrap" },
        h(
          "div",
          { className: "bwv-row bwv-subbar-wrap" },
          h(
            "button",
            {
              type: "button",
              className: `bwv-btn ${fit ? "bwv-btn-active" : "bwv-btn-ghost"}`,
              onClick: () => {
                setFit(true);
                setZoom(1);
              },
            },
            "Fit",
          ),
          h(
            "button",
            {
              type: "button",
              className: `bwv-btn ${!fit && zoom === 1 ? "bwv-btn-active" : "bwv-btn-ghost"}`,
              onClick: () => {
                setFit(false);
                setZoom(1);
              },
            },
            "100%",
          ),
          h(
            "button",
            {
              type: "button",
              className: "bwv-btn bwv-btn-ghost",
              onClick: () => {
                setFit(false);
                setZoom((z) => Math.max(0.25, Number((z - 0.25).toFixed(2))));
              },
              "aria-label": "Zoom out",
            },
            "−",
          ),
          h("span", { className: "bwv-meta" }, fit ? "Fit" : `${Math.round(zoom * 100)}%`),
          h(
            "button",
            {
              type: "button",
              className: "bwv-btn bwv-btn-ghost",
              onClick: () => {
                setFit(false);
                setZoom((z) => Math.min(4, Number((z + 0.25).toFixed(2))));
              },
              "aria-label": "Zoom in",
            },
            "+",
          ),
          h("span", { className: "bwv-sep", "aria-hidden": "true" }),
          h(
            "button",
            {
              type: "button",
              className: "bwv-btn bwv-btn-ghost",
              onClick: cycleBg,
              title: "Cycle image background",
            },
            `Bg: ${bg}`,
          ),
        ),
        dims ? h("span", { className: "bwv-meta" }, `${dims.w} × ${dims.h}`) : null,
      ),
      h(
        "div",
        { className: `bwv-media-stage bwv-media-bg-${bg}` },
        blobUrl
          ? h("img", {
              src: blobUrl,
              alt,
              style: imgStyle,
              onLoad: (e) => {
                const w = e.currentTarget.naturalWidth;
                const hPx = e.currentTarget.naturalHeight;
                if (w > 0 && hPx > 0) setDims({ w, h: hPx });
              },
            })
          : null,
      ),
    );
  };
}

/** Parses `.env` / `.ini` / `.cfg` / `.properties` / `.xcconfig` lines into structured sections & key-value rows. */
export function parseKvEntries(text) {
  const rows = [];
  let section = "";
  const lines = String(text || "").replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw || raw.startsWith("#") || raw.startsWith(";") || raw.startsWith("//")) continue;
    const secMatch = /^\[([^\]]+)\]$/.exec(raw);
    if (secMatch) {
      section = secMatch[1].trim();
      continue;
    }
    const cleaned = raw.replace(/^export\s+/, "");
    const eqIdx = cleaned.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = cleaned.slice(0, eqIdx).trim();
    let val = cleaned.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    rows.push({ line: i + 1, section, key, value: val });
  }
  return rows;
}

export function createKvView(React, icons) {
  const h = React.createElement;

  return function KvView({ text, fileName }) {
    const isEnv = /(?:^|\/)\.env(?:\.|$)|\.env$/i.test(fileName || "");
    const [filter, setFilter] = React.useState("");
    const [masked, setMasked] = React.useState(isEnv);
    const entries = React.useMemo(() => parseKvEntries(text), [text]);
    const filtered = React.useMemo(() => {
      const q = filter.trim().toLowerCase();
      if (!q) return entries;
      return entries.filter(
        (e) =>
          e.key.toLowerCase().includes(q) ||
          e.section.toLowerCase().includes(q) ||
          (!masked && e.value.toLowerCase().includes(q)),
      );
    }, [entries, filter, masked]);

    return h(
      "div",
      { className: "bwv-col" },
      h(
        "div",
        { className: "bwv-subbar" },
        h(
          "div",
          { className: "bwv-search-wrap" },
          icons.search(),
          h("input", {
            type: "search",
            className: "bwv-search-input",
            placeholder: `Filter ${entries.length} keys…`,
            value: filter,
            onChange: (e) => setFilter(e.target.value),
          }),
        ),
        isEnv
          ? h(
              "button",
              {
                type: "button",
                className: "bwv-btn bwv-btn-ghost",
                onClick: () => setMasked((v) => !v),
              },
              masked ? "Reveal values" : "Mask values",
            )
          : null,
        h("span", { className: "bwv-meta" }, `${filtered.length} keys`),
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
            h("tr", null, h("th", null, "Key"), h("th", null, "Value")),
          ),
          h(
            "tbody",
            null,
            filtered.slice(0, 500).map((e) =>
              h(
                "tr",
                { key: `${e.line}:${e.key}` },
                h(
                  "td",
                  { style: { fontFamily: "var(--font-mono, monospace)", whiteSpace: "nowrap" } },
                  e.section ? `${e.section}.${e.key}` : e.key,
                ),
                h(
                  "td",
                  { style: { fontFamily: "var(--font-mono, monospace)", wordBreak: "break-all" } },
                  masked ? "••••••••" : e.value,
                ),
              ),
            ),
          ),
        ),
      ),
    );
  };
}

function detectLogLevel(line) {
  if (/\b(?:FATAL|CRIT|CRITICAL|ERROR|ERR|PANIC|EXCEPTION)\b|"level"\s*:\s*(?:"(?:error|fatal)"|50|60)/i.test(line)) {
    return "error";
  }
  if (/\b(?:WARN|WARNING)\b|"level"\s*:\s*(?:"warn"|40)/i.test(line)) return "warn";
  if (/\b(?:DEBUG|TRACE)\b|"level"\s*:\s*(?:"(?:debug|trace)"|10|20)/i.test(line)) return "debug";
  if (/\bINFO\b|"level"\s*:\s*(?:"info"|30)/i.test(line)) return "info";
  return "other";
}

/** Filterable log viewer with severity chips, deferred search, wrap toggle, and lazy inline JSON expansion. */
export function createLogView(React, icons) {
  const h = React.createElement;
  const LEVELS = ["all", "error", "warn", "info", "debug"];

  return function LogView({ text }) {
    const [level, setLevel] = React.useState("all");
    const [query, setQuery] = React.useState("");
    const deferredQuery = useDeferredFilter(React, query);
    const [wrap, setWrap] = React.useState(false);
    const [expanded, setExpanded] = React.useState(() => new Map()); // lineNo -> formatted JSON string
    const [limit, setLimit] = React.useState(500);

    const parsedLines = React.useMemo(() => {
      const rawLines = String(text || "").replace(/\r\n/g, "\n").split("\n");
      return rawLines.map((line, i) => {
        const clean = line.replace(ANSI_RE, "");
        const trimmed = clean.trim();
        const maybeJson = trimmed.length >= 2 && trimmed[0] === "{" && trimmed[trimmed.length - 1] === "}";
        return { lineNo: i + 1, text: clean, lower: clean.toLowerCase(), trimmed, level: detectLogLevel(clean), maybeJson };
      });
    }, [text]);

    React.useEffect(() => {
      setExpanded(new Map());
    }, [parsedLines]);

    const counts = React.useMemo(() => {
      const c = { all: parsedLines.length, error: 0, warn: 0, info: 0, debug: 0 };
      for (const l of parsedLines) {
        if (l.level in c) c[l.level]++;
      }
      return c;
    }, [parsedLines]);

    const filtered = React.useMemo(() => {
      const q = deferredQuery.toLowerCase();
      return parsedLines.filter((item) => {
        if (level !== "all" && item.level !== level) return false;
        if (q && !item.lower.includes(q)) return false;
        return true;
      });
    }, [parsedLines, level, deferredQuery]);

    const toggleJsonLine = (item) => {
      setExpanded((prev) => {
        const next = new Map(prev);
        if (next.has(item.lineNo)) {
          next.delete(item.lineNo);
          return next;
        }
        try {
          next.set(item.lineNo, JSON.stringify(JSON.parse(item.trimmed), null, 2));
          return next;
        } catch {
          return prev;
        }
      });
    };

    const visible = filtered.slice(0, limit);

    return h(
      "div",
      { className: "bwv-col" },
      h(
        "div",
        { className: "bwv-subbar bwv-subbar-wrap" },
        h(
          "div",
          { className: "bwv-search-wrap" },
          icons.search(),
          h("input", {
            type: "search",
            className: "bwv-search-input",
            placeholder: "Filter log lines…",
            value: query,
            onChange: (e) => {
              setQuery(e.target.value);
              setLimit(500);
            },
          }),
        ),
        h(
          "div",
          { className: "bwv-row" },
          LEVELS.map((lvl) =>
            h(
              "button",
              {
                key: lvl,
                type: "button",
                className: `bwv-btn ${level === lvl ? "bwv-btn-active" : "bwv-btn-ghost"}`,
                onClick: () => setLevel(lvl),
              },
              `${lvl.toUpperCase()}${counts[lvl] > 0 && lvl !== "all" ? ` (${counts[lvl]})` : ""}`,
            ),
          ),
          h(
            "button",
            {
              type: "button",
              className: `bwv-btn ${wrap ? "bwv-btn-active" : "bwv-btn-ghost"}`,
              onClick: () => setWrap((v) => !v),
            },
            "Wrap",
          ),
        ),
      ),
      h(
        "div",
        { className: "bwv-scroll bwv-scroll-flush" },
        visible.map((item) => {
          const prettyJson = expanded.get(item.lineNo);
          const isOpen = prettyJson !== undefined;
          return h(
            "div",
            {
              key: item.lineNo,
              className: `bwv-log-row bwv-log-${item.level}`,
              style: { whiteSpace: wrap ? "pre-wrap" : "pre" },
            },
            h("span", { className: "bwv-log-num" }, item.lineNo),
            item.maybeJson
              ? h(
                  "button",
                  {
                    type: "button",
                    className: "bwv-json-toggle",
                    onClick: () => toggleJsonLine(item),
                  },
                  isOpen ? "▾" : "▸",
                )
              : null,
            h("span", { className: "bwv-log-text" }, isOpen ? prettyJson : item.text || " "),
          );
        }),
        filtered.length > limit
          ? h(
              "div",
              { className: "bwv-row", style: { padding: "10px", justifyContent: "center" } },
              h(
                "button",
                { type: "button", className: "bwv-btn", onClick: () => setLimit((n) => n + 500) },
                `Show 500 more (${filtered.length - limit} remaining)`,
              ),
            )
          : null,
      ),
    );
  };
}

function setOwnProp(obj, key, value) {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

function decodePlistNode(node) {
  const tag = node.tagName;
  if (tag === "dict") {
    const obj = {};
    const children = Array.from(node.children);
    for (let i = 0; i < children.length; i += 2) {
      const keyNode = children[i];
      const valNode = children[i + 1];
      if (keyNode?.tagName === "key" && valNode) {
        setOwnProp(obj, keyNode.textContent || "", decodePlistNode(valNode));
      }
    }
    return obj;
  }
  if (tag === "array") return Array.from(node.children).map(decodePlistNode);
  if (tag === "true") return true;
  if (tag === "false") return false;
  if (tag === "integer" || tag === "real") return Number(node.textContent || 0);
  return node.textContent || "";
}

function xmlElementToObject(el) {
  const children = Array.from(el.children);
  const attrs = Array.from(el.attributes || []);
  if (children.length === 0 && attrs.length === 0) return (el.textContent || "").trim();
  const out = {};
  for (const attr of attrs) setOwnProp(out, `@${attr.name}`, attr.value);
  for (const child of children) {
    const key = child.tagName;
    const val = xmlElementToObject(child);
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      if (!Array.isArray(out[key])) setOwnProp(out, key, [out[key]]);
      out[key].push(val);
    } else {
      setOwnProp(out, key, val);
    }
  }
  const ownText = Array.from(el.childNodes)
    .filter((n) => n.nodeType === 3)
    .map((n) => n.nodeValue || "")
    .join("")
    .trim();
  if (ownText) setOwnProp(out, "#text", ownText);
  return out;
}

/** Converts XML / Apple `.plist` into a collapsible tree rendered by JsonViewer. */
export function parseXmlToTree(text) {
  if (typeof DOMParser === "undefined") return { ok: false, data: null };
  try {
    const doc = new DOMParser().parseFromString(text, "application/xml");
    if (doc.getElementsByTagName("parsererror").length > 0) return { ok: false, data: null };
    const root = doc.documentElement;
    if (root.tagName === "plist" && root.children[0]) {
      return { ok: true, data: decodePlistNode(root.children[0]) };
    }
    const wrapped = {};
    setOwnProp(wrapped, root.tagName, xmlElementToObject(root));
    return { ok: true, data: wrapped };
  } catch {
    return { ok: false, data: null };
  }
}

/** Jupyter Notebook (`.ipynb`) renderer using Buzz Markdown + monospace code cells + bounded safe outputs. */
export function createNotebookView(React, { ctx, sanitizeHtml = sanitizeHtmlForSandbox } = {}) {
  const h = React.createElement;

  return function NotebookView({
    text,
    openLink,
    maxCells = MAX_NOTEBOOK_CELLS,
    maxOutputsPerCell = MAX_NOTEBOOK_OUTPUTS_PER_CELL,
    maxLiveIframes = MAX_NOTEBOOK_LIVE_IFRAMES,
  }) {
    const parsed = React.useMemo(() => {
      try {
        const nb = JSON.parse(text);
        if (!nb || !Array.isArray(nb.cells)) return null;
        return nb;
      } catch {
        return null;
      }
    }, [text]);

    const initialView = () => ({
      text,
      visibleCells: maxCells,
      outputsByCell: {},
      manualIframes: [],
    });
    const [viewState, setViewState] = React.useState(initialView);

    React.useEffect(() => {
      setViewState((prev) => (prev.text === text ? prev : initialView()));
    }, [text, maxCells]);

    if (!parsed) {
      return h("div", { className: "bwv-error", role: "alert" }, "Invalid Jupyter notebook JSON.");
    }

    const activeView = viewState.text === text ? viewState : initialView();
    const totalCells = parsed.cells.length;
    const cellLimit = Math.min(totalCells, activeView.visibleCells);

    const visibleHtmlKeys = [];
    const visibleHtmlSet = new Set();
    for (let idx = 0; idx < cellLimit; idx++) {
      const cell = parsed.cells[idx];
      if (!cell || typeof cell !== "object" || cell.cell_type === "markdown") continue;
      if (!Array.isArray(cell.outputs) || cell.outputs.length === 0) continue;
      const outLimit = Math.min(cell.outputs.length, activeView.outputsByCell[idx] ?? maxOutputsPerCell);
      for (let oi = 0; oi < outLimit; oi++) {
        if (isNotebookHtmlOutput(cell.outputs[oi])) {
          const htmlKey = `${idx}:${oi}`;
          visibleHtmlKeys.push(htmlKey);
          visibleHtmlSet.add(htmlKey);
        }
      }
    }

    const liveIframeSet = new Set();
    const activeManual = activeView.manualIframes.filter((k) => visibleHtmlSet.has(k));
    const manualStart = Math.max(0, activeManual.length - maxLiveIframes);
    for (let i = manualStart; i < activeManual.length; i++) {
      liveIframeSet.add(activeManual[i]);
    }
    for (let i = 0; i < visibleHtmlKeys.length && liveIframeSet.size < maxLiveIframes; i++) {
      liveIframeSet.add(visibleHtmlKeys[i]);
    }

    const updateView = (updater) => {
      setViewState((prev) => {
        const base = prev.text === text ? prev : initialView();
        return updater(base);
      });
    };

    const showMoreCells = () => {
      updateView((base) => ({ ...base, visibleCells: base.visibleCells + maxCells }));
    };

    const showMoreOutputs = (cellIdx) => {
      updateView((base) => ({
        ...base,
        outputsByCell: {
          ...base.outputsByCell,
          [cellIdx]: (base.outputsByCell[cellIdx] ?? maxOutputsPerCell) + maxOutputsPerCell,
        },
      }));
    };

    const openHtmlPreview = (htmlKey) => {
      updateView((base) => {
        const nextManual = base.manualIframes.filter((k) => k !== htmlKey);
        nextManual.push(htmlKey);
        if (nextManual.length > maxLiveIframes) {
          nextManual.splice(0, nextManual.length - maxLiveIframes);
        }
        return { ...base, manualIframes: nextManual };
      });
    };

    const HostMarkdown = ctx?.conversation?.ui?.Markdown;
    const kernel = parsed.metadata?.kernelspec?.display_name || parsed.metadata?.language_info?.name || "Python";
    const joinSource = (src) => (Array.isArray(src) ? src.join("") : String(src || ""));

    const renderOutput = (cellIdx, out, oi) => {
      if (!out || typeof out !== "object") return null;
      if (out.output_type === "stream") {
        return h("pre", { key: oi, className: "bwv-nb-output" }, joinSource(out.text).replace(ANSI_RE, ""));
      }
      if (out.output_type === "error") {
        const trace = Array.isArray(out.traceback)
          ? out.traceback.join("\n").replace(ANSI_RE, "")
          : `${out.ename || "Error"}: ${out.evalue || ""}`;
        return h("pre", { key: oi, className: "bwv-nb-output bwv-nb-error" }, trace);
      }
      const data = out.data || {};
      if (data["image/png"]) {
        const b64 = joinSource(data["image/png"]).replace(/\s+/g, "");
        return h("img", { key: oi, className: "bwv-nb-img", src: `data:image/png;base64,${b64}`, alt: "Cell output" });
      }
      if (data["image/jpeg"]) {
        const b64 = joinSource(data["image/jpeg"]).replace(/\s+/g, "");
        return h("img", { key: oi, className: "bwv-nb-img", src: `data:image/jpeg;base64,${b64}`, alt: "Cell output" });
      }
      if (data["text/html"]) {
        const htmlKey = `${cellIdx}:${oi}`;
        if (!liveIframeSet.has(htmlKey)) {
          return h(
            "div",
            { key: oi, className: "bwv-nb-output bwv-row", style: { justifyContent: "space-between", gap: "var(--space-2)" } },
            h("span", { className: "bwv-muted" }, `HTML preview paused (showing up to ${maxLiveIframes} live frames)`),
            h(
              "button",
              {
                type: "button",
                className: "bwv-btn",
                onClick: () => openHtmlPreview(htmlKey),
              },
              "Preview HTML",
            ),
          );
        }
        return h("iframe", {
          key: oi,
          className: "bwv-nb-iframe",
          sandbox: "",
          srcDoc: sanitizeHtml(joinSource(data["text/html"])),
          title: "Notebook HTML output",
        });
      }
      if (data["text/plain"]) {
        return h("pre", { key: oi, className: "bwv-nb-output" }, joinSource(data["text/plain"]).replace(ANSI_RE, ""));
      }
      return null;
    };

    const renderedCells = [];
    for (let idx = 0; idx < cellLimit; idx++) {
      const cell = parsed.cells[idx];
      if (!cell || typeof cell !== "object") continue;
      const src = joinSource(cell.source);
      if (cell.cell_type === "markdown") {
        renderedCells.push(
          h(
            "div",
            { key: idx, className: "bwv-nb-cell bwv-nb-md" },
            HostMarkdown
              ? h(HostMarkdown, { content: src, scale: "document", openLink })
              : h("pre", { className: "bwv-raw-diff" }, src),
          ),
        );
        continue;
      }
      let outputsEl = null;
      if (Array.isArray(cell.outputs) && cell.outputs.length > 0) {
        const outLimit = Math.min(cell.outputs.length, activeView.outputsByCell[idx] ?? maxOutputsPerCell);
        const renderedOutputs = [];
        for (let oi = 0; oi < outLimit; oi++) {
          renderedOutputs.push(renderOutput(idx, cell.outputs[oi], oi));
        }
        if (cell.outputs.length > outLimit) {
          const remaining = cell.outputs.length - outLimit;
          renderedOutputs.push(
            h(
              "button",
              {
                key: "more-outputs",
                type: "button",
                className: "bwv-btn",
                style: { marginTop: "var(--space-1)" },
                onClick: () => showMoreOutputs(idx),
              },
              `Show ${Math.min(remaining, maxOutputsPerCell)} more outputs (${remaining} remaining)`,
            ),
          );
        }
        outputsEl = h("div", { className: "bwv-nb-outputs" }, renderedOutputs);
      }
      renderedCells.push(
        h(
          "div",
          { key: idx, className: "bwv-nb-cell bwv-nb-code" },
          h(
            "div",
            { className: "bwv-nb-cell-head" },
            `In [${cell.execution_count ?? " "}]`,
          ),
          h("pre", { className: "bwv-raw-diff" }, src),
          outputsEl,
        ),
      );
    }

    const remainingCells = totalCells - cellLimit;
    const cellSummary =
      remainingCells > 0 ? `showing ${cellLimit} of ${totalCells} cells` : `${totalCells} cells`;

    return h(
      "div",
      { className: "bwv-scroll" },
      h("div", { className: "bwv-muted", style: { marginBottom: "10px" } }, `${kernel} · ${cellSummary}`),
      renderedCells,
      remainingCells > 0
        ? h(
            "button",
            {
              type: "button",
              className: "bwv-btn",
              style: { marginTop: "var(--space-2)" },
              onClick: showMoreCells,
            },
            `Show ${Math.min(remainingCells, maxCells)} more cells (${remainingCells} remaining)`,
          )
        : null,
    );
  };
}

/** Archive explorer (`.zip`, `.tar`, `.tar.gz`, `.tgz`) with inline preview of clicked text/image entries. */
export function createArchiveView(React, icons) {
  const h = React.createElement;

  return function ArchiveView({ bytes, fileName }) {
    const [entries, setEntries] = React.useState(null);
    const [error, setError] = React.useState("");
    const [filter, setFilter] = React.useState("");
    const [preview, setPreview] = React.useState(null);
    const mountedRef = React.useRef(true);
    const reqSeqRef = React.useRef(0);

    React.useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        reqSeqRef.current++;
      };
    }, []);

    React.useEffect(() => {
      let cancelled = false;
      reqSeqRef.current++;
      setEntries(null);
      setError("");
      setPreview(null);
      parseArchiveBytes(bytes, fileName)
        .then((list) => {
          if (!cancelled) setEntries(list);
        })
        .catch((err) => {
          if (!cancelled) setError(err instanceof Error ? err.message : String(err));
        });
      return () => {
        cancelled = true;
      };
    }, [bytes, fileName]);

    React.useEffect(
      () => () => {
        if (preview?.blobUrl) URL.revokeObjectURL(preview.blobUrl);
      },
      [preview],
    );

    const openEntry = async (entry) => {
      if (entry.isDir) return;
      const seq = ++reqSeqRef.current;
      try {
        const data = await entry.loadBytes();
        if (!mountedRef.current || reqSeqRef.current !== seq) return;
        const kind = classifyPath(entry.name);
        if (kind === "image" || kind === "svg") {
          const blobUrl = URL.createObjectURL(new Blob([data], { type: mimeForPath(entry.name) }));
          setPreview({ name: entry.name, kind: "image", blobUrl });
        } else {
          const text = UTF8_DECODER.decode(data);
          setPreview({ name: entry.name, kind: "text", text: text.slice(0, 200_000) });
        }
      } catch (err) {
        if (!mountedRef.current || reqSeqRef.current !== seq) return;
        setPreview({ name: entry.name, kind: "error", error: err instanceof Error ? err.message : String(err) });
      }
    };

    if (error) return h("div", { className: "bwv-error", role: "alert" }, error);
    if (!entries) return h("div", { className: "bwv-empty" }, `Reading archive ${fileName}…`);

    const q = filter.trim().toLowerCase();
    const visible = q ? entries.filter((e) => e.name.toLowerCase().includes(q)) : entries;

    return h(
      "div",
      { className: "bwv-col" },
      h(
        "div",
        { className: "bwv-subbar" },
        h(
          "div",
          { className: "bwv-search-wrap" },
          icons.search(),
          h("input", {
            type: "search",
            className: "bwv-search-input",
            placeholder: `Filter ${entries.length} entries…`,
            value: filter,
            onChange: (e) => setFilter(e.target.value),
          }),
        ),
        preview
          ? h(
              "button",
              {
                type: "button",
                className: "bwv-btn",
                onClick: () => {
                  reqSeqRef.current++;
                  setPreview(null);
                },
              },
              "← Back to archive",
            )
          : h("span", { className: "bwv-meta" }, `${visible.length} entries`),
      ),
      preview
        ? h(
            "div",
            { className: "bwv-scroll" },
            h("div", { className: "bwv-title", style: { marginBottom: "8px" } }, preview.name),
            preview.kind === "error"
              ? h("div", { className: "bwv-error" }, preview.error)
              : preview.kind === "image"
                ? h("img", { src: preview.blobUrl, alt: preview.name, style: { maxWidth: "100%" } })
                : h("pre", { className: "bwv-raw-diff" }, preview.text),
          )
        : h(
            "div",
            { className: "bwv-scroll bwv-scroll-flush" },
            h(
              "table",
              { className: "bwv-csv-table" },
              h("thead", null, h("tr", null, h("th", null, "Entry"), h("th", null, "Size"))),
              h(
                "tbody",
                null,
                visible.slice(0, 500).map((entry) =>
                  h(
                    "tr",
                    {
                      key: entry.name,
                      style: entry.isDir ? undefined : { cursor: "pointer" },
                      onClick: entry.isDir ? undefined : () => void openEntry(entry),
                    },
                    h("td", { style: { fontFamily: "var(--font-mono, monospace)" } }, entry.name),
                    h("td", { style: { whiteSpace: "nowrap" } }, entry.isDir ? "dir" : formatBytes(entry.size)),
                  ),
                ),
              ),
            ),
          ),
    );
  };
}

/** Word `.docx` preview extracting headings, paragraphs, and tables cleanly. */
export function createDocxView(React, { parseDocx = parseDocxPreview } = {}) {
  const h = React.createElement;

  return function DocxView({ bytes, fileName }) {
    const [blocks, setBlocks] = React.useState(null);
    const [error, setError] = React.useState("");

    React.useEffect(() => {
      let cancelled = false;
      setBlocks(null);
      setError("");
      parseDocx(bytes)
        .then((res) => {
          if (!cancelled) setBlocks(res);
        })
        .catch((err) => {
          if (!cancelled) setError(err instanceof Error ? err.message : String(err));
        });
      return () => {
        cancelled = true;
      };
    }, [bytes]);

    if (error) return h("div", { className: "bwv-error", role: "alert" }, error);
    if (!blocks) return h("div", { className: "bwv-empty" }, `Reading ${fileName}…`);
    if (blocks.length === 0 && !blocks.truncated) {
      return h("div", { className: "bwv-empty" }, "No readable text found in document.");
    }

    const isTruncated = Boolean(blocks.truncated);
    return h(
      "div",
      { className: "bwv-col" },
      isTruncated
        ? h(
            "div",
            { className: "bwv-subbar", role: "status" },
            h(
              "span",
              { className: "bwv-muted" },
              "Preview truncated to stay responsive — open in system app to view the full document.",
            ),
          )
        : null,
      h(
        "div",
        { className: "bwv-scroll bwv-docx" },
        blocks.map((block, i) => {
          if (block.kind === "heading") {
            const tag = `h${Math.min(4, Math.max(1, block.level || 2))}`;
            return h(tag, { key: i }, block.text);
          }
          if (block.kind === "table") {
            return h(
              "table",
              { key: i, className: "bwv-csv-table", style: { margin: "10px 0" } },
              h(
                "tbody",
                null,
                block.rows.map((r, ri) => h("tr", { key: ri }, r.map((cell, ci) => h("td", { key: ci }, cell)))),
              ),
            );
          }
          return h("p", { key: i }, block.text);
        }),
      ),
    );
  };
}

/** Excel `.xlsx` preview with sheet tabs feeding into sortable CsvView. */
export function createXlsxView(React, { CsvView }) {
  const h = React.createElement;

  return function XlsxView({ bytes, fileName }) {
    const [sheets, setSheets] = React.useState(null);
    const [activeIdx, setActiveIdx] = React.useState(0);
    const [error, setError] = React.useState("");

    React.useEffect(() => {
      let cancelled = false;
      setSheets(null);
      setActiveIdx(0);
      setError("");
      parseXlsxSheets(bytes)
        .then((res) => {
          if (!cancelled) setSheets(res);
        })
        .catch((err) => {
          if (!cancelled) setError(err instanceof Error ? err.message : String(err));
        });
      return () => {
        cancelled = true;
      };
    }, [bytes]);

    if (error) return h("div", { className: "bwv-error", role: "alert" }, error);
    if (!sheets) return h("div", { className: "bwv-empty" }, `Reading ${fileName}…`);
    if (sheets.length === 0) return h("div", { className: "bwv-empty" }, "No worksheets found.");

    const current = sheets[activeIdx] || sheets[0];
    const isTruncated = Boolean(current?.truncated || sheets.truncated);
    return h(
      "div",
      { className: "bwv-col" },
      sheets.length > 1
        ? h(
            "div",
            { className: "bwv-subbar", style: { gap: "4px", justifyContent: "flex-start", overflowX: "auto" } },
            sheets.map((s, idx) =>
              h(
                "button",
                {
                  key: s.name,
                  type: "button",
                  className: `bwv-btn ${idx === activeIdx ? "bwv-btn-active" : "bwv-btn-ghost"}`,
                  onClick: () => setActiveIdx(idx),
                },
                s.name,
              ),
            ),
          )
        : null,
      isTruncated
        ? h(
            "div",
            { className: "bwv-subbar", role: "status" },
            h(
              "span",
              { className: "bwv-muted" },
              "Preview truncated to stay responsive — open in system app to view the full workbook.",
            ),
          )
        : null,
      h(CsvView, { rows: current.rows }),
    );
  };
}
