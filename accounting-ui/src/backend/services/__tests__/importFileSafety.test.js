// Phase 5A.1 - bounded checks on uploaded import files (no database).
const ExcelJS = require("exceljs");
const JSZip = require("jszip");
const Safety = require("../importFileSafety");

async function workbook({ sheets = 1, rows = [] } = {}) {
  const wb = new ExcelJS.Workbook();
  for (let i = 0; i < sheets; i++) {
    const ws = wb.addWorksheet(i === 0 ? "Import Template" : `S${i}`);
    for (const r of rows) ws.addRow(r);
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}
async function rezip(buf, mutate) {
  const zip = await JSZip.loadAsync(buf);
  await mutate(zip);
  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}
const code = (fn) => {
  try {
    fn();
    return null;
  } catch (e) {
    return [e.statusCode, e.code];
  }
};
// central-directory header offsets of a ZIP buffer
function centralHeaders(buf) {
  let eocd = buf.length - 22;
  while (buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  const out = [];
  let p = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < buf.readUInt16LE(eocd + 10); i++) {
    const nameLen = buf.readUInt16LE(p + 28);
    out.push({ at: p, name: buf.toString("utf8", p + 46, p + 46 + nameLen), local: buf.readUInt32LE(p + 42) });
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return { eocd, headers: out };
}

describe("inspectXlsx", () => {
  test("a normal workbook passes and reports its parts", async () => {
    const r = Safety.inspectXlsx(await workbook({ rows: [["Voucher No"], ["JV-1"]] }));
    expect(r.worksheetCount).toBe(1);
    expect(r.totalUncompressedBytes).toBeGreaterThan(0);
  });

  test("not a ZIP, truncated, or a ZIP that is not a workbook -> 400 IMPORT_FILE_MALFORMED", async () => {
    expect(code(() => Safety.inspectXlsx(Buffer.from("hello, this is not a workbook at all")))).toEqual([400, "IMPORT_FILE_MALFORMED"]);
    const good = await workbook();
    expect(code(() => Safety.inspectXlsx(good.subarray(0, Math.floor(good.length / 2))))).toEqual([400, "IMPORT_FILE_MALFORMED"]);
    const zip = new JSZip();
    zip.file("readme.txt", "x");
    expect(code(() => Safety.inspectXlsx(Buffer.alloc(0)))).toEqual([400, "IMPORT_FILE_MALFORMED"]);
    const plainZip = await zip.generateAsync({ type: "nodebuffer" });
    expect(code(() => Safety.inspectXlsx(plainZip))).toEqual([400, "IMPORT_FILE_MALFORMED"]);
  });

  test("a decompression bomb (tiny file, huge content) is refused without inflating it fully", async () => {
    const bomb = await rezip(await workbook(), (z) => z.file("xl/media/pad.bin", Buffer.alloc(40 * 1024 * 1024, 0)));
    expect(bomb.length).toBeLessThan(200 * 1024); // compresses to almost nothing
    const r = code(() => Safety.inspectXlsx(bomb));
    expect([413, 400]).toContain(r[0]);
    expect(["IMPORT_FILE_TOO_LARGE_UNPACKED", "IMPORT_FILE_SUSPICIOUS"]).toContain(r[1]);
  });

  test("a part that LIES about its size is caught by the capped inflation", async () => {
    const buf = Buffer.from(await rezip(await workbook(), (z) => z.file("xl/media/pad.bin", Buffer.alloc(20 * 1024 * 1024, 7))));
    const { headers } = centralHeaders(buf);
    const h = headers.find((x) => x.name === "xl/media/pad.bin");
    buf.writeUInt32LE(1000, h.at + 24); // declared uncompressed size: 1,000 bytes
    buf.writeUInt32LE(1000, h.local + 22);
    expect(code(() => Safety.inspectXlsx(buf))).toEqual([413, "IMPORT_FILE_TOO_LARGE_UNPACKED"]);
  });

  // Explicit timeout (C2.5-2C, measured): building this fixture DEFLATEs 28 MB of
  // incompressible data in pure JS (JSZip). inspectXlsx itself takes ~20-35 ms.
  // Measured in Jest: 2.3-2.4 s alone; 4.4-5.0 s with the CPU saturated, which
  // crossed Jest's 5 s default once in a full run. The fixture and assertion are
  // unchanged (a STORE fixture would exercise inspectXlsx's other code path).
  test("total unpacked size across parts is limited", async () => {
    const buf = await rezip(await workbook(), (z) => {
      for (let i = 0; i < 4; i++) z.file(`xl/media/p${i}.bin`, require("crypto").randomBytes(7 * 1024 * 1024)); // incompressible
    });
    expect(code(() => Safety.inspectXlsx(buf))).toEqual([413, "IMPORT_FILE_TOO_LARGE_UNPACKED"]);
  }, 30000);

  test("encrypted parts, ZIP64 markers, unsafe names, too many parts, too many sheets and macros are refused", async () => {
    const base = await workbook();
    const enc = Buffer.from(base);
    const { headers, eocd } = centralHeaders(enc);
    enc.writeUInt16LE(enc.readUInt16LE(headers[0].at + 8) | 1, headers[0].at + 8);
    expect(code(() => Safety.inspectXlsx(enc))).toEqual([400, "IMPORT_FILE_ENCRYPTED"]);
    const z64 = Buffer.from(base);
    z64.writeUInt16LE(0xffff, eocd + 10);
    z64.writeUInt16LE(0xffff, eocd + 8);
    expect(code(() => Safety.inspectXlsx(z64))).toEqual([400, "IMPORT_FILE_MALFORMED"]);
    const traversal = await rezip(base, (z) => z.file("xl/../../evil.xml", "<x/>"));
    expect(code(() => Safety.inspectXlsx(traversal))).toEqual([400, "IMPORT_FILE_MALFORMED"]);
    const many = await rezip(base, (z) => { for (let i = 0; i < Safety.LIMITS.maxZipEntries; i++) z.file(`xl/extra/f${i}.xml`, "<x/>"); });
    expect(code(() => Safety.inspectXlsx(many))).toEqual([400, "IMPORT_FILE_TOO_COMPLEX"]);
    const sheets = await workbook({ sheets: Safety.LIMITS.maxWorksheets + 1 });
    expect(code(() => Safety.inspectXlsx(sheets))).toEqual([400, "IMPORT_FILE_TOO_COMPLEX"]);
    const macro = await rezip(base, (z) => z.file("xl/vbaProject.bin", Buffer.from("not really vba")));
    expect(code(() => Safety.inspectXlsx(macro))).toEqual([400, "IMPORT_FILE_MACROS"]);
  });
});

describe("inspectCsv / row shape", () => {
  test("UTF-8 text passes; NUL bytes, non-UTF-8, a renamed workbook and too many lines are refused", async () => {
    expect(Safety.inspectCsv(Buffer.from("a,b\r\nñ,2"), { maxLines: 10 })).toMatch(/ñ/);
    expect(code(() => Safety.inspectCsv(Buffer.from([0x61, 0x00, 0x62]), { maxLines: 10 }))).toEqual([400, "IMPORT_FILE_MALFORMED"]);
    expect(code(() => Safety.inspectCsv(Buffer.from([0x61, 0x2c, 0xf1, 0x0d, 0x0a]), { maxLines: 10 }))).toEqual([400, "IMPORT_FILE_ENCODING"]);
    const wbBuf = await workbook();
    expect(code(() => Safety.inspectCsv(wbBuf, { maxLines: 10 }))).toEqual([400, "IMPORT_FILE_MALFORMED"]);
    expect(code(() => Safety.inspectCsv(Buffer.from("a\n".repeat(11)), { maxLines: 10 }))).toEqual([413, "IMPORT_TOO_MANY_ROWS"]);
  });

  test("too many columns or an over-long cell is refused with its row", () => {
    expect(code(() => Safety.assertRowShape(new Array(Safety.LIMITS.maxColumns + 1).fill("x"), 7))).toEqual([400, "IMPORT_FILE_TOO_COMPLEX"]);
    let msg = "";
    try { Safety.assertRowShape(["ok", "y".repeat(Safety.LIMITS.maxCellChars + 1)], 9); } catch (e) { msg = e.message; }
    expect(msg).toMatch(/Row 9, column 2: the cell has 5001 characters; the limit is 5000/);
    expect(() => Safety.assertRowShape(new Array(Safety.LIMITS.maxColumns).fill("x"), 1)).not.toThrow();
  });
});

describe("formula injection", () => {
  test("isFormulaLike flags what spreadsheets execute, not ordinary text", () => {
    for (const v of ["=1+1", "=HYPERLINK(\"http://x\")", "+cmd", "@SUM(A1)", "\t=1", "-Rent", "-(1)", "  =x"]) expect([v, Safety.isFormulaLike(v)]).toEqual([v, true]);
    for (const v of ["Rent", "- rent", "-5", "-5.25", "a=b", "", "JV-001", "R&D"]) expect([v, Safety.isFormulaLike(v)]).toEqual([v, false]);
    expect(Safety.isFormulaLike(12)).toBe(false);
  });

  test("csvSafeCell neutralises formula starts and quotes as needed", () => {
    expect(Safety.csvSafeCell("=1+1")).toBe("'=1+1");
    expect(Safety.csvSafeCell("+x")).toBe("'+x");
    expect(Safety.csvSafeCell("-x")).toBe("'-x");
    expect(Safety.csvSafeCell("@x")).toBe("'@x");
    expect(Safety.csvSafeCell("a,b")).toBe('"a,b"');
    expect(Safety.csvSafeCell('=A1,"x"')).toBe('"\'=A1,""x"""');
    expect(Safety.csvSafeCell(null)).toBe("");
    expect(Safety.csvSafeCell(5)).toBe("5");
  });
});
