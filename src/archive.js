import { normalizePosixPath } from "./targets.js";

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });
const MAX_EXTRACT_BYTES = 8 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 2000;
const MAX_XLSX_SHEETS = 20;
const MAX_XLSX_ROWS = 2000;
const MAX_XLSX_COLS = 256;
const MAX_XLSX_CELL_CHARS = 4096;
const MAX_XLSX_TOTAL_CHARS = 2 * 1024 * 1024;
const MAX_XLSX_TOTAL_CELLS = 100_000;
const MAX_DOCX_BLOCKS = 500;
const MAX_DOCX_TABLE_ROWS = 500;
const MAX_DOCX_TABLE_COLS = 64;
const MAX_DOCX_TOTAL_CELLS = 5_000;
const MAX_DOCX_BLOCK_CHARS = 16_384;
const MAX_DOCX_CELL_CHARS = 4_096;
const MAX_DOCX_TOTAL_CHARS = 512 * 1024;

async function decompressBounded(format, compressedBytes, maxBytes = MAX_EXTRACT_BYTES) {
  if (typeof DecompressionStream !== "function") {
    throw new Error("Decompression is not supported in this browser runtime.");
  }
  const stream = new Blob([compressedBytes]).stream().pipeThrough(new DecompressionStream(format));
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error("Decompressed entry exceeds safety size limit.");
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore already released reader.
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Reads ZIP Central Directory entries (stored & deflate) with zip-bomb byte caps. */
export function parseZipEntries(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // Locate End of Central Directory signature (0x06054b50) from the end.
  let eocd = -1;
  const minOffset = Math.max(0, bytes.byteLength - 65_557);
  for (let i = bytes.byteLength - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Not a valid ZIP archive.");

  const cdCount = view.getUint16(eocd + 10, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  const entries = [];
  let pos = cdOffset;

  for (let i = 0; i < cdCount && entries.length < MAX_ARCHIVE_ENTRIES && pos + 46 <= bytes.byteLength; i++) {
    if (view.getUint32(pos, true) !== 0x02014b50) break;
    const method = view.getUint16(pos + 10, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const size = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localHeaderOffset = view.getUint32(pos + 42, true);
    const name = UTF8_DECODER.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + extraLen + commentLen;

    const isDir = name.endsWith("/");
    entries.push({
      name,
      size,
      compressedSize,
      method,
      isDir,
      async loadBytes() {
        if (isDir) return new Uint8Array(0);
        if (size > MAX_EXTRACT_BYTES || (method === 0 && compressedSize > MAX_EXTRACT_BYTES)) {
          throw new Error(`Entry ${name} exceeds the 8 MB inline preview limit.`);
        }
        if (localHeaderOffset + 30 > bytes.byteLength || view.getUint32(localHeaderOffset, true) !== 0x04034b50) {
          throw new Error(`Invalid ZIP local header for ${name}.`);
        }
        const localNameLen = view.getUint16(localHeaderOffset + 26, true);
        const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
        const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
        const dataEnd = dataStart + compressedSize;
        if (dataEnd > bytes.byteLength) throw new Error(`Truncated ZIP entry: ${name}`);
        const slice = bytes.subarray(dataStart, dataEnd);
        if (method === 0) return new Uint8Array(slice);
        if (method === 8) return decompressBounded("deflate-raw", slice, MAX_EXTRACT_BYTES);
        throw new Error(`Unsupported ZIP compression method (${method}) for ${name}.`);
      },
    });
  }
  return entries;
}

/** Parses raw `.tar` or gzipped `.tar.gz`/`.tgz` archives with ustar headers. */
export async function parseTarEntries(bytes) {
  let tarBytes = bytes;
  if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    tarBytes = await decompressBounded("gzip", bytes, 16 * 1024 * 1024);
  }
  const entries = [];
  let offset = 0;

  while (offset + 512 <= tarBytes.byteLength && entries.length < MAX_ARCHIVE_ENTRIES) {
    const header = tarBytes.subarray(offset, offset + 512);
    // Two consecutive zero blocks mark end-of-archive.
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const readStr = (start, len) => {
      let end = start;
      while (end < start + len && header[end] !== 0) end++;
      return UTF8_DECODER.decode(header.subarray(start, end));
    };
    const rawName = readStr(0, 100);
    const prefix = readStr(345, 155);
    const name = prefix ? `${prefix}/${rawName}` : rawName;
    const sizeOctal = readStr(124, 12).trim();
    const size = /^[0-7]+$/.test(sizeOctal) ? parseInt(sizeOctal, 8) : 0;
    const typeFlag = String.fromCharCode(header[156] || 48);
    const dataStart = offset + 512;
    const dataEnd = Math.min(tarBytes.byteLength, dataStart + size);
    offset = dataStart + Math.ceil(size / 512) * 512;

    if (!name || typeFlag === "x" || typeFlag === "g" || typeFlag === "L") continue;
    const isDir = typeFlag === "5" || name.endsWith("/");
    entries.push({
      name,
      size,
      compressedSize: size,
      isDir,
      async loadBytes() {
        if (isDir) return new Uint8Array(0);
        if (size > MAX_EXTRACT_BYTES) throw new Error(`Entry ${name} exceeds the 8 MB inline preview limit.`);
        return new Uint8Array(tarBytes.subarray(dataStart, dataEnd));
      },
    });
  }
  return entries;
}

/** Parses archive entries from `.zip`, `.tar`, `.tar.gz`, or `.tgz` bytes. */
export async function parseArchiveBytes(bytes, fileName = "") {
  const lower = String(fileName || "").toLowerCase();
  const isZipMagic = bytes.byteLength >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b;
  if (lower.endsWith(".zip") || isZipMagic) {
    return parseZipEntries(bytes);
  }
  return parseTarEntries(bytes);
}

function parseXmlDocument(xmlText) {
  if (typeof DOMParser === "undefined") {
    throw new Error("XML DOMParser is unavailable in this runtime.");
  }
  const doc = new DOMParser().parseFromString(xmlText, "application/xml");
  if (doc.getElementsByTagName("parsererror").length > 0) {
    throw new Error("Invalid XML document.");
  }
  return doc;
}

/** Extracts headings, paragraphs, and tables from a `.docx` file via ZIP + DOMParser. */
export async function parseDocxPreview(
  bytes,
  {
    maxBlocks = MAX_DOCX_BLOCKS,
    maxTableRows = MAX_DOCX_TABLE_ROWS,
    maxTableCols = MAX_DOCX_TABLE_COLS,
    maxTotalCells = MAX_DOCX_TOTAL_CELLS,
    maxBlockChars = MAX_DOCX_BLOCK_CHARS,
    maxCellChars = MAX_DOCX_CELL_CHARS,
    maxTotalChars = MAX_DOCX_TOTAL_CHARS,
  } = {},
) {
  const entries = parseZipEntries(bytes);
  const docEntry = entries.find((e) => e.name === "word/document.xml");
  if (!docEntry) throw new Error("Missing word/document.xml inside DOCX archive.");
  const xmlText = UTF8_DECODER.decode(await docEntry.loadBytes());
  const doc = parseXmlDocument(xmlText);
  const body = doc.getElementsByTagName("w:body")[0] || doc.documentElement;
  const blocks = [];
  let totalCells = 0;
  let totalChars = 0;
  let truncated = false;

  const textOfParagraph = (pNode) => {
    const parts = [];
    for (const node of Array.from(pNode.getElementsByTagName("w:t"))) {
      parts.push(node.textContent || "");
    }
    return parts.join("").trim();
  };

  const clampText = (value, maxItemChars) => {
    let text = value;
    if (text.length > maxItemChars) {
      text = `${text.slice(0, maxItemChars)}…`;
      truncated = true;
    }
    if (text.length > 0) {
      const remaining = maxTotalChars - totalChars;
      if (text.length > remaining) {
        text = remaining > 0 ? `${text.slice(0, remaining)}…` : "";
        truncated = true;
        totalChars = maxTotalChars;
      } else {
        totalChars += text.length;
      }
    }
    return text;
  };

  for (const child of Array.from(body.childNodes)) {
    if (child.nodeType !== 1) continue;
    const tag = child.localName || child.nodeName.split(":").pop();
    if (tag === "p") {
      if (blocks.length >= maxBlocks || totalChars >= maxTotalChars) {
        if (truncated) break;
        if (textOfParagraph(child)) {
          truncated = true;
          break;
        }
        continue;
      }
      const rawText = textOfParagraph(child);
      if (!rawText) continue;
      const text = clampText(rawText, maxBlockChars);
      const pStyle = child.getElementsByTagName("w:pStyle")[0]?.getAttribute("w:val") || "";
      const hMatch = /^Heading(\d)$/i.exec(pStyle);
      blocks.push({ kind: hMatch ? "heading" : "paragraph", level: hMatch ? Number(hMatch[1]) : 0, text });
    } else if (tag === "tbl") {
      const tableBlocked = blocks.length >= maxBlocks || totalCells >= maxTotalCells || totalChars >= maxTotalChars;
      if (tableBlocked) {
        if (!truncated && child.getElementsByTagName("w:tc").length > 0) {
          truncated = true;
        }
        if ((blocks.length >= maxBlocks || totalChars >= maxTotalChars) && truncated) break;
        continue;
      }
      const rows = [];
      for (const tr of Array.from(child.getElementsByTagName("w:tr"))) {
        if (rows.length >= maxTableRows || totalCells >= maxTotalCells || totalChars >= maxTotalChars) {
          if (tr.getElementsByTagName("w:tc").length > 0) {
            truncated = true;
            break;
          }
          continue;
        }
        const row = [];
        for (const tc of Array.from(tr.getElementsByTagName("w:tc"))) {
          if (row.length >= maxTableCols || totalCells >= maxTotalCells || totalChars >= maxTotalChars) {
            truncated = true;
            break;
          }
          const rawCellText = Array.from(tc.getElementsByTagName("w:p"))
            .map(textOfParagraph)
            .filter(Boolean)
            .join(" ");
          const cellText = clampText(rawCellText, maxCellChars);
          totalCells++;
          row.push(cellText);
        }
        if (row.length > 0) rows.push(row);
      }
      if (rows.length > 0) blocks.push({ kind: "table", rows });
    }
  }
  blocks.truncated = truncated;
  return blocks;
}

function colLettersToIndex(ref) {
  const match = /^([A-Z]{1,3})\d+$/i.exec(String(ref || "").trim());
  if (!match) return -1;
  const letters = match[1].toUpperCase();
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return col - 1;
}

/** Extracts sheet names and cell matrices from an `.xlsx` workbook via ZIP + DOMParser. */
export async function parseXlsxSheets(
  bytes,
  {
    maxSheets = MAX_XLSX_SHEETS,
    maxRows = MAX_XLSX_ROWS,
    maxCols = MAX_XLSX_COLS,
    maxCellChars = MAX_XLSX_CELL_CHARS,
    maxTotalChars = MAX_XLSX_TOTAL_CHARS,
    maxTotalCells = MAX_XLSX_TOTAL_CELLS,
  } = {},
) {
  const entries = parseZipEntries(bytes);
  const byName = new Map(entries.map((e) => [e.name, e]));

  // Shared strings table (optional).
  const sharedStrings = [];
  if (byName.has("xl/sharedStrings.xml")) {
    const ssDoc = parseXmlDocument(UTF8_DECODER.decode(await byName.get("xl/sharedStrings.xml").loadBytes()));
    for (const si of Array.from(ssDoc.getElementsByTagName("si"))) {
      const txt = Array.from(si.getElementsByTagName("t"))
        .map((t) => t.textContent || "")
        .join("");
      sharedStrings.push(txt);
    }
  }

  // Map workbook sheet r:id -> target worksheet path.
  const relTargets = new Map();
  if (byName.has("xl/_rels/workbook.xml.rels")) {
    const relsDoc = parseXmlDocument(
      UTF8_DECODER.decode(await byName.get("xl/_rels/workbook.xml.rels").loadBytes()),
    );
    for (const rel of Array.from(relsDoc.getElementsByTagName("Relationship"))) {
      const id = rel.getAttribute("Id");
      const target = rel.getAttribute("Target") || "";
      if (id && target) {
        const joined = target.startsWith("/") ? target.slice(1) : target.startsWith("xl/") ? target : `xl/${target}`;
        relTargets.set(id, normalizePosixPath(joined));
      }
    }
  }

  const sheetDefs = [];
  if (byName.has("xl/workbook.xml")) {
    const wbDoc = parseXmlDocument(UTF8_DECODER.decode(await byName.get("xl/workbook.xml").loadBytes()));
    for (const sheet of Array.from(wbDoc.getElementsByTagName("sheet"))) {
      const name = sheet.getAttribute("name") || `Sheet ${sheetDefs.length + 1}`;
      const rId = sheet.getAttribute("r:id") || sheet.getAttributeNS("http://schemas.openxmlformats.org/officeDocument/2006/relationships", "id");
      const target = (rId && relTargets.get(rId)) || `xl/worksheets/sheet${sheetDefs.length + 1}.xml`;
      if (byName.has(target)) sheetDefs.push({ name, entry: byName.get(target) });
    }
  }
  if (sheetDefs.length === 0) {
    for (const entry of entries) {
      if (/^xl\/worksheets\/sheet\d+\.xml$/i.test(entry.name)) {
        sheetDefs.push({ name: entry.name.split("/").pop().replace(/\.xml$/i, ""), entry });
      }
    }
  }

  const sheets = [];
  let totalChars = 0;
  let totalCells = 0;
  let workbookTruncated = sheetDefs.length > maxSheets;

  for (const def of sheetDefs.slice(0, maxSheets)) {
    if (totalChars >= maxTotalChars || totalCells >= maxTotalCells) {
      workbookTruncated = true;
      break;
    }
    const sheetDoc = parseXmlDocument(UTF8_DECODER.decode(await def.entry.loadBytes()));
    const rows = [];
    let maxColSeen = 0;
    const allRowNodes = Array.from(sheetDoc.getElementsByTagName("row"));
    let sheetTruncated = allRowNodes.length > maxRows;
    const rowNodes = allRowNodes.slice(0, maxRows);
    let budgetHit = false;
    for (const rowNode of rowNodes) {
      const row = [];
      for (const c of Array.from(rowNode.getElementsByTagName("c"))) {
        const ref = c.getAttribute("r") || "";
        const colIdx = ref ? colLettersToIndex(ref) : row.length;
        if (colIdx < 0 || colIdx >= maxCols) {
          if (colIdx >= maxCols) sheetTruncated = true;
          continue;
        }
        if (totalCells >= maxTotalCells || totalChars >= maxTotalChars) {
          sheetTruncated = true;
          workbookTruncated = true;
          budgetHit = true;
          break;
        }
        const type = c.getAttribute("t") || "";
        let val = "";
        if (type === "inlineStr") {
          val = Array.from(c.getElementsByTagName("t"))
            .map((t) => t.textContent || "")
            .join("");
        } else {
          const rawV = c.getElementsByTagName("v")[0]?.textContent || "";
          if (type === "s") val = sharedStrings[Number(rawV)] ?? rawV;
          else if (type === "b") val = rawV === "1" ? "TRUE" : "FALSE";
          else val = rawV;
        }
        if (val.length > maxCellChars) {
          val = `${val.slice(0, maxCellChars)}…`;
          sheetTruncated = true;
        }
        const remaining = maxTotalChars - totalChars;
        if (val.length > remaining) {
          val = remaining > 0 ? `${val.slice(0, remaining)}…` : "";
          sheetTruncated = true;
          workbookTruncated = true;
          budgetHit = true;
        }
        totalChars += val.length;
        totalCells++;
        row[colIdx] = val;
        if (colIdx + 1 > maxColSeen) maxColSeen = colIdx + 1;
        if (budgetHit) break;
      }
      if (row.length > 0) rows.push(row);
      if (budgetHit) break;
    }
    for (const r of rows) {
      for (let i = 0; i < maxColSeen; i++) {
        if (r[i] === undefined) r[i] = "";
      }
    }
    sheets.push({ name: def.name, rows, truncated: sheetTruncated || workbookTruncated });
  }
  sheets.truncated = workbookTruncated || sheets.some((s) => s.truncated);
  return sheets;
}
