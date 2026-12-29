import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildAttachmentTarget,
  classifyAttachment,
  isJsonAttachment,
  isViewableAttachment,
  parseViewerTarget,
} from "../src/targets.js";
import { openInSystemApp } from "../src/composer-bridge.js";
import { createNotebookView } from "../src/ui/RichViews.js";
import {
  buildJsonExpandPlan,
  createCsvView,
  createJsonViewer,
  filterJsonValue,
  parseCsvDetailed,
  parseJsonContent,
  shouldDefaultExpandJsonNode,
} from "../src/ui/StructuredViews.js";

test("json: detects JSON attachments, parses JSON/JSONL, and filters keys and values safely", async () => {
  assert.equal(isJsonAttachment({ kind: "file", name: "report.json" }), true);
  assert.equal(isJsonAttachment({ kind: "file", name: "trace.jsonl" }), true);
  assert.equal(isJsonAttachment({ kind: "file", name: "stream.ndjson" }), true);
  assert.equal(isJsonAttachment({ kind: "file", name: "map.geojson" }), true);
  assert.equal(isJsonAttachment({ kind: "file", name: "payload", mime: "application/json; charset=utf-8" }), true);
  assert.equal(isJsonAttachment({ kind: "file", name: "notes.txt", mime: "text/plain" }), false);
  assert.equal(isJsonAttachment({ kind: "image", name: "card.json" }), false);

  // Viewable attachment classification covers Markdown (even with octet-stream/.bin upload), PDF, HTML, CSV, diff, JSON, and code.
  assert.equal(
    classifyAttachment({
      kind: "file",
      name: "VIEWER_SCROLL_AUDIT.md",
      mime: "application/octet-stream",
      url: "https://example.test/media/762dad05.bin",
    }),
    "markdown",
  );
  assert.equal(classifyAttachment({ kind: "file", name: "spec.pdf" }), "pdf");
  assert.equal(classifyAttachment({ kind: "file", name: "report.html" }), "html");
  assert.equal(classifyAttachment({ kind: "file", name: "metrics.csv" }), "csv");
  assert.equal(classifyAttachment({ kind: "file", name: "change.patch" }), "diff");
  assert.equal(classifyAttachment({ kind: "file", name: "notes.txt" }), "code");
  assert.equal(classifyAttachment({ kind: "file", name: "script", mime: "text/x-python" }), "code");
  assert.equal(classifyAttachment({ kind: "file", name: "styles", mime: "text/css; charset=utf-8" }), "code");
  assert.equal(isViewableAttachment({ kind: "file", name: "VIEWER_SCROLL_AUDIT.md" }), true);
  assert.equal(isViewableAttachment({ kind: "file", name: "archive.zip", mime: "application/zip" }), true);
  assert.equal(isViewableAttachment({ kind: "file", name: "report.docx" }), true);
  assert.equal(isViewableAttachment({ kind: "file", name: "disk.dmg", mime: "application/octet-stream" }), false);
  assert.equal(isViewableAttachment({ kind: "image", name: "shot.png" }), false);

  const attTarget = buildAttachmentTarget("msg1:https://relay.test/a.json");
  assert.deepEqual(parseViewerTarget(attTarget), {
    kind: "attachment",
    id: "msg1:https://relay.test/a.json",
    raw: attTarget,
  });
  assert.equal(parseViewerTarget("viewer://attachment/%E0%A4%A"), null);

  const obj = parseJsonContent('{"user":{"name":"Willem","role":"owner"},"items":[1,2,3]}', "data.json");
  assert.equal(obj.ok, true);
  assert.equal(obj.format, "json");

  const filteredByVal = filterJsonValue(obj.data, "willem");
  assert.equal(filteredByVal.matched, true);
  assert.deepEqual(filteredByVal.value, { user: { name: "Willem" } });

  const filteredByKey = filterJsonValue(obj.data, "items");
  assert.equal(filteredByKey.matched, true);
  assert.deepEqual(filteredByKey.value, { items: [1, 2, 3] });

  assert.equal(filterJsonValue(obj.data, "nonexistent").matched, false);

  // Preserves literal "__proto__" key as an own property without mutating prototype chain.
  const protoParsed = parseJsonContent('{"__proto__":{"polluted":true},"safe":1}', "proto.json");
  const protoFiltered = filterJsonValue(protoParsed.data, "polluted");
  assert.equal(protoFiltered.matched, true);
  assert.equal(Object.prototype.hasOwnProperty.call(protoFiltered.value, "__proto__"), true);
  assert.equal(Object.getPrototypeOf(protoFiltered.value), Object.prototype);

  // Single-record and multi-record .jsonl both stay consistently formatted as "jsonl".
  const singleJsonl = parseJsonContent('{"id":1}', "single.jsonl");
  assert.equal(singleJsonl.ok, true);
  assert.equal(singleJsonl.format, "jsonl");
  assert.deepEqual(singleJsonl.data, [{ id: 1 }]);

  const ndjson = parseJsonContent('{"id":1,"ok":true}\n{"id":2,"ok":false}\n', "events.jsonl");
  assert.equal(ndjson.ok, true);
  assert.equal(ndjson.format, "jsonl");
  assert.equal(ndjson.data.length, 2);
  assert.equal(ndjson.data[1].ok, false);

  assert.equal(parseJsonContent("{broken json", "bad.json").ok, false);

  // Wide JSON children stay collapsed by default so large arrays mount cheaply.
  assert.equal(shouldDefaultExpandJsonNode(0, 200, 0), true);
  assert.equal(shouldDefaultExpandJsonNode(1, 5, 8), true);
  assert.equal(shouldDefaultExpandJsonNode(1, 200, 200), false);
  assert.equal(shouldDefaultExpandJsonNode(1, 3, 200), false);
  assert.equal(shouldDefaultExpandJsonNode(2, 2, 2), false);

  // openInSystemApp blocks executable launcher extensions before spawning.
  let spawnCalls = 0;
  const blocked = await openInSystemApp(
    { spawn: async () => { spawnCalls++; } },
    "/tmp/evil.command",
    { git: async () => "" },
  );
  assert.equal(blocked.ok, false);
  assert.equal(spawnCalls, 0);
});


test("csv/tsv preview: enforces column and cumulative-cell budgets while preserving quoted delimiters/newlines and naming the active limit", () => {
  // 1. Exact 200-column limit (with quoted delimiter/newline and empty fields) is not truncated.
  const exactHeader = Array.from({ length: 200 }, (_, i) => `h${i}`).join(",");
  const exactRow = [
    '"a,b"',
    '"line1\nline2"',
    "",
    ...Array.from({ length: 197 }, (_, i) => (i % 5 === 0 ? "" : `v${i}`)),
  ].join(",");
  const exactParsed = parseCsvDetailed(`${exactHeader}\n${exactRow}\n`, ",");
  assert.equal(exactParsed.truncated, false);
  assert.equal(exactParsed.truncatedCols, false);
  assert.equal(exactParsed.truncatedRows, false);
  assert.equal(exactParsed.truncatedCells, false);
  assert.equal(exactParsed.rows.length, 2);
  assert.equal(exactParsed.rows[0].length, 200);
  assert.equal(exactParsed.rows[1].length, 200);
  assert.equal(exactParsed.rows[1][0], "a,b");
  assert.equal(exactParsed.rows[1][1], "line1\nline2");
  assert.equal(exactParsed.rows[1][2], "");
  assert.equal(exactParsed.totalCells, 400);

  // 2. Over 200 columns in CSV and TSV: clips to 200 columns, keeps quoted newline in dropped col from splitting next row.
  const wideRowCells = Array.from({ length: 200 }, (_, i) => `c${i}`);
  const overCsv = `a,b\n${wideRowCells.join(",")},"dropped\nstill-dropped",extra\nnext1,next2\n`;
  const overCsvParsed = parseCsvDetailed(overCsv, ",");
  assert.equal(overCsvParsed.truncated, true);
  assert.equal(overCsvParsed.truncatedCols, true);
  assert.equal(overCsvParsed.truncatedRows, false);
  assert.equal(overCsvParsed.truncatedCells, false);
  assert.equal(overCsvParsed.rows.length, 3);
  assert.equal(overCsvParsed.rows[1].length, 200);
  assert.deepEqual(overCsvParsed.rows[2], ["next1", "next2"]);

  const overTsv = `a\tb\n${wideRowCells.join("\t")}\toverflow\n`;
  const overTsvParsed = parseCsvDetailed(overTsv, "\t");
  assert.equal(overTsvParsed.truncated, true);
  assert.equal(overTsvParsed.truncatedCols, true);
  assert.equal(overTsvParsed.rows[1].length, 200);

  // 3. Exact cell budget vs over cell budget (counting header and empty fields).
  const exactCellsCsv = "h1,,h3,,h5\n1,,3,,5\n";
  const exactCells = parseCsvDetailed(exactCellsCsv, ",", { maxRows: 100, maxCols: 5, maxCells: 10 });
  assert.equal(exactCells.truncated, false);
  assert.equal(exactCells.totalCells, 10);

  const overCells = parseCsvDetailed(`${exactCellsCsv}x,,z,,w\n`, ",", { maxRows: 100, maxCols: 5, maxCells: 10 });
  assert.equal(overCells.truncated, true);
  assert.equal(overCells.truncatedCells, true);
  assert.equal(overCells.truncatedCols, false);
  assert.equal(overCells.totalCells, 10);
  assert.equal(
    overCells.rows.reduce((sum, r) => sum + r.length, 0),
    10,
  );

  // 4. CsvView renders bounded cells and reports which limit clipped the preview.
  const stubReact = {
    Fragment: Symbol("Fragment"),
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (init) => [typeof init === "function" ? init() : init, () => {}],
    useMemo: (fn) => fn(),
    useEffect: () => {},
  };
  const CsvView = createCsvView(stubReact, { search: () => null });
  const collectText = (node) => {
    if (node == null || typeof node === "boolean") return "";
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(collectText).join(" ").replace(/\s+/g, " ").trim();
    if (typeof node === "object") return collectText(node.children);
    return "";
  };
  const walk = (node, visit) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, visit);
      return;
    }
    visit(node);
    if (node.children) walk(node.children, visit);
  };

  const wideTree = CsvView({ text: overCsv, delimiter: "," });
  let maxRowTds = 0;
  let wideNotice = "";
  let wideMeta = "";
  walk(wideTree, (el) => {
    if (el.type === "tr") {
      let tdCount = 0;
      walk(el.children, (child) => {
        if (child.type === "td") tdCount++;
      });
      maxRowTds = Math.max(maxRowTds, tdCount);
    }
    if (el.type === "div" && el.props?.className === "bwv-muted") wideNotice = collectText(el);
    if (el.type === "span" && el.props?.className === "bwv-meta") wideMeta = collectText(el);
  });
  assert.equal(maxRowTds, 200);
  assert.match(wideNotice, /200 columns per row/);
  assert.match(wideMeta, /200\+ cols/);

  // 260 rows x 200 cols = 52,000 cells -> clipped at 50,000 cells (250 rows total: 1 header + 249 data rows).
  const oneRow = Array.from({ length: 200 }, (_, i) => `x${i}`).join(",");
  const hugeCsv = `${Array.from({ length: 260 }, () => oneRow).join("\n")}\n`;
  const hugeTree = CsvView({ text: hugeCsv, delimiter: "," });
  let hugeNotice = "";
  let hugeMeta = "";
  walk(hugeTree, (el) => {
    if (el.type === "div" && el.props?.className === "bwv-muted") hugeNotice = collectText(el);
    if (el.type === "span" && el.props?.className === "bwv-meta") hugeMeta = collectText(el);
  });
  assert.match(hugeNotice, /50,000 cells/);
  assert.match(hugeMeta, /249\+ rows/);
});

test("json-viewer: bounds aggregate expansion rows across Expand, search, manual toggles, and Show more resets", () => {
  // 1. 3D 100x100x100 numeric array (~2 MB) must stay within the default 1,500-row budget.
  const row100 = Array.from({ length: 100 }, (_, i) => i);
  const cube = Array.from({ length: 100 }, () => Array.from({ length: 100 }, () => row100.slice()));
  const cubePlan = buildJsonExpandPlan(cube, "all");
  assert.equal(cubePlan.budgetExhausted, true);
  assert.equal(cubePlan.visibleRows, 1401);
  assert.equal(cubePlan.expanded.has(cube), true);
  assert.equal(cubePlan.expanded.has(cube[0]), true);
  assert.equal(cubePlan.expanded.has(cube[12]), true);
  assert.equal(cubePlan.expanded.has(cube[13]), false);
  assert.equal(cubePlan.expanded.has(cube[0][0]), false);

  // 2. Exact fit vs one over budget, plus "Show more" button row accounting.
  const exactFit = { a: [1, 2], b: [3] }; // root(1) + 2 keys + a(2) + b(1) = 6
  const exactPlan = buildJsonExpandPlan(exactFit, "all", { maxRows: 6 });
  assert.equal(exactPlan.budgetExhausted, false);
  assert.equal(exactPlan.visibleRows, 6);
  assert.equal(exactPlan.expanded.has(exactFit.a), true);
  assert.equal(exactPlan.expanded.has(exactFit.b), true);

  const oneOver = { a: [1, 2], b: [3, 4] }; // root(1) + 2 + a(2) = 5; b needs 2 -> 7 > 6
  const oneOverPlan = buildJsonExpandPlan(oneOver, "all", { maxRows: 6 });
  assert.equal(oneOverPlan.budgetExhausted, true);
  assert.equal(oneOverPlan.visibleRows, 5);
  assert.equal(oneOverPlan.expanded.has(oneOver.a), true);
  assert.equal(oneOverPlan.expanded.has(oneOver.b), false);

  const paginated = { a: [1, 2, 3, 4] }; // root(1) + 1 = 2; a renders 2 items + 1 "Show more" = 3
  const pageTooTight = buildJsonExpandPlan(paginated, "all", { maxRows: 4, pageSize: 2 });
  assert.equal(pageTooTight.budgetExhausted, true);
  assert.equal(pageTooTight.visibleRows, 2);
  assert.equal(pageTooTight.expanded.has(paginated.a), false);

  const pageExact = buildJsonExpandPlan(paginated, "all", { maxRows: 5, pageSize: 2 });
  assert.equal(pageExact.budgetExhausted, false);
  assert.equal(pageExact.visibleRows, 5);
  assert.equal(pageExact.expanded.has(paginated.a), true);

  // Ineligible depth-5 branch stays collapsed without triggering the budget notice.
  const deep = { d1: { d2: { d3: { d4: { d5: { leaf: 1 } } } } } };
  const deepPlan = buildJsonExpandPlan(deep, "all", { maxRows: 1500 });
  assert.equal(deepPlan.budgetExhausted, false);
  assert.equal(deepPlan.expanded.has(deep.d1.d2.d3.d4), true);
  assert.equal(deepPlan.expanded.has(deep.d1.d2.d3.d4.d5), false);

  // 3. Key-aware stateful React harness verifying first-render plan application,
  // manual expansion of a collapsed branch, and Show-more scoping across queries.
  const instances = new Map();
  let activeInstance = null;
  const pendingEffects = [];

  const createHarnessReact = () => ({
    Fragment: Symbol("Fragment"),
    memo: (fn) => fn,
    createElement: (type, props, ...children) => ({
      type,
      props: props || {},
      key: props?.key ?? null,
      children,
    }),
    useState: (init) => {
      const inst = activeInstance;
      const idx = inst.cursor++;
      if (!(idx in inst.states)) {
        inst.states[idx] = typeof init === "function" ? init() : init;
      }
      return [
        inst.states[idx],
        (val) => {
          inst.states[idx] = typeof val === "function" ? val(inst.states[idx]) : val;
        },
      ];
    },
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useRef: (init) => {
      const inst = activeInstance;
      const idx = inst.cursor++;
      if (!(idx in inst.states)) inst.states[idx] = { current: init };
      return inst.states[idx];
    },
    useEffect: (fn, deps) => {
      const inst = activeInstance;
      const idx = inst.cursor++;
      const prev = inst.effects[idx];
      const changed =
        !prev || !deps || deps.length !== prev.length || deps.some((d, i) => !Object.is(d, prev[i]));
      if (changed) {
        inst.effects[idx] = deps;
        pendingEffects.push(fn);
      }
    },
  });

  const mountNode = (node, path, seen) => {
    if (node == null || typeof node !== "object") return node;
    if (Array.isArray(node)) {
      return node.map((child, idx) => mountNode(child, `${path}[${idx}]`, seen));
    }
    const keyPart = node.key != null ? `key:${String(node.key)}` : "nokey";
    const id = `${path}/${typeof node.type === "function" ? node.type.name || "fn" : String(node.type)}:${keyPart}`;
    if (typeof node.type === "function") {
      seen.add(id);
      let inst = instances.get(id);
      if (!inst) {
        inst = { states: [], effects: [], cursor: 0 };
        instances.set(id, inst);
      }
      inst.cursor = 0;
      const prev = activeInstance;
      activeInstance = inst;
      const rendered = node.type({ ...node.props, children: node.children });
      activeInstance = prev;
      return mountNode(rendered, id, seen);
    }
    return {
      ...node,
      children: (node.children || []).map((child, idx) => mountNode(child, `${id}.c${idx}`, seen)),
    };
  };

  const renderTree = (element, { flushEffects = true } = {}) => {
    const seen = new Set();
    pendingEffects.length = 0;
    const tree = mountNode(element, "root", seen);
    for (const id of [...instances.keys()]) {
      if (!seen.has(id)) instances.delete(id);
    }
    if (flushEffects) {
      while (pendingEffects.length > 0) {
        const eff = pendingEffects.shift();
        eff();
      }
    }
    return tree;
  };

  const collectText = (node) => {
    if (node == null || typeof node === "boolean") return "";
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(collectText).join(" ").replace(/\s+/g, " ").trim();
    if (typeof node === "object") return collectText(node.children);
    return "";
  };

  const findAll = (node, pred, out = []) => {
    if (!node || typeof node !== "object") return out;
    if (Array.isArray(node)) {
      for (const item of node) findAll(item, pred, out);
      return out;
    }
    if (pred(node)) out.push(node);
    if (node.children) findAll(node.children, pred, out);
    return out;
  };

  const harnessReact = createHarnessReact();
  const JsonViewer = createJsonViewer(harnessReact, {
    search: () => null,
    copy: () => null,
    check: () => null,
  });

  // Root(1) + 3 keys = 4. Branch `a` needs 2 items + 1 "Show more" = 3 -> 7 (exact fit).
  // Branch `b` needs 2 -> 9 > 7 (left collapsed!).
  const sample = {
    a: ["alpha-1", "alpha-2", "alpha-3"],
    b: ["beta-1", "beta-2"],
    c: ["gamma-1", "gamma-2"],
  };

  const renderSample = (opts) =>
    renderTree(
      harnessReact.createElement(JsonViewer, {
        data: sample,
        maxAutoExpandRows: 7,
        pageSize: 2,
      }),
      opts,
    );

  // Initial render (default mode): budget enforced immediately without running effects.
  let tree = renderSample({ flushEffects: false });
  assert.match(collectText(tree), /Expanded up to 7 rows/);
  assert.match(collectText(tree), /"alpha-1"/);
  assert.match(collectText(tree), /"alpha-2"/);
  assert.doesNotMatch(collectText(tree), /"alpha-3"/);
  assert.doesNotMatch(collectText(tree), /"beta-1"/);
  assert.match(collectText(tree), /Show 1 more \(1 remaining\)/);

  // Manually open collapsed branch `b` by hand.
  const bToggle = findAll(
    tree,
    (el) => el.type === "button" && el.props?.className === "bwv-json-toggle" && el.props?.["aria-label"] === "Expand",
  )[0];
  assert.ok(bToggle, "expected collapsed toggle for branch b");
  bToggle.props.onClick();
  tree = renderSample();
  assert.match(collectText(tree), /"beta-1"/);
  assert.match(collectText(tree), /"beta-2"/);

  // Click "Show 1 more" on branch `a` to expand its page from 2 to 3.
  const showMoreBtn = findAll(
    tree,
    (el) => el.type === "button" && collectText(el).includes("Show 1 more"),
  )[0];
  assert.ok(showMoreBtn, "expected Show more button on branch a");
  showMoreBtn.props.onClick();
  tree = renderSample();
  assert.match(collectText(tree), /"alpha-3"/);

  // Type search query "a" (matches all 3 keys via "alpha", "beta", "gamma").
  // On the very first render (before effects), the fresh view enforces the budget,
  // re-collapses manually opened `b`, and resets `a`'s pageSize back to 2!
  let searchInput = findAll(tree, (el) => el.type === "input" && el.props?.type === "search")[0];
  searchInput.props.onChange({ target: { value: "a" } });
  tree = renderSample({ flushEffects: false });
  assert.match(collectText(tree), /Expanded up to 7 rows/);
  assert.match(collectText(tree), /"alpha-1"/);
  assert.match(collectText(tree), /"alpha-2"/);
  assert.doesNotMatch(collectText(tree), /"alpha-3"/);
  assert.doesNotMatch(collectText(tree), /"beta-1"/);
  assert.match(collectText(tree), /Show 1 more \(1 remaining\)/);

  // Narrow search to "alpha" (only branch `a` matches: root 1 + 1 key + a(3) = 5 <= 7 -> no notice).
  searchInput = findAll(tree, (el) => el.type === "input" && el.props?.type === "search")[0];
  searchInput.props.onChange({ target: { value: "alpha" } });
  tree = renderSample({ flushEffects: false });
  assert.match(collectText(tree), /"alpha-1"/);
  assert.match(collectText(tree), /"alpha-2"/);
  assert.doesNotMatch(collectText(tree), /"alpha-3"/);
  assert.match(collectText(tree), /Show 1 more \(1 remaining\)/);
  assert.doesNotMatch(collectText(tree), /Expanded up to 7 rows/);

  // Collapse hides the notice and collapses child branches on the very first render.
  const collapseBtn = findAll(tree, (el) => el.type === "button" && collectText(el) === "Collapse")[0];
  collapseBtn.props.onClick();
  tree = renderSample({ flushEffects: false });
  assert.doesNotMatch(collectText(tree), /"alpha-1"/);
  assert.doesNotMatch(collectText(tree), /Expanded up to 7 rows/);

  // Expand re-applies the bounded plan on the very first render.
  const expandBtn = findAll(tree, (el) => el.type === "button" && collectText(el) === "Expand")[0];
  expandBtn.props.onClick();
  tree = renderSample({ flushEffects: false });
  assert.match(collectText(tree), /"alpha-1"/);
  assert.match(collectText(tree), /"alpha-2"/);
  assert.doesNotMatch(collectText(tree), /"alpha-3"/);
});

test("NotebookView: bounds initial cells, outputs, and live HTML iframes, evicts on manual preview, and resets across notebooks", () => {
  const stateSlots = [];
  let hookIdx = 0;
  let pendingEffects = [];

  const stubReact = {
    Fragment: Symbol("Fragment"),
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (init) => {
      const i = hookIdx++;
      if (!(i in stateSlots)) stateSlots[i] = typeof init === "function" ? init() : init;
      const setState = (val) => {
        stateSlots[i] = typeof val === "function" ? val(stateSlots[i]) : val;
      };
      return [stateSlots[i], setState];
    },
    useMemo: (fn) => fn(),
    useEffect: (fn) => {
      pendingEffects.push(fn);
    },
  };

  const renderNb = (Component, props, { flushEffects = true } = {}) => {
    hookIdx = 0;
    pendingEffects = [];
    const tree = Component(props);
    if (flushEffects) {
      while (pendingEffects.length > 0) pendingEffects.shift()();
    }
    return tree;
  };

  const collectText = (node) => {
    if (node == null || typeof node === "boolean") return "";
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(collectText).join(" ").replace(/\s+/g, " ").trim();
    if (typeof node === "object") return collectText(node.children);
    return "";
  };

  const findAll = (node, pred, out = []) => {
    if (!node || typeof node !== "object") return out;
    if (Array.isArray(node)) {
      for (const item of node) findAll(item, pred, out);
      return out;
    }
    if (pred(node)) out.push(node);
    if (node.children) findAll(node.children, pred, out);
    return out;
  };

  const sanitizedInputs = [];
  const NotebookView = createNotebookView(stubReact, {
    ctx: {},
    sanitizeHtml: (html) => {
      sanitizedInputs.push(html);
      return `SAFE:${html}`;
    },
  });

  // 51 cells total:
  // - Cell 0 has 11 HTML outputs (10 live iframes + 1 hidden 11th HTML output).
  // - Cell 1 has 1 HTML output (11th visible HTML output, paused on first render).
  // - Cell 50 (hidden behind 50-cell cap) has 1 HTML output.
  const cells = [];
  const cell0Outputs = [];
  for (let i = 0; i < 10; i++) {
    cell0Outputs.push({ output_type: "display_data", data: { "text/html": `<p>c0-out-${i}</p>` } });
  }
  cell0Outputs.push({ output_type: "display_data", data: { "text/html": "<p>c0-out-10-hidden</p>" } });
  cells.push({ cell_type: "code", execution_count: 1, source: "cell_0()", outputs: cell0Outputs });

  cells.push({
    cell_type: "code",
    execution_count: 2,
    source: "cell_1()",
    outputs: [{ output_type: "display_data", data: { "text/html": "<p>c1-out-0-paused</p>" } }],
  });

  for (let i = 2; i < 50; i++) {
    cells.push({ cell_type: "code", execution_count: i + 1, source: `cell_${i}()`, outputs: [] });
  }
  cells.push({
    cell_type: "code",
    execution_count: 51,
    source: "cell_50_hidden()",
    outputs: [{ output_type: "display_data", data: { "text/html": "<p>c50-out-0-hidden</p>" } }],
  });

  const nb1 = JSON.stringify({ metadata: { kernelspec: { display_name: "Python 3" } }, cells });

  // Initial render (before effects): 50 cells, 10 outputs in cell 0, 10 live iframes, only 10 sanitizeHtml calls.
  let tree = renderNb(NotebookView, { text: nb1 }, { flushEffects: false });
  assert.match(collectText(tree), /Python 3 · showing 50 of 51 cells/);
  assert.equal(findAll(tree, (el) => el.props?.className === "bwv-nb-cell bwv-nb-code").length, 50);
  assert.doesNotMatch(collectText(tree), /cell_50_hidden/);
  assert.equal(findAll(tree, (el) => el.type === "iframe").length, 10);
  assert.equal(sanitizedInputs.length, 10);
  assert.equal(sanitizedInputs.includes("<p>c0-out-10-hidden</p>"), false);
  assert.equal(sanitizedInputs.includes("<p>c1-out-0-paused</p>"), false);
  assert.equal(sanitizedInputs.includes("<p>c50-out-0-hidden</p>"), false);

  const showMoreOutputsBtn = findAll(
    tree,
    (el) => el.type === "button" && collectText(el).includes("Show 1 more outputs (1 remaining)"),
  )[0];
  assert.ok(showMoreOutputsBtn, "expected Show more outputs button on cell 0");

  // Expand cell 0 outputs: 11th output appears as paused Preview HTML; live iframes remain capped at 10.
  sanitizedInputs.length = 0;
  showMoreOutputsBtn.props.onClick();
  tree = renderNb(NotebookView, { text: nb1 });
  assert.equal(findAll(tree, (el) => el.type === "iframe").length, 10);
  assert.equal(sanitizedInputs.length, 10);
  assert.equal(sanitizedInputs.includes("<p>c0-out-10-hidden</p>"), false);
  assert.equal(
    findAll(tree, (el) => el.type === "button" && collectText(el) === "Preview HTML").length,
    2,
  );

  // Expand remaining cells: cell 50 appears with its HTML output paused; live iframes stay at 10.
  const showMoreCellsBtn = findAll(
    tree,
    (el) => el.type === "button" && collectText(el).includes("Show 1 more cells (1 remaining)"),
  )[0];
  assert.ok(showMoreCellsBtn, "expected Show more cells button");
  sanitizedInputs.length = 0;
  showMoreCellsBtn.props.onClick();
  tree = renderNb(NotebookView, { text: nb1 });
  assert.equal(findAll(tree, (el) => el.props?.className === "bwv-nb-cell bwv-nb-code").length, 51);
  assert.match(collectText(tree), /cell_50_hidden/);
  assert.equal(findAll(tree, (el) => el.type === "iframe").length, 10);
  assert.equal(sanitizedInputs.includes("<p>c50-out-0-hidden</p>"), false);

  // Manually preview cell 50's paused HTML output: mounts cell 50's iframe and evicts an earlier frame (still 10 total).
  const previewButtons = findAll(tree, (el) => el.type === "button" && collectText(el) === "Preview HTML");
  assert.equal(previewButtons.length, 3);
  sanitizedInputs.length = 0;
  previewButtons[2].props.onClick();
  tree = renderNb(NotebookView, { text: nb1 });
  const iframesAfterManual = findAll(tree, (el) => el.type === "iframe");
  assert.equal(iframesAfterManual.length, 10);
  assert.ok(
    iframesAfterManual.some((el) => el.props.srcDoc === "SAFE:<p>c50-out-0-hidden</p>"),
    "expected manually previewed cell 50 iframe to mount",
  );
  assert.equal(
    iframesAfterManual.some((el) => el.props.srcDoc === "SAFE:<p>c0-out-9</p>"),
    false,
    "expected an earlier auto-mounted iframe to be evicted when a manual preview needed a slot",
  );

  // Preview a second paused frame: total live frames still never exceeds 10.
  const nextPreviewBtn = findAll(tree, (el) => el.type === "button" && collectText(el) === "Preview HTML")[0];
  nextPreviewBtn.props.onClick();
  tree = renderNb(NotebookView, { text: nb1 });
  assert.equal(findAll(tree, (el) => el.type === "iframe").length, 10);

  // Opening a second notebook after expanding the first resets cell/output/iframe state immediately on first render.
  const nb2Cells = Array.from({ length: 52 }, (_, i) => ({
    cell_type: "code",
    execution_count: i + 1,
    source: `nb2_cell_${i}()`,
    outputs:
      i === 0
        ? Array.from({ length: 12 }, (_, oi) => ({
            output_type: "display_data",
            data: { "text/html": `<p>nb2-c0-out-${oi}</p>` },
          }))
        : [],
  }));
  const nb2 = JSON.stringify({ metadata: { kernelspec: { display_name: "Python 3" } }, cells: nb2Cells });
  sanitizedInputs.length = 0;
  tree = renderNb(NotebookView, { text: nb2 }, { flushEffects: false });
  assert.match(collectText(tree), /Python 3 · showing 50 of 52 cells/);
  assert.equal(findAll(tree, (el) => el.props?.className === "bwv-nb-cell bwv-nb-code").length, 50);
  assert.doesNotMatch(collectText(tree), /nb2_cell_50/);
  assert.equal(findAll(tree, (el) => el.type === "iframe").length, 10);
  assert.equal(sanitizedInputs.length, 10);
  assert.ok(
    findAll(tree, (el) => el.type === "button" && collectText(el).includes("Show 2 more outputs (2 remaining)")).length === 1,
  );
});
