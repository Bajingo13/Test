const TemplateService = require("../services/beginningBalanceTemplateService");
const ImportService = require("../services/beginningBalanceImportService");
const CurrencyService = require("../services/currencyService");

const SUPPORTED_MODULES = ["gl", "ar", "ap"];

function checkModule(req, res) {
  const { module } = req.params;
  if (!SUPPORTED_MODULES.includes(module)) {
    res.status(400).json({ message: `Unsupported module "${module}"` });
    return null;
  }
  return module;
}

exports.getTemplate = async (req, res) => {
  const module = checkModule(req, res);
  if (!module) return;

  try {
    const format = req.query.format === "csv" ? "csv" : "xlsx";
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);
    // Multi-Branch Phase C-3: the template's reference sheets list only the
    // accounts / parties usable in the (validated) branch, and say which
    // branch the file is for.
    const output = await TemplateService.buildTemplate(module, format, companyId, { user: req.user, requestedBranchId: req.query.branchId });
    const filenameBase = `${module.toUpperCase()}_Beginning_Balance_Template`;

    if (format === "csv") {
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${filenameBase}.csv"`);
      res.send(output);
    } else {
      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
      );
      res.setHeader("Content-Disposition", `attachment; filename="${filenameBase}.xlsx"`);
      res.send(Buffer.from(output));
    }
  } catch (err) {
    console.error("BEGINNING BALANCE TEMPLATE ERROR:", err);
    res.status(err.statusCode || 500).json({ message: err.message || "Failed to generate template", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  }
};

exports.previewImport = async (req, res) => {
  const module = checkModule(req, res);
  if (!module) return;

  try {
    if (!req.file) {
      return res.status(400).json({ message: "No file uploaded" });
    }

    const duplicateMode = req.body.duplicateMode === "SKIP_EXISTING" ? "SKIP_EXISTING" : "REJECT";

    const result = await ImportService.previewImport({
      module,
      buffer: req.file.buffer,
      filename: req.file.originalname,
      duplicateMode,
      user: req.user,
      branchId: req.body.branchId, // Phase C-3 - resolved and validated server-side
      // Phase C2.2d: the company the page works in (multi-company users must name
      // one); validated against the user by resolveCompanyIdForWrite in the service.
      companyId: req.body.companyId,
    });

    res.json({ success: true, ...result });
  } catch (err) {
    console.error("BEGINNING BALANCE PREVIEW ERROR:", err);
    res
      .status(err.statusCode || 500)
      .json({ message: err.message || "Failed to preview import", headers: err.headers, ...(err.statusCode && err.code ? { code: err.code } : {}) });
  }
};

exports.commitImport = async (req, res) => {
  const module = checkModule(req, res);
  if (!module) return;

  try {
    const { batchId } = req.body;
    if (!batchId) {
      return res.status(400).json({ message: "batchId is required" });
    }

    // Phase C2.2d: the company is forwarded (validated in the service); a batch of
    // another company - or one whose owner cannot be determined - answers 404.
    const result = await ImportService.commitImport({ module, batchId, user: req.user, branchId: req.body.branchId, companyId: req.body.companyId });
    res.json(result);
  } catch (err) {
    console.error("BEGINNING BALANCE COMMIT ERROR:", err);
    res.status(err.statusCode || 500).json({ message: err.message || "Failed to commit import", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  }
};

exports.getImportHistory = async (req, res) => {
  const module = checkModule(req, res);
  if (!module) return;

  try {
    // Phase C2.2d: only the resolved company's batches in branches the user may see.
    const history = await ImportService.getImportHistory(module, { user: req.user, companyId: req.query.companyId });
    res.json({ success: true, history });
  } catch (err) {
    console.error("BEGINNING BALANCE IMPORT HISTORY ERROR:", err);
    res.status(err.statusCode || 500).json({ message: err.statusCode ? err.message : "Failed to load import history" });
  }
};

exports.getBatchErrors = async (req, res) => {
  const module = checkModule(req, res);
  if (!module) return;

  try {
    const { batchId } = req.params;
    // Phase C2.2d: only a batch of the resolved company / a visible branch (else 404).
    const errorRows = await ImportService.getBatchErrorRows(module, batchId, { user: req.user, companyId: req.query.companyId });

    if (req.query.format === "csv") {
      const csv = ImportService.buildErrorCsv(errorRows);
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${module.toUpperCase()}_Import_Batch_${batchId}_Errors.csv"`);
      res.send(csv);
    } else {
      res.json({ success: true, errorRows });
    }
  } catch (err) {
    console.error("BEGINNING BALANCE BATCH ERRORS ERROR:", err);
    res.status(err.statusCode || 500).json({ message: err.statusCode ? err.message : "Failed to load batch errors" });
  }
};
