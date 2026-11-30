// Phase 5A - Transaction Upload / Import (Journal Vouchers first).
// Every route needs BOTH the module's own CREATE permission and the dedicated
// TRANSACTIONS.IMPORT / CREATE permission (granted to no role by default -
// see phase5a_transaction_import_migration.sql). Importing never posts.
const express = require("express");
const multer = require("multer");
const path = require("path");
const { authenticateToken } = require("../lib/auth");
const authorizePermission = require("../middleware/authorizePermission");
const { requestMeta } = require("../lib/audit");
const JvImport = require("../services/jvImportService");

const router = express.Router();

// Busboy stops AT its limit: one byte more, so a file of exactly the limit is
// accepted and anything larger is refused (413).
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: JvImport.MAX_FILE_BYTES + 1, files: 1, fields: 10, fieldSize: 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase();
    if ([".csv", ".xlsx"].includes(ext)) return cb(null, true);
    const err = new Error(ext === ".xls"
      ? "Legacy .xls files are not supported. Save the file as .xlsx (Excel Workbook) or .csv and try again."
      : "Only .xlsx or .csv files can be imported.");
    err.statusCode = 415;
    return cb(err);
  },
});
function handleUpload(req, res, next) {
  upload.single("file")(req, res, (err) => {
    if (!err) return next();
    if (err.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({ message: `The file is larger than the ${JvImport.MAX_FILE_BYTES / 1024 / 1024} MB limit.`, code: "IMPORT_FILE_TOO_LARGE" });
    }
    return res.status(err.statusCode || 400).json({ message: err.message || "File upload failed", code: err.statusCode === 415 ? "IMPORT_FILE_TYPE" : "IMPORT_UPLOAD_FAILED" });
  });
}

const canImportJv = [
  authenticateToken,
  authorizePermission("TRANSACTIONS.JV", "CREATE"),
  authorizePermission("TRANSACTIONS.IMPORT", "CREATE"),
];

function fail(res, err, label) {
  if (!err || !err.statusCode || err.statusCode >= 500) console.error(`${label} ERROR:`, err);
  const status = err && err.statusCode ? err.statusCode : 500;
  res.status(status).json({
    message: status >= 500 ? "The import could not be completed." : err.message,
    ...(err && err.code && status < 500 ? { code: err.code } : {}),
    ...(err && err.details ? { details: err.details } : {}),
  });
}

router.get("/jv/template", ...canImportJv, async (req, res) => {
  try {
    const format = String(req.query.format || "xlsx").toLowerCase() === "csv" ? "csv" : "xlsx";
    const t = await JvImport.buildTemplate(format);
    res.setHeader("Content-Type", t.contentType);
    res.setHeader("Content-Disposition", `attachment; filename="${t.filename}"`);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(t.buffer);
  } catch (err) {
    fail(res, err, "JV IMPORT TEMPLATE");
  }
});

router.post("/jv/preview", ...canImportJv, handleUpload, async (req, res) => {
  try {
    const result = await JvImport.preview({
      buffer: req.file ? req.file.buffer : null,
      filename: req.file ? req.file.originalname : null,
      user: req.user,
      companyId: req.body ? req.body.companyId : undefined,
      branchId: req.body ? req.body.branchId : undefined,
      meta: requestMeta(req),
    });
    res.json(result);
  } catch (err) {
    fail(res, err, "JV IMPORT PREVIEW");
  }
});

router.post("/jv/commit", ...canImportJv, async (req, res) => {
  try {
    const result = await JvImport.commit({ batchId: req.body ? req.body.batchId : null, user: req.user, companyId: req.body ? req.body.companyId : undefined, meta: requestMeta(req) });
    res.json(result);
  } catch (err) {
    fail(res, err, "JV IMPORT COMMIT");
  }
});

// Phase 5A.1: a preview's errors as CSV (formula-injection safe).
router.get("/jv/batches/:id/errors.csv", ...canImportJv, async (req, res) => {
  try {
    const r = await JvImport.errorReportCsv({ batchId: req.params.id, user: req.user, companyId: req.query.companyId });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${r.filename}"`);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.send(r.csv);
  } catch (err) {
    fail(res, err, "JV IMPORT ERROR REPORT");
  }
});

router.get("/jv/batches", ...canImportJv, async (req, res) => {
  try {
    res.json({ batches: await JvImport.listBatches({ user: req.user, companyId: req.query.companyId }) });
  } catch (err) {
    fail(res, err, "JV IMPORT HISTORY");
  }
});

module.exports = router;
