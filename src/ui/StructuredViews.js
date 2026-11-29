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

const MAX_JSON_CHILDREN = 200;

/** Lazy JSON tree that avoids allocating entries for collapsed subtrees. */
export function createJsonTree(React) {
  const h = React.createElement;

  const JsonNode = React.memo
    ? React.memo(JsonNodeInner)
    : JsonNodeInner;

  function JsonNodeInner({ name, value, depth }) {
    const [open, setOpen] = React.useState(depth < 2);
    const prefix =
      name !== undefined ? h("span", { className: "bwv-json-key" }, `${JSON.stringify(name)}: `) : null;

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
    const openBrace = isArr ? "[" : "{";
    const closeBrace = isArr ? "]" : "}";
    const totalCount = isArr ? value.length : Object.keys(value).length;

    let children = null;
    if (open) {
      const items = [];
      if (isArr) {
        const limit = Math.min(value.length, MAX_JSON_CHILDREN);
        for (let i = 0; i < limit; i++) {
          items.push(h(JsonNode, { key: String(i), value: value[i], depth: depth + 1 }));
        }
      } else {
        const keys = Object.keys(value);
        const limit = Math.min(keys.length, MAX_JSON_CHILDREN);
        for (let i = 0; i < limit; i++) {
          const k = keys[i];
          items.push(h(JsonNode, { key: k, name: k, value: value[k], depth: depth + 1 }));
        }
      }
      if (totalCount > MAX_JSON_CHILDREN) {
        items.push(
          h("div", { key: "__more", className: "bwv-muted" }, `… ${totalCount - MAX_JSON_CHILDREN} more items`),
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
          className: "bwv-btn",
          style: { height: "20px", padding: "0 5px", marginRight: "4px", fontSize: "11px" },
          onClick: () => setOpen((v) => !v),
        },
        open ? "▾" : "▸",
      ),
      prefix,
      h("span", { className: "bwv-muted" }, `${openBrace}${totalCount}${closeBrace}`),
      children,
    );
  }

  return JsonNode;
}

/** Memoized CSV/TSV table preview so unrelated renders and filter typing never re-parse raw text. */
export function createCsvView(React) {
  const h = React.createElement;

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
        h("input", {
          type: "search",
          className: "bwv-input bwv-grow",
          placeholder: `Filter ${Math.max(0, rows.length - 1)} rows…`,
          value: filter,
          onChange: (e) => setFilter(e.target.value),
        }),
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
