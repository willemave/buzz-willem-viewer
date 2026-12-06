import { useCopyFeedback, useDeferredFilter } from "./hooks.js";
import { createIcons } from "./icons.js";

export { useDeferredFilter };

const MAX_CSV_PARSE_ROWS = 2000;
const MAX_CSV_PARSE_COLS = 200;
const MAX_CSV_PARSE_CELLS = 50_000;
const CSV_PAGE_SIZE = 300;
const MAX_JSONL_RECORDS = 10_000;
const MAX_JSON_CHILDREN = 200;
const WIDE_JSON_EXPAND_LIMIT = 20;
const MAX_AUTO_EXPAND_DEPTH = 4;
const MAX_AUTO_EXPAND_CHILDREN = 100;
const MAX_AUTO_EXPAND_ROWS = 1500;

/** Parses CSV/TSV text with RFC-4180 quote handling (mid-cell quotes stay literal) and row/column/cell budgets. */
export function parseCsvDetailed(text, delimiter = ",", limits = {}) {
  const maxRows = typeof limits === "number" ? limits : (limits.maxRows ?? MAX_CSV_PARSE_ROWS);
  const maxCols = typeof limits === "number" ? MAX_CSV_PARSE_COLS : (limits.maxCols ?? MAX_CSV_PARSE_COLS);
  const maxCells = typeof limits === "number" ? MAX_CSV_PARSE_CELLS : (limits.maxCells ?? MAX_CSV_PARSE_CELLS);

  const rows = [];
  let row = [];
  let cell = "";
  let inQuotes = false;
  let atFieldStart = true;
  let skippingRowCols = false;
  let totalCells = 0;
  let truncatedRows = false;
  let truncatedCols = false;
  let truncatedCells = false;

  const pushCell = (val) => {
    if (totalCells >= maxCells) {
      truncatedCells = true;
      return false;
    }
    row.push(val);
    totalCells++;
    return true;
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        if (!skippingRowCols) cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else if (!skippingRowCols) {
        cell += ch;
      }
    } else if (ch === '"' && atFieldStart) {
      inQuotes = true;
      atFieldStart = false;
    } else if (ch === delimiter) {
      if (!skippingRowCols) {
        if (!pushCell(cell)) {
          if (row.length > 0) rows.push(row);
          row = [];
          break;
        }
        cell = "";
        if (row.length >= maxCols) {
          truncatedCols = true;
          skippingRowCols = true;
        } else if (totalCells >= maxCells) {
          truncatedCells = true;
          rows.push(row);
          row = [];
          break;
        }
      }
      atFieldStart = true;
    } else if (ch === "\n") {
      if (!skippingRowCols) {
        if (!pushCell(cell)) {
          if (row.length > 0) rows.push(row);
          row = [];
          break;
        }
      }
      rows.push(row);
      row = [];
      cell = "";
      skippingRowCols = false;
      atFieldStart = true;
      if (i + 1 < text.length) {
        if (rows.length >= maxRows) {
          truncatedRows = true;
          break;
        }
        if (totalCells >= maxCells) {
          truncatedCells = true;
          break;
        }
      }
    } else if (ch !== "\r") {
      if (!skippingRowCols) cell += ch;
      atFieldStart = false;
    }
  }
  if (!truncatedRows && !truncatedCells) {
    if (skippingRowCols) {
      if (row.length > 0) rows.push(row);
    } else if (cell.length > 0 || row.length > 0 || !atFieldStart) {
      if (pushCell(cell) || row.length > 0) rows.push(row);
    }
  }
  const truncated = truncatedRows || truncatedCols || truncatedCells;
  return { rows, truncated, truncatedRows, truncatedCols, truncatedCells, totalCells };
}

export function parseCsv(text, delimiter = ",") {
  return parseCsvDetailed(text, delimiter).rows;
}

/** Strips // comments, /* block comments * /, and trailing commas so JSONC / tsconfig.json parses cleanly. */
export function stripJsonComments(raw) {
  let out = "";
  let inString = false;
  let escape = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n") i++;
      if (i < raw.length) out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += ch;
  }
  // Remove trailing commas before closing } or ] outside strings.
  let cleaned = "";
  inString = false;
  escape = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (inString) {
      cleaned += ch;
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === "}" || out[j] === "]") continue;
    }
    cleaned += ch;
  }
  return cleaned;
}

function parseJsonLines(raw, { tolerant = false } = {}) {
  const lines = raw.split(/\r?\n/);
  const records = [];
  let truncated = false;
  let parsedCount = 0;
  let rawCount = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (records.length >= MAX_JSONL_RECORDS) {
      truncated = true;
      break;
    }
    try {
      records.push(JSON.parse(trimmed));
      parsedCount++;
    } catch (err) {
      if (!tolerant) {
        return {
          ok: false,
          format: "jsonl",
          data: null,
          truncated: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
      records.push({ _raw: trimmed });
      rawCount++;
    }
  }
  if (records.length === 0 || (tolerant && parsedCount === 0)) {
    return { ok: false, format: "jsonl", data: null, truncated: false, error: "Empty JSONL file." };
  }
  if (tolerant && parsedCount < rawCount) {
    return { ok: false, format: "jsonl", data: null, truncated: false, error: "Mostly non-JSON lines." };
  }
  return { ok: true, format: "jsonl", data: records, truncated, error: "" };
}

/** Parses standard JSON, JSONC (comments/trailing commas), or newline-delimited JSON (.jsonl / .ndjson). */
export function parseJsonContent(text, fileName = "") {
  const raw = typeof text === "string" ? text.trim() : "";
  if (!raw) return { ok: false, format: "json", data: null, truncated: false, error: "Empty JSON file." };

  const isLineExt = /\.(?:jsonl|ndjson)$/i.test(fileName);
  if (isLineExt) {
    const strict = parseJsonLines(raw);
    if (strict.ok) return strict;
    const tolerant = parseJsonLines(raw, { tolerant: true });
    if (tolerant.ok) return tolerant;
  }

  try {
    return { ok: true, format: "json", data: JSON.parse(raw), truncated: false, error: "" };
  } catch (err) {
    // Support JSONC (tsconfig.json, .jsonc, .json5-style comments & trailing commas).
    if (raw.includes("//") || raw.includes("/*") || /,\s*[}\]]/.test(raw)) {
      try {
        return { ok: true, format: "json", data: JSON.parse(stripJsonComments(raw)), truncated: false, error: "" };
      } catch {
        // Fall through to JSONL probe.
      }
    }
    if (raw.includes("\n")) {
      const lineResult = parseJsonLines(raw);
      if (lineResult.ok) return lineResult;
    }
    return {
      ok: false,
      format: "json",
      data: null,
      truncated: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Recursively filters a JSON value by case-insensitive key or primitive value substring. */
export function filterJsonValue(value, query) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return { matched: true, value };

  function walk(node, key) {
    if (key !== undefined && String(key).toLowerCase().includes(q)) {
      return { matched: true, value: node };
    }
    if (node === null || typeof node !== "object") {
      const text = typeof node === "string" ? node : String(node);
      return text.toLowerCase().includes(q)
        ? { matched: true, value: node }
        : { matched: false, value: undefined };
    }
    if (Array.isArray(node)) {
      const kept = [];
      for (let i = 0; i < node.length; i++) {
        const child = walk(node[i], undefined);
        if (child.matched) kept.push(child.value);
      }
      return kept.length > 0 ? { matched: true, value: kept } : { matched: false, value: undefined };
    }
    const kept = {};
    let count = 0;
    for (const [k, v] of Object.entries(node)) {
      const child = walk(v, k);
      if (child.matched) {
        Object.defineProperty(kept, k, {
          value: child.value,
          enumerable: true,
          configurable: true,
          writable: true,
        });
        count++;
      }
    }
    return count > 0 ? { matched: true, value: kept } : { matched: false, value: undefined };
  }

  return walk(value, undefined);
}

function summarizeJsonRoot(data, format) {
  if (format === "jsonl" && Array.isArray(data)) {
    return `JSONL · ${data.length} ${data.length === 1 ? "record" : "records"}`;
  }
  if (Array.isArray(data)) {
    return `Array · ${data.length} ${data.length === 1 ? "item" : "items"}`;
  }
  if (data !== null && typeof data === "object") {
    const count = Object.keys(data).length;
    return `Object · ${count} ${count === 1 ? "key" : "keys"}`;
  }
  return typeof data;
}

/** Returns whether a JSON branch should start expanded under the default depth heuristic. */
export function shouldDefaultExpandJsonNode(depth, totalCount, parentCount = 0) {
  if (depth === 0) return true;
  if (depth === 1) return parentCount <= WIDE_JSON_EXPAND_LIMIT && totalCount <= WIDE_JSON_EXPAND_LIMIT;
  return false;
}

const jsonValueIds = new WeakMap();
let nextJsonValueId = 1;

function getJsonValueId(value) {
  if (value === null || typeof value !== "object") return `p:${typeof value}:${String(value)}`;
  let id = jsonValueIds.get(value);
  if (!id) {
    id = nextJsonValueId++;
    jsonValueIds.set(value, id);
  }
  return `o:${id}`;
}

function countRenderedChildren(totalCount, pageSize) {
  const shown = Math.min(totalCount, pageSize);
  return shown + (totalCount > pageSize ? 1 : 0);
}

function shouldExpandForMode(mode, depth, totalCount, parentCount) {
  if (mode === "none") return depth === 0;
  if (mode === "all") {
    return depth <= MAX_AUTO_EXPAND_DEPTH && parentCount <= MAX_AUTO_EXPAND_CHILDREN;
  }
  return shouldDefaultExpandJsonNode(depth, totalCount, parentCount);
}

/**
 * Precomputes which JSON container nodes start expanded under a shared visible-row budget.
 * Reserves space for each branch's immediately mounted children (plus any "Show more" row)
 * before opening it so aggregate DOM size stays bounded under Expand and search filtering.
 */
export function buildJsonExpandPlan(value, mode = "default", limits = {}) {
  const maxRows = typeof limits === "number" ? limits : (limits.maxRows ?? MAX_AUTO_EXPAND_ROWS);
  const pageSize = typeof limits === "number" ? MAX_JSON_CHILDREN : (limits.pageSize ?? MAX_JSON_CHILDREN);
  const expanded = new WeakSet();

  if (value === null || typeof value !== "object") {
    return { expanded, visibleRows: 1, budgetExhausted: false, maxRows };
  }

  const enqueueChildren = (queue, node, keys, depth, totalCount) => {
    const limit = Math.min(totalCount, pageSize);
    if (keys === null) {
      for (let i = 0; i < limit; i++) {
        const child = node[i];
        if (child !== null && typeof child === "object") {
          queue.push({ node: child, depth, parentCount: totalCount });
        }
      }
      return;
    }
    for (let i = 0; i < limit; i++) {
      const child = node[keys[i]];
      if (child !== null && typeof child === "object") {
        queue.push({ node: child, depth, parentCount: totalCount });
      }
    }
  };

  const rootKeys = Array.isArray(value) ? null : Object.keys(value);
  const rootCount = rootKeys === null ? value.length : rootKeys.length;
  expanded.add(value);
  let visibleRows = 1 + countRenderedChildren(rootCount, pageSize);

  if (mode === "none") {
    return { expanded, visibleRows, budgetExhausted: false, maxRows };
  }

  const queue = [];
  enqueueChildren(queue, value, rootKeys, 1, rootCount);

  let budgetExhausted = false;
  for (let head = 0; head < queue.length; head++) {
    const { node, depth, parentCount } = queue[head];
    if (expanded.has(node)) continue;
    const keys = Array.isArray(node) ? null : Object.keys(node);
    const totalCount = keys === null ? node.length : keys.length;
    if (!shouldExpandForMode(mode, depth, totalCount, parentCount)) continue;

    const additionalRows = countRenderedChildren(totalCount, pageSize);
    if (visibleRows + additionalRows > maxRows) {
      budgetExhausted = true;
      continue;
    }

    expanded.add(node);
    visibleRows += additionalRows;
    enqueueChildren(queue, node, keys, depth + 1, totalCount);
  }

  return { expanded, visibleRows, budgetExhausted, maxRows };
}

/** Lazy JSON tree: primitive leaves render without hooks; branch nodes allocate lazily on expand. */
function createJsonTree(React) {
  const h = React.createElement;

  const JsonBranch = React.memo ? React.memo(JsonBranchInner) : JsonBranchInner;

  function renderValue(name, value, expandPlan, key, pageSize) {
    if (value === null || typeof value !== "object") {
      const cls =
        typeof value === "string"
          ? "bwv-json-str"
          : typeof value === "number"
            ? "bwv-json-num"
            : "bwv-json-bool";
      const prefix =
        name !== undefined ? h("span", { className: "bwv-json-key" }, `${JSON.stringify(name)}: `) : null;
      return h("div", { key }, prefix, h("span", { className: cls }, JSON.stringify(value)));
    }
    return h(JsonBranch, { key, name, value, expandPlan, pageSize });
  }

  function JsonBranchInner({ name, value, expandPlan, pageSize = MAX_JSON_CHILDREN }) {
    const isArr = Array.isArray(value);
    const objectKeys = isArr ? null : Object.keys(value);
    const totalCount = isArr ? value.length : objectKeys.length;
    const [open, setOpen] = React.useState(() => Boolean(expandPlan?.expanded?.has(value)));
    const [visibleLimit, setVisibleLimit] = React.useState(pageSize);

    const prefix =
      name !== undefined ? h("span", { className: "bwv-json-key" }, `${JSON.stringify(name)}: `) : null;
    const openBrace = isArr ? "[" : "{";
    const closeBrace = isArr ? "]" : "}";

    let children = null;
    if (open) {
      const items = [];
      if (isArr) {
        const limit = Math.min(value.length, visibleLimit);
        for (let i = 0; i < limit; i++) {
          items.push(renderValue(undefined, value[i], expandPlan, `i:${i}`, pageSize));
        }
      } else {
        const limit = Math.min(objectKeys.length, visibleLimit);
        for (let i = 0; i < limit; i++) {
          const k = objectKeys[i];
          items.push(renderValue(k, value[k], expandPlan, `k:${k}`, pageSize));
        }
      }
      if (totalCount > visibleLimit) {
        const remaining = totalCount - visibleLimit;
        items.push(
          h(
            "button",
            {
              key: "more",
              type: "button",
              className: "bwv-btn",
              style: { marginTop: "var(--space-1)" },
              onClick: () => setVisibleLimit((n) => n + pageSize),
            },
            `Show ${Math.min(remaining, pageSize)} more (${remaining} remaining)`,
          ),
        );
      }
      children = h("div", { className: "bwv-json-node" }, items);
    }

    return h(
      "div",
      null,
      h(
        "button",
        {
          type: "button",
          className: "bwv-json-toggle",
          "aria-label": open ? "Collapse" : "Expand",
          onClick: () => setOpen((v) => !v),
        },
        open ? "▾" : "▸",
      ),
      prefix,
      h("span", { className: "bwv-muted" }, `${openBrace}${totalCount}${closeBrace}`),
      children,
    );
  }

  return function JsonRoot({ value, expandPlan, pageSize = MAX_JSON_CHILDREN }) {
    return renderValue(undefined, value, expandPlan, "root", pageSize);
  };
}

/** Interactive JSON / JSONL viewer with deferred search filter, bounded expand/collapse, and Copy JSON. */
export function createJsonViewer(React, sharedIcons) {
  const h = React.createElement;
  const icons = sharedIcons || createIcons(React);
  const JsonRoot = createJsonTree(React);

  return function JsonViewer({
    data,
    format = "json",
    truncated = false,
    host,
    maxAutoExpandRows = MAX_AUTO_EXPAND_ROWS,
    pageSize = MAX_JSON_CHILDREN,
  }) {
    const [query, setQuery] = React.useState("");
    const deferredQuery = useDeferredFilter(React, query);
    const [manualExpand, setManualExpand] = React.useState(null);
    const [copied, copyText] = useCopyFeedback(React, 1600);

    React.useEffect(() => {
      setManualExpand((prev) =>
        prev && (prev.data !== data || prev.query !== deferredQuery) ? null : prev,
      );
    }, [data, deferredQuery]);

    const activeManual =
      manualExpand && manualExpand.data === data && manualExpand.query === deferredQuery
        ? manualExpand
        : null;
    const effectiveMode = activeManual ? activeManual.mode : deferredQuery ? "all" : "default";
    const viewKey = `${getJsonValueId(data)}\0${deferredQuery}\0${effectiveMode}\0${activeManual ? activeManual.rev : 0}`;

    const filtered = React.useMemo(() => filterJsonValue(data, deferredQuery), [data, deferredQuery]);
    const expandPlan = React.useMemo(
      () =>
        filtered.matched
          ? buildJsonExpandPlan(filtered.value, effectiveMode, { maxRows: maxAutoExpandRows, pageSize })
          : null,
      [filtered, effectiveMode, maxAutoExpandRows, pageSize],
    );
    const summaryLabel = React.useMemo(() => summarizeJsonRoot(data, format), [data, format]);

    const handleCopyJson = async () => {
      try {
        await copyText(host, JSON.stringify(filtered.matched ? filtered.value : data, null, 2));
      } catch {
        // Ignore stringify errors.
      }
    };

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
            placeholder: "Filter keys & values…",
            value: query,
            onChange: (e) => setQuery(e.target.value),
          }),
        ),
        h("span", { className: "bwv-meta" }, summaryLabel),
        h("span", { className: "bwv-sep", "aria-hidden": "true" }),
        h(
          "div",
          { className: "bwv-header-actions" },
          h(
            "button",
            {
              type: "button",
              className: "bwv-btn bwv-btn-ghost",
              onClick: () =>
                setManualExpand((prev) => ({
                  data,
                  query: deferredQuery,
                  mode: "all",
                  rev: (prev?.rev || 0) + 1,
                })),
            },
            "Expand",
          ),
          h(
            "button",
            {
              type: "button",
              className: "bwv-btn bwv-btn-ghost",
              onClick: () =>
                setManualExpand((prev) => ({
                  data,
                  query: deferredQuery,
                  mode: "none",
                  rev: (prev?.rev || 0) + 1,
                })),
            },
            "Collapse",
          ),
          h(
            "button",
            {
              type: "button",
              className: `bwv-btn bwv-btn-ghost ${copied ? "bwv-btn-success" : ""}`,
              title: copied ? "Copied JSON" : "Copy formatted JSON",
              onClick: () => void handleCopyJson(),
            },
            copied ? icons.check() : icons.copy(),
            copied ? "Copied" : "Copy",
          ),
        ),
      ),
      truncated
        ? h(
            "div",
            { className: "bwv-muted", style: { padding: "6px 10px 0" } },
            `Showing first ${MAX_JSONL_RECORDS.toLocaleString()} JSONL records.`,
          )
        : null,
      expandPlan?.budgetExhausted
        ? h(
            "div",
            { className: "bwv-muted", style: { padding: "6px 10px 0" } },
            `Expanded up to ${expandPlan.maxRows.toLocaleString()} rows; remaining branches stay collapsed until opened.`,
          )
        : null,
      filtered.matched
        ? h(
            "div",
            { className: "bwv-scroll bwv-json-tree" },
            h(JsonRoot, { key: viewKey, value: filtered.value, expandPlan, pageSize }),
          )
        : h("div", { className: "bwv-empty" }, `No JSON keys or values match “${deferredQuery}”.`),
    );
  };
}

function compareCells(a, b) {
  const sa = String(a ?? "").trim();
  const sb = String(b ?? "").trim();
  if (sa === sb) return 0;
  if (!sa) return 1;
  if (!sb) return -1;
  const na = Number(sa);
  const nb = Number(sb);
  if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  return sa.localeCompare(sb, undefined, { numeric: true, sensitivity: "base" });
}

/** Memoized, sortable CSV/TSV table preview (also accepts pre-parsed `rows` for spreadsheet sheets). */
export function createCsvView(React, sharedIcons) {
  const h = React.createElement;
  const icons = sharedIcons || createIcons(React);

  return function CsvView({ text, delimiter = ",", rows: providedRows }) {
    const [filter, setFilter] = React.useState("");
    const deferredFilter = useDeferredFilter(React, filter);
    const [sort, setSort] = React.useState({ col: -1, dir: 1 });
    const [pageLimit, setPageLimit] = React.useState(CSV_PAGE_SIZE);

    const parsed = React.useMemo(() => {
      if (Array.isArray(providedRows)) {
        return {
          rows: providedRows,
          truncated: false,
          truncatedRows: false,
          truncatedCols: false,
          truncatedCells: false,
          totalCells: 0,
        };
      }
      return parseCsvDetailed(text || "", delimiter);
    }, [providedRows, text, delimiter]);

    React.useEffect(() => {
      setSort({ col: -1, dir: 1 });
      setPageLimit(CSV_PAGE_SIZE);
    }, [parsed.rows]);

    const header = parsed.rows[0] || [];
    const dataRows = React.useMemo(() => parsed.rows.slice(1), [parsed.rows]);
    const colCount = React.useMemo(
      () => parsed.rows.reduce((max, r) => Math.max(max, r.length), 0),
      [parsed.rows],
    );
    const truncationNotice = React.useMemo(() => {
      if (!parsed.truncated) return "";
      const limits = [];
      if (parsed.truncatedRows) limits.push(`first ${MAX_CSV_PARSE_ROWS.toLocaleString()} rows`);
      if (parsed.truncatedCols) limits.push(`first ${MAX_CSV_PARSE_COLS.toLocaleString()} columns per row`);
      if (parsed.truncatedCells) limits.push(`first ${MAX_CSV_PARSE_CELLS.toLocaleString()} cells`);
      return limits.length > 0 ? `Preview truncated to ${limits.join(", ")}.` : "Preview truncated.";
    }, [parsed.truncated, parsed.truncatedRows, parsed.truncatedCols, parsed.truncatedCells]);

    const filteredRows = React.useMemo(() => {
      const q = deferredFilter.toLowerCase();
      const base = q ? dataRows.filter((r) => r.some((cell) => String(cell || "").toLowerCase().includes(q))) : dataRows;
      if (sort.col < 0) return base;
      return [...base].sort((a, b) => sort.dir * compareCells(a[sort.col], b[sort.col]));
    }, [dataRows, deferredFilter, sort]);

    const toggleSort = (colIdx) => {
      setSort((prev) =>
        prev.col === colIdx
          ? prev.dir === 1
            ? { col: colIdx, dir: -1 }
            : { col: -1, dir: 1 }
          : { col: colIdx, dir: 1 },
      );
    };

    const visibleRows = filteredRows.slice(0, pageLimit);
    const hasMore = filteredRows.length > pageLimit;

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
            placeholder: `Filter ${dataRows.length.toLocaleString()} rows…`,
            value: filter,
            onChange: (e) => {
              setFilter(e.target.value);
              setPageLimit(CSV_PAGE_SIZE);
            },
          }),
        ),
        h(
          "span",
          { className: "bwv-meta" },
          `${filteredRows.length.toLocaleString()}${parsed.truncatedRows || parsed.truncatedCells ? "+" : ""} rows · ${colCount}${parsed.truncatedCols ? "+" : ""} cols`,
        ),
      ),
      truncationNotice
        ? h(
            "div",
            { className: "bwv-muted", style: { padding: "6px 10px 0" } },
            truncationNotice,
          )
        : null,
      h(
        "div",
        { className: "bwv-scroll bwv-scroll-flush" },
        h(
          "table",
          { className: "bwv-csv-table" },
          h(
            "thead",
            null,
            h(
              "tr",
              null,
              header.map((col, ci) =>
                h(
                  "th",
                  {
                    key: ci,
                    className: "bwv-csv-th-sort",
                    title: "Click to sort column",
                    onClick: () => toggleSort(ci),
                  },
                  col,
                  sort.col === ci ? (sort.dir === 1 ? " ▲" : " ▼") : "",
                ),
              ),
            ),
          ),
          h(
            "tbody",
            null,
            visibleRows.map((r, ri) =>
              h("tr", { key: ri }, r.map((cell, ci) => h("td", { key: ci }, cell))),
            ),
          ),
        ),
        hasMore
          ? h(
              "div",
              { className: "bwv-row", style: { padding: "10px", justifyContent: "center" } },
              h(
                "button",
                {
                  type: "button",
                  className: "bwv-btn",
                  onClick: () => setPageLimit((n) => n + CSV_PAGE_SIZE),
                },
                `Show ${Math.min(CSV_PAGE_SIZE, filteredRows.length - pageLimit)} more (${filteredRows.length - pageLimit} remaining)`,
              ),
            )
          : null,
      ),
    );
  };
}
