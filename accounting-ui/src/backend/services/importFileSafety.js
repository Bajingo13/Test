// Phase 5A.1 - bounded, defensive checks on an uploaded import file BEFORE it
// reaches a parser (ExcelJS / csv-parse), so a malicious or oversized file
// cannot exhaust memory or CPU and nothing is ever created from it.
//
// .xlsx (a ZIP package): the central directory is read and every entry is
// actually inflated here with a hard output cap (zlib maxOutputLength) - the
// sizes a ZIP *declares* are never trusted on their own (a "ZIP bomb" can lie
// about them). Refused: not a ZIP / truncated / ZIP64 / encrypted entries /
// compression other than stored or deflate / unsafe or duplicate entry names /
// too many entries / an entry or the whole package decompressing beyond the
// limits / an extreme compression ratio / not an Excel workbook / macros /
// too many worksheets. Only then is the (now known-bounded) file handed to
// ExcelJS, whose loaded sheet is then checked for rows, columns and cell length.
//
// .csv: must be UTF-8 text (no NUL bytes, not a renamed ZIP), a bounded number
// of lines, columns and characters per record and per cell.
//
// Every refusal is a 400 / 413 HttpError with a plain message - never a stack,
// path or library internals.
const zlib = require("zlib");
const { HttpError } = require("../lib/httpError");

const LIMITS = Object.freeze({
  maxZipEntries: 200,
  maxEntryUncompressedBytes: 16 * 1024 * 1024,
  maxTotalUncompressedBytes: 24 * 1024 * 1024,
  maxCompressionRatio: 150, // only checked for entries above 1 MB uncompressed
  maxWorksheets: 20,
  maxColumns: 50,
  maxCellChars: 5000,
  maxCsvRecordChars: 100000,
});

const bad = (message, code = "IMPORT_FILE_MALFORMED", status = 400) => new HttpError(status, message, code);
const NOT_XLSX = "The file is not a valid Excel workbook (.xlsx). Open it in Excel and save it as \"Excel Workbook (*.xlsx)\", or use the CSV template.";

function findEndOfCentralDirectory(buf) {
  const min = Math.max(0, buf.length - (22 + 0xffff));
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) return i;
  }
  return -1;
}

// -> { entries: [{ name, size }], worksheetCount }
function inspectXlsx(buffer, limits = LIMITS) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22 || buffer.readUInt32LE(0) !== 0x04034b50) throw bad(NOT_XLSX);
  const eocd = findEndOfCentralDirectory(buffer);
  if (eocd < 0) throw bad(NOT_XLSX);
  const diskEntries = buffer.readUInt16LE(eocd + 8);
  const totalEntries = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff || diskEntries !== totalEntries) {
    throw bad("The workbook uses an unsupported ZIP format (ZIP64 or multi-part). Save it again in Excel as .xlsx.");
  }
  if (totalEntries === 0) throw bad(NOT_XLSX);
  if (totalEntries > limits.maxZipEntries) throw bad(`The workbook contains too many internal parts (${totalEntries}; limit ${limits.maxZipEntries}).`, "IMPORT_FILE_TOO_COMPLEX");
  if (cdOffset + cdSize > eocd) throw bad(NOT_XLSX);

  const names = new Set();
  const entries = [];
  let totalOut = 0;
  let p = cdOffset;
  for (let n = 0; n < totalEntries; n++) {
    if (p + 46 > eocd || buffer.readUInt32LE(p) !== 0x02014b50) throw bad(NOT_XLSX);
    const flags = buffer.readUInt16LE(p + 8);
    const method = buffer.readUInt16LE(p + 10);
    const compSize = buffer.readUInt32LE(p + 20);
    const size = buffer.readUInt32LE(p + 24);
    const nameLen = buffer.readUInt16LE(p + 28);
    const extraLen = buffer.readUInt16LE(p + 30);
    const commentLen = buffer.readUInt16LE(p + 32);
    const localOffset = buffer.readUInt32LE(p + 42);
    if (p + 46 + nameLen > eocd) throw bad(NOT_XLSX);
    const name = buffer.toString("utf8", p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;

    if (flags & 0x1) throw bad("The workbook is password-protected or encrypted. Remove the protection, save, and upload again.", "IMPORT_FILE_ENCRYPTED");
    if (method !== 0 && method !== 8) throw bad("The workbook uses an unsupported compression method. Save it again in Excel as .xlsx.");
    if (!name || name.includes("\0") || name.includes("\\") || name.startsWith("/") || /(^|\/)\.\.(\/|$)/.test(name)) throw bad(NOT_XLSX);
    const key = name.toLowerCase();
    if (names.has(key)) throw bad(NOT_XLSX);
    names.add(key);
    if (compSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) throw bad("The workbook uses an unsupported ZIP format (ZIP64). Save it again in Excel as .xlsx.");
    if (size > limits.maxEntryUncompressedBytes) throw bad("The workbook is too large once unpacked. Remove unused sheets, images or formatting, or split the file.", "IMPORT_FILE_TOO_LARGE_UNPACKED", 413);
    if (size > 1024 * 1024 && size / Math.max(compSize, 1) > limits.maxCompressionRatio) throw bad("The workbook's content is compressed in an unusual way and was refused for safety. Save it again in Excel as .xlsx.", "IMPORT_FILE_SUSPICIOUS");
    if (name.endsWith("/")) { entries.push({ name, size: 0 }); continue; } // directory record

    // actual inflation, capped - the declared size is not trusted
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== 0x04034b50) throw bad(NOT_XLSX);
    const start = localOffset + 30 + buffer.readUInt16LE(localOffset + 26) + buffer.readUInt16LE(localOffset + 28);
    if (start + compSize > buffer.length) throw bad(NOT_XLSX);
    const data = buffer.subarray(start, start + compSize);
    const cap = Math.min(limits.maxEntryUncompressedBytes, limits.maxTotalUncompressedBytes - totalOut);
    let outLength;
    if (method === 0) {
      outLength = compSize;
    } else {
      try {
        outLength = zlib.inflateRawSync(data, { maxOutputLength: Math.max(cap, 1) }).length;
      } catch (e) {
        if (e && (e.code === "ERR_BUFFER_TOO_LARGE" || e instanceof RangeError)) {
          throw bad("The workbook is too large once unpacked. Remove unused sheets, images or formatting, or split the file.", "IMPORT_FILE_TOO_LARGE_UNPACKED", 413);
        }
        throw bad(NOT_XLSX);
      }
    }
    if (outLength !== size) throw bad(NOT_XLSX);
    totalOut += outLength;
    if (totalOut > limits.maxTotalUncompressedBytes) throw bad("The workbook is too large once unpacked. Remove unused sheets, images or formatting, or split the file.", "IMPORT_FILE_TOO_LARGE_UNPACKED", 413);
    entries.push({ name, size: outLength });
  }

  if (!names.has("[content_types].xml") || !names.has("xl/workbook.xml")) throw bad(NOT_XLSX);
  if ([...names].some((x) => x === "xl/vbaproject.bin")) throw bad("Macro-enabled workbooks are not accepted. Save the file as a regular .xlsx workbook.", "IMPORT_FILE_MACROS");
  const worksheetCount = [...names].filter((x) => /^xl\/worksheets\/[^/]+\.xml$/.test(x)).length;
  if (worksheetCount === 0) throw bad(NOT_XLSX);
  if (worksheetCount > limits.maxWorksheets) throw bad(`The workbook has ${worksheetCount} sheets; the limit is ${limits.maxWorksheets}. Remove the extra sheets.`, "IMPORT_FILE_TOO_COMPLEX");
  return { entries, worksheetCount, totalUncompressedBytes: totalOut };
}

// .csv: text checks before csv-parse; returns the decoded text.
function inspectCsv(buffer, { maxLines }) {
  if (!Buffer.isBuffer(buffer)) throw bad("The CSV file could not be read.");
  if (buffer.length >= 4 && buffer.readUInt32LE(0) === 0x04034b50) throw bad("This file is an Excel workbook saved with a .csv name. Upload it as .xlsx, or save it as \"CSV UTF-8\".");
  if (buffer.includes(0)) throw bad("The CSV file contains binary data. Save the sheet as \"CSV UTF-8 (Comma delimited)\" and try again.");
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    throw bad("The CSV file is not UTF-8 text. In Excel use Save As > \"CSV UTF-8 (Comma delimited)\" and try again.", "IMPORT_FILE_ENCODING");
  }
  let lines = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++;
  if (lines > maxLines) throw bad(`The file has more than ${maxLines} lines. Split it into smaller files.`, "IMPORT_TOO_MANY_ROWS", 413);
  return text;
}

// Sheet / record shape checks shared by both formats.
function assertRowShape(values, rowNumber, limits = LIMITS) {
  if (values.length > limits.maxColumns) {
    throw bad(`Row ${rowNumber} has ${values.length} columns; the limit is ${limits.maxColumns}. Remove the extra columns.`, "IMPORT_FILE_TOO_COMPLEX");
  }
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (typeof v === "string" && v.length > limits.maxCellChars) {
      throw bad(`Row ${rowNumber}, column ${i + 1}: the cell has ${v.length} characters; the limit is ${limits.maxCellChars}.`, "IMPORT_CELL_TOO_LONG");
    }
  }
}

// Spreadsheet formula injection. A value a spreadsheet would run as a formula
// when the data is opened later (=, +, @, tab / CR, or "-" followed by a
// letter / bracket) is refused in text fields; a plain negative number is not
// text. Downloadable CSV built by the server goes through csvSafeCell.
function isFormulaLike(value) {
  if (typeof value !== "string") return false;
  const s = value.replace(/^[ ]+/, "");
  return /^[=+@\t\r]/.test(s) || /^-[^\d\s.,]/.test(s);
}
function csvSafeCell(value) {
  let s = value === null || value === undefined ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

module.exports = { LIMITS, inspectXlsx, inspectCsv, assertRowShape, isFormulaLike, csvSafeCell };
