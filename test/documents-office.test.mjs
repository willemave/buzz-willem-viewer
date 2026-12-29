import assert from "node:assert/strict";
import { test } from "node:test";
import { createDocxView } from "../src/ui/RichViews.js";
import { parseDocxPreview, parseXlsxSheets } from "../src/archive.js";

test("parseDocxPreview and DocxView enforce shared block, cell, and text budgets", async () => {
  const enc = (s) => new TextEncoder().encode(s);
  const makeStoredZip = (files) => {
    const localParts = [];
    const centralParts = [];
    let offset = 0;
    for (const [name, content] of files) {
      const nameBytes = enc(name);
      const data = enc(content);
      const local = new Uint8Array(30 + nameBytes.length + data.length);
      const lv = new DataView(local.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint32(18, data.length, true);
      lv.setUint32(22, data.length, true);
      lv.setUint16(26, nameBytes.length, true);
      local.set(nameBytes, 30);
      local.set(data, 30 + nameBytes.length);
      localParts.push(local);

      const central = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(central.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint32(20, data.length, true);
      cv.setUint32(24, data.length, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint32(42, offset, true);
      central.set(nameBytes, 46);
      centralParts.push(central);
      offset += local.length;
    }
    const cdSize = centralParts.reduce((s, p) => s + p.length, 0);
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, files.length, true);
    ev.setUint16(10, files.length, true);
    ev.setUint32(12, cdSize, true);
    ev.setUint32(16, offset, true);
    const out = new Uint8Array(offset + cdSize + eocd.length);
    let pos = 0;
    for (const part of [...localParts, ...centralParts, eocd]) {
      out.set(part, pos);
      pos += part.length;
    }
    return out;
  };

  // Minimal XML DOMParser supporting nested elements, self-closing tags, childNodes, and getElementsByTagName.
  const parseSimpleXml = (xml) => {
    const tokenRe = /<(\/?)([\w:-]+)([^>]*?)(\/?)>|([^<]+)/g;
    const makeEl = (nodeName, attrs) => ({
      nodeType: 1,
      nodeName,
      localName: nodeName.includes(":") ? nodeName.split(":").pop() : nodeName,
      attrs,
      childNodes: [],
      getAttribute(k) {
        return this.attrs[k] ?? null;
      },
      get textContent() {
        return this.childNodes.map((c) => (c.nodeType === 3 ? c.textContent : c.textContent)).join("");
      },
      getElementsByTagName(name) {
        const out = [];
        const walk = (node) => {
          for (const ch of node.childNodes) {
            if (ch.nodeType !== 1) continue;
            if (ch.nodeName === name) out.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return out;
      },
    });
    const root = makeEl("#document", {});
    const stack = [root];
    let match;
    while ((match = tokenRe.exec(xml)) !== null) {
      if (match[5] !== undefined) {
        stack[stack.length - 1].childNodes.push({ nodeType: 3, textContent: match[5] });
        continue;
      }
      const [, isClose, tagName, rawAttrs, isSelfClose] = match;
      if (isClose) {
        if (stack.length > 1) stack.pop();
        continue;
      }
      const attrs = {};
      for (const am of rawAttrs.matchAll(/([\w:-]+)="([^"]*)"/g)) attrs[am[1]] = am[2];
      const el = makeEl(tagName, attrs);
      stack[stack.length - 1].childNodes.push(el);
      if (!isSelfClose) stack.push(el);
    }
    root.documentElement = root.childNodes.find((c) => c.nodeType === 1) || root;
    return root;
  };

  const prevDomParser = globalThis.DOMParser;
  globalThis.DOMParser = class {
    parseFromString(xml) {
      return parseSimpleXml(xml);
    }
  };

  try {
    // Two tables (4 cells each, including empty <w:tc/> and <w:tc><w:p/></w:tc>) totaling 8 cells.
    const twoTableDocx = makeStoredZip([
      [
        "word/document.xml",
        `<w:document><w:body>
          <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Report</w:t></w:r></w:p>
          <w:tbl>
            <w:tr><w:tc><w:p><w:r><w:t>A1</w:t></w:r></w:p></w:tc><w:tc/></w:tr>
            <w:tr><w:tc><w:p/></w:tc><w:tc><w:p><w:r><w:t>B2</w:t></w:r></w:p></w:tc></w:tr>
          </w:tbl>
          <w:tbl>
            <w:tr><w:tc><w:p><w:r><w:t>C1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>C2</w:t></w:r></w:p></w:tc></w:tr>
            <w:tr><w:tc><w:p><w:r><w:t>D1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>D2</w:t></w:r></w:p></w:tc></w:tr>
          </w:tbl>
        </w:body></w:document>`,
      ],
    ]);

    // 1. Exact fit across two tables (8 cells, including 2 empty cells) does not truncate.
    const exactBlocks = await parseDocxPreview(twoTableDocx, { maxTotalCells: 8 });
    assert.equal(exactBlocks.truncated, false);
    assert.equal(exactBlocks.length, 3);
    assert.deepEqual(exactBlocks[1].rows, [["A1", ""], ["", "B2"]]);
    assert.deepEqual(exactBlocks[2].rows, [["C1", "C2"], ["D1", "D2"]]);

    // 2. Shared cell budget across both tables counts empty cells and stops at 5 cells total.
    const cappedCells = await parseDocxPreview(twoTableDocx, { maxTotalCells: 5 });
    assert.equal(cappedCells.truncated, true);
    const retainedTables = cappedCells.filter((b) => b.kind === "table");
    const totalRetainedCells = retainedTables.reduce(
      (sum, tbl) => sum + tbl.rows.reduce((rSum, row) => rSum + row.length, 0),
      0,
    );
    assert.equal(totalRetainedCells, 5);
    assert.deepEqual(retainedTables[0].rows, [["A1", ""], ["", "B2"]]);
    assert.deepEqual(retainedTables[1].rows, [["C1"]]);

    // 3. Block and character budgets bound output cleanly and flag truncation.
    const cappedBlocks = await parseDocxPreview(twoTableDocx, { maxBlocks: 2 });
    assert.equal(cappedBlocks.truncated, true);
    assert.equal(cappedBlocks.length, 2);

    const cappedChars = await parseDocxPreview(twoTableDocx, { maxTotalChars: 9 });
    assert.equal(cappedChars.truncated, true);
    const allText = cappedChars
      .map((b) => (b.kind === "table" ? b.rows.flat().join("") : b.text))
      .join("");
    assert.ok(allText.length <= 10, `expected bounded text <= 10 chars (with ellipsis), got ${allText.length}`);

    // 4. DocxView renders only the bounded cells and shows a status notice when truncated.
    const createHarness = (parseFn) => {
      let states = [];
      let stateIdx = 0;
      let pendingEffects = [];
      let onSettled = null;
      const stubReact = {
        createElement: (type, props, ...children) => ({
          type,
          props: props || {},
          children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
        }),
        useState: (initial) => {
          const idx = stateIdx++;
          if (!(idx in states)) states[idx] = typeof initial === "function" ? initial() : initial;
          return [
            states[idx],
            (next) => {
              states[idx] = typeof next === "function" ? next(states[idx]) : next;
              const settledValue = (idx === 0 && states[0] !== null) || (idx === 1 && states[1] !== "");
              if (onSettled && settledValue) {
                const resolve = onSettled;
                onSettled = null;
                resolve();
              }
            },
          ];
        },
        useEffect: (fn) => {
          pendingEffects.push(fn);
        },
      };
      const DocxView = createDocxView(stubReact, { parseDocx: parseFn });
      const renderOnce = (props) => {
        stateIdx = 0;
        pendingEffects = [];
        return DocxView(props);
      };
      const runEffects = async () => {
        const settled = new Promise((resolve) => {
          onSettled = resolve;
        });
        for (const fn of pendingEffects) fn();
        await settled;
      };
      return { renderOnce, runEffects };
    };

    const collectNodes = (node, predicate, out = []) => {
      if (!node || typeof node !== "object") return out;
      if (predicate(node)) out.push(node);
      for (const ch of node.children || []) collectNodes(ch, predicate, out);
      return out;
    };

    const truncatedHarness = createHarness((bytes) => parseDocxPreview(bytes, { maxTotalCells: 5 }));
    truncatedHarness.renderOnce({ bytes: twoTableDocx, fileName: "report.docx" });
    await truncatedHarness.runEffects();
    const truncatedTree = truncatedHarness.renderOnce({ bytes: twoTableDocx, fileName: "report.docx" });
    const renderedTds = collectNodes(truncatedTree, (n) => n.type === "td");
    assert.equal(renderedTds.length, 5);
    const statusBanners = collectNodes(truncatedTree, (n) => n.props?.role === "status");
    assert.equal(statusBanners.length, 1);

    const exactHarness = createHarness((bytes) => parseDocxPreview(bytes, { maxTotalCells: 8 }));
    exactHarness.renderOnce({ bytes: twoTableDocx, fileName: "report.docx" });
    await exactHarness.runEffects();
    const exactTree = exactHarness.renderOnce({ bytes: twoTableDocx, fileName: "report.docx" });
    assert.equal(collectNodes(exactTree, (n) => n.type === "td").length, 8);
    assert.equal(collectNodes(exactTree, (n) => n.props?.role === "status").length, 0);
  } finally {
    if (prevDomParser === undefined) delete globalThis.DOMParser;
    else globalThis.DOMParser = prevDomParser;
  }
});


test("parseXlsxSheets enforces cumulative expanded-text budget and marks workbook truncated", async () => {
  // Build a minimal stored ZIP containing sharedStrings + 1 worksheet repeating a shared string across cells.
  const enc = (s) => new TextEncoder().encode(s);
  const makeStoredZip = (files) => {
    const localParts = [];
    const centralParts = [];
    let offset = 0;
    for (const [name, content] of files) {
      const nameBytes = enc(name);
      const data = enc(content);
      const local = new Uint8Array(30 + nameBytes.length + data.length);
      const lv = new DataView(local.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);
      lv.setUint32(18, data.length, true);
      lv.setUint32(22, data.length, true);
      lv.setUint16(26, nameBytes.length, true);
      local.set(nameBytes, 30);
      local.set(data, 30 + nameBytes.length);
      localParts.push(local);

      const central = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(central.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint32(20, data.length, true);
      cv.setUint32(24, data.length, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint32(42, offset, true);
      central.set(nameBytes, 46);
      centralParts.push(central);
      offset += local.length;
    }
    const cdSize = centralParts.reduce((s, p) => s + p.length, 0);
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, files.length, true);
    ev.setUint16(10, files.length, true);
    ev.setUint32(12, cdSize, true);
    ev.setUint32(16, offset, true);
    const total = offset + cdSize + eocd.length;
    const out = new Uint8Array(total);
    let pos = 0;
    for (const p of [...localParts, ...centralParts, eocd]) {
      out.set(p, pos);
      pos += p.length;
    }
    return out;
  };

  const bigShared = "A".repeat(120);
  const zipBytes = makeStoredZip([
    ["xl/sharedStrings.xml", `<sst><si><t>${bigShared}</t></si></sst>`],
    [
      "xl/worksheets/sheet1.xml",
      `<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>0</v></c><c r="C1" t="s"><v>0</v></c></row></sheetData></worksheet>`,
    ],
  ]);
  // Minimal DOMParser stub for Node to verify cumulative shared-string expansion budget.
  const prevDomParser = globalThis.DOMParser;
  globalThis.DOMParser = class {
    parseFromString(xml) {
      const stripXmlTags = (s) => {
        let out = "";
        let inTag = false;
        for (let i = 0; i < s.length; i += 1) {
          const ch = s[i];
          if (ch === "<") inTag = true;
          else if (ch === ">") inTag = false;
          else if (!inTag) out += ch;
        }
        return out;
      };
      const makeEl = (tag, attrs, body) => ({
        getAttribute: (k) => attrs[k] ?? null,
        getAttributeNS: () => null,
        textContent: stripXmlTags(body),
        getElementsByTagName: (name) => {
          const re = new RegExp(`<${name}\\b([^>]*)>([\\s\\S]*?)<\\/${name}>`, "g");
          const list = [];
          let m;
          while ((m = re.exec(body)) !== null) {
            const a = {};
            for (const am of m[1].matchAll(/([\w:-]+)="([^"]*)"/g)) a[am[1]] = am[2];
            list.push(makeEl(name, a, m[2]));
          }
          return list;
        },
      });
      return makeEl("root", {}, xml);
    }
  };
  try {
    const sheets = await parseXlsxSheets(zipBytes, { maxTotalChars: 200 });
    assert.equal(sheets.length, 1);
    assert.equal(sheets.truncated, true);
    assert.equal(sheets[0].truncated, true);
    const totalExpanded = sheets[0].rows.flat().reduce((s, cell) => s + cell.length, 0);
    assert.ok(totalExpanded <= 201, `expected expanded text <= 201, got ${totalExpanded}`);
  } finally {
    if (prevDomParser === undefined) delete globalThis.DOMParser;
    else globalThis.DOMParser = prevDomParser;
  }
});
