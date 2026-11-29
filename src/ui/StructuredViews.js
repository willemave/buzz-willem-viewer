import { writeClipboard } from "../composer-bridge.js";
import { createIcons } from "./icons.js";

export function parseCsv(text, delimiter = ",") {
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

const MAX_JSONL_RECORDS = 10_000;
const MAX_JSON_CHILDREN = 200;
const WIDE_JSON_EXPAND_LIMIT = 20;

function parseJsonLines(raw) {
  const lines = raw.split(/\r?\n/);
  const records = [];
  let truncated = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (records.length >= MAX_JSONL_RECORDS) {
      truncated = true;
      break;
    }
    try {
      records.push(JSON.parse(trimmed));
    } catch (err) {
      return {
        ok: false,
        format: "jsonl",
        data: null,
        truncated: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
  if (records.length === 0) {
    return { ok: false, format: "jsonl", data: null, truncated: false, error: "Empty JSONL file." };
  }
  return { ok: true, format: "jsonl", data: records, truncated, error: "" };
}

/** Parses standard JSON or newline-delimited JSON (.jsonl / .ndjson). */
export function parseJsonContent(text, fileName = "") {
  const raw = typeof text === "string" ? text.trim() : "";
  if (!raw) return { ok: false, format: "json", data: null, truncated: false, error: "Empty JSON file." };

  if (/\.(?:jsonl|ndjson)$/i.test(fileName)) {
    const lineResult = parseJsonLines(raw);
    if (lineResult.ok) return lineResult;
  }

  try {
    return { ok: true, format: "json", data: JSON.parse(raw), truncated: false, error: "" };
  } catch (err) {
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

/** Lazy JSON tree: primitive leaves render without hooks; branch nodes allocate lazily on expand. */
function createJsonTree(React) {
  const h = React.createElement;

  const JsonBranch = React.memo ? React.memo(JsonBranchInner) : JsonBranchInner;

  function renderValue(name, value, depth, expandState, key, parentCount = 0) {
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
    return h(JsonBranch, { key, name, value, depth, expandState, parentCount });
  }

  function JsonBranchInner({ name, value, depth, expandState, parentCount = 0 }) {
    const isArr = Array.isArray(value);
    const totalCount = isArr ? value.length : Object.keys(value).length;
    const defaultForNode = shouldDefaultExpandJsonNode(depth, totalCount, parentCount);
    const defaultOpen =
      expandState?.mode === "all"
        ? true
        : expandState?.mode === "none"
          ? depth === 0
          : defaultForNode;
    const [open, setOpen] = React.useState(defaultOpen);
    const [visibleLimit, setVisibleLimit] = React.useState(MAX_JSON_CHILDREN);

    React.useEffect(() => {
      if (!expandState) return;
      if (expandState.mode === "all") setOpen(true);
      else if (expandState.mode === "none") setOpen(depth === 0);
      else setOpen(defaultForNode);
    }, [expandState?.mode, expandState?.rev, depth, defaultForNode]);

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
          items.push(renderValue(undefined, value[i], depth + 1, expandState, `i:${i}`, totalCount));
        }
      } else {
        const keys = Object.keys(value);
        const limit = Math.min(keys.length, visibleLimit);
        for (let i = 0; i < limit; i++) {
          const k = keys[i];
          items.push(renderValue(k, value[k], depth + 1, expandState, `k:${k}`, totalCount));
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
              style: { height: "22px", marginTop: "4px", fontSize: "11px" },
              onClick: () => setVisibleLimit((n) => n + MAX_JSON_CHILDREN),
            },
            `Show ${Math.min(remaining, MAX_JSON_CHILDREN)} more (${remaining} remaining)`,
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

  return function JsonRoot({ value, expandState }) {
    return renderValue(undefined, value, 0, expandState, "root");
  };
}

/** Interactive JSON / JSONL viewer with search filter, expand/collapse controls, and Copy JSON. */
export function createJsonViewer(React) {
  const h = React.createElement;
  const icons = createIcons(React);
  const JsonRoot = createJsonTree(React);

  return function JsonViewer({ data, format = "json", truncated = false, host }) {
    const [query, setQuery] = React.useState("");
    const [expandState, setExpandState] = React.useState({ mode: "default", rev: 0 });
    const [copied, setCopied] = React.useState(false);
    const timerRef = React.useRef(null);
    const mountedRef = React.useRef(true);

    React.useEffect(() => {
      mountedRef.current = true;
      return () => {
        mountedRef.current = false;
        if (timerRef.current) clearTimeout(timerRef.current);
      };
    }, []);

    // Auto-expand matched branches when entering a filter query, while keeping Expand/Collapse buttons working.
    const trimmedQuery = query.trim();
    React.useEffect(() => {
      setExpandState((prev) => ({
        mode: trimmedQuery ? "all" : "default",
        rev: prev.rev + 1,
      }));
    }, [trimmedQuery]);

    const filtered = React.useMemo(() => filterJsonValue(data, query), [data, query]);

    const handleCopyJson = async () => {
      try {
        const pretty = JSON.stringify(filtered.matched ? filtered.value : data, null, 2);
        const ok = await writeClipboard(host, pretty);
        if (!ok || !mountedRef.current) return;
        setCopied(true);
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          if (mountedRef.current) setCopied(false);
        }, 1600);
      } catch {
        // Ignore stringify errors.
      }
    };

    return h(
      "div",
      { style: { display: "flex", flexDirection: "column", flex: 1, minHeight: 0, width: "100%" } },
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
            placeholder: "Filter keys & values…",
            value: query,
            onChange: (e) => setQuery(e.target.value),
          }),
        ),
        h("span", { className: "bwv-meta" }, summarizeJsonRoot(data, format)),
        h("span", { className: "bwv-sep", "aria-hidden": "true" }),
        h(
          "div",
          { className: "bwv-header-actions" },
          h(
            "button",
            {
              type: "button",
              className: "bwv-btn bwv-btn-ghost",
              onClick: () => setExpandState((prev) => ({ mode: "all", rev: prev.rev + 1 })),
            },
            "Expand",
          ),
          h(
            "button",
            {
              type: "button",
              className: "bwv-btn bwv-btn-ghost",
              onClick: () => setExpandState((prev) => ({ mode: "none", rev: prev.rev + 1 })),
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
      filtered.matched
        ? h(
            "div",
            { className: "bwv-scroll bwv-json-tree" },
            h(JsonRoot, { value: filtered.value, expandState }),
          )
        : h("div", { className: "bwv-empty" }, `No JSON keys or values match “${trimmedQuery}”.`),
    );
  };
}

/** Memoized CSV/TSV table preview so unrelated renders and filter typing never re-parse raw text. */
export function createCsvView(React) {
  const h = React.createElement;
  const icons = createIcons(React);

  return function CsvView({ text, delimiter }) {
    const [filter, setFilter] = React.useState("");
    const rows = React.useMemo(() => parseCsv(text, delimiter), [text, delimiter]);
    const header = rows[0] || [];
    const bodyRows = React.useMemo(() => {
      const dataRows = rows.slice(1);
      const q = filter.trim().toLowerCase();
      if (!q) return dataRows;
      return dataRows.filter((r) => r.some((cell) => cell.toLowerCase().includes(q)));
    }, [rows, filter]);

    return h(
      "div",
      { style: { display: "flex", flexDirection: "column", flex: 1, minHeight: 0, width: "100%" } },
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
            placeholder: `Filter ${Math.max(0, rows.length - 1)} rows…`,
            value: filter,
            onChange: (e) => setFilter(e.target.value),
          }),
        ),
      ),
      h(
        "div",
        { className: "bwv-scroll bwv-scroll-flush" },
        h(
          "table",
          { className: "bwv-csv-table" },
          h("thead", null, h("tr", null, header.map((col, ci) => h("th", { key: ci }, col)))),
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
  };
}
