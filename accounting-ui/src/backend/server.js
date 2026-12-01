require("dotenv").config({ path: require("path").join(__dirname, ".env") });

const path = require("path");
const fs = require("fs");
const express = require("express");
const cors = require("cors");
const rateLimit = require("express-rate-limit");
const pool = require("./db");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const { authenticateToken } = require("./lib/auth");
const { HttpError } = require("./lib/httpError");
const { logAudit, requestMeta } = require("./lib/audit");
// Authentication security: 15-minute inactivity sessions + failed-login alerts.
const { signSessionToken, SESSION_IDLE_SECONDS } = require("./lib/sessionPolicy");
const SecurityAlertService = require("./services/securityAlertService");
const authorizePermission = require("./middleware/authorizePermission");

// 20 attempts per 15 minutes per IP, on top of the per-account lockout
// below - the two are independent layers (one IP hammering many usernames,
// one username being hammered from many IPs).
const loginRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: "Too many login attempts. Please try again later." },
});
const LedgerReportService = require("./services/LedgerReportService");
const FinancialStatementService = require("./services/financialStatementService");
const FinancialStatementStructureService = require("./services/financialStatementStructureService");
const StructuredStatementRequest = require("./lib/structuredStatementRequest");
const { reportPeriodMiddleware, filterByDocumentPeriod } = require("./lib/reportPeriod");
const GroupCodeClassification = require("./services/groupCodeClassification");
const ReportSectionService = require("./services/reportSectionService");
const ArStatementService = require("./services/ArStatementService");
const ApStatementService = require("./services/ApStatementService");
const ArBillingsCollectionsService = require("./services/ArBillingsCollectionsService");
const ArOverdueAccountsService = require("./services/ArOverdueAccountsService");
const ApListOfPayablesPaymentsService = require("./services/ApListOfPayablesPaymentsService");
const ApOverdueAccountsService = require("./services/ApOverdueAccountsService");
const FixedAssetLapsingService = require("./services/FixedAssetLapsingService");
const { buildXlsxTemplate, buildMultiSheetXlsxTemplate } = require("./services/TemplateExportService");
const { templateImportUpload, coaImportUpload, handleUpload } = require("./lib/uploadMiddleware");
const COAImportService = require("./services/COAImportService");
const ImportBranchResolver = require("./services/importBranchResolver");
const FileSetupDeleteService = require("./services/fileSetupDeleteService");
const TemplateExamples = require("./services/templateExamples");
const GroupCodeImportService = require("./services/GroupCodeImportService");
const GenLibImportService = require("./services/GenLibImportService");
const GLBeginningBalanceService = require("./services/GLBeginningBalanceService");
const BeginningBalanceBranchService = require("./services/beginningBalanceBranchService"); // Multi-Branch Phase C-3
const BeginningBalanceCurrencyService = require("./services/beginningBalanceCurrencyService");
const TrialBalanceDifferenceService = require("./services/trialBalanceDifferenceService");
const TrialBalanceCheckerService = require("./services/trialBalanceCheckerService");
const { computeEwtTaxableBase, computeEwtAmount } = require("./services/ewtCalculationService");
const { loadVatControlAccountIds } = require("./services/vatControlAccounts");
const TransactionPrintDataService = require("./services/transactionPrintDataService");
const EmailService = require("./services/emailService");
const OrEmailService = require("./services/orEmailService");
const OrPdfService = require("./services/orPdfService");
const EwtLibraryService = require("./services/ewtLibraryService");
const CurrencyService = require("./services/currencyService");
const { postedOnlySql } = require("./services/reportRecognitionService");
const OutputVatReportService = require("./services/outputVatReportService");
const { assertVoucherNoUnique, handleVoucherDupError, normalizeVoucherNo } = require("./services/voucherNumberService");
const { assertRequiredTransactionLines, assertRequiredQuotationLines } = require("./services/transactionLineValidation");
const TransactionCurrencyService = require("./services/transactionCurrencyService");
const PaymentDetails = require("./services/paymentDetailsService");
const AgingReportService = require("./services/agingReportService");
const AccountingPeriodService = require("./services/accountingPeriodService");
const TaxEntryService = require("./services/taxEntryService");
const { resolveTaxWithholding, resolveApvTaxWithholding, createApvRecord } = require("./services/apvCreateService");
const { assertApvTaxLines } = require("./services/apvTaxLineGuard"); // Phase 5B.1B
const EwtReportReconciliationService = require("./services/ewtReportReconciliationService");
const { assertWriteStatus, assertReason, unwindCvApplications, CANCELLED, VOID } = require("./services/voidCancelService");
const MemoReversal = require("./services/memoReversalSql"); // Phase 4F
const ApReversal = require("./services/apReversalSql"); // Phase 4F.1
const { findPostedReversalJv, buildReversalLine, buildReversalTaxEntry, reversalVoucherNo, REVERSAL_SOURCE_MODULE } = require("./services/reversalService");
const ReversalGuard = require("./services/reversalGuardService"); // Phase 4D
// Multi-Branch Foundation: same-branch payment application + branch-preserving reversal.
const { assertSameBranchApplication } = require("./services/branchApplicationGuard");
const ReversalBranchService = require("./services/reversalBranchService");
const BranchResolution = require("./lib/branchResolution");
const ActiveBranch = require("./lib/activeBranchContext");
const GenLibCodePolicy = require("./services/genlibCodePolicy");
const { assertCoaCodeAllowed } = require("./services/coaLookupService");
const InvoiceVerificationService = require("./services/invoiceVerificationService");

console.log("ENV FILE:", require("path").resolve(".env"));
console.log("JWT_SECRET loaded:", Boolean(process.env.JWT_SECRET));

const app = express();

// Railway (and any single-reverse-proxy host) sits in front of this app and
// sets X-Forwarded-For itself - without telling Express to trust it,
// express-rate-limit refuses to trust that header (ERR_ERL_UNEXPECTED_X_
// FORWARDED_FOR) since an untrusted client could otherwise forge it to
// dodge rate limits. `1` means "trust exactly one hop" (Railway's own
// edge), not every hop - req.ip still can't be spoofed by the actual
// client past that one trusted proxy.
app.set("trust proxy", 1);

const allowedOrigins = (process.env.FRONTEND_URL || "http://localhost:5173")
  .split(",")
  .map((origin) => origin.trim());

app.use(cors({
  origin: allowedOrigins,
  credentials: true
}));

app.use(express.json());
// System-wide Active Branch (X-Active-Branch): a request context that can only
// NARROW what the user may already see (lib/activeBranchContext). Never an
// authorization grant; explicit ?branchId / ?branch parameters take precedence.
app.use("/api", require("./lib/activeBranchContext").middleware);
// Multi-Branch Phase C-1: transactions are branch-owned. /api/<module>/:id is
// isolated by branch before the module routes run (services/transactionBranchEnforcement).
const TxBranch = require("./services/transactionBranchEnforcement");
TxBranch.registerIsolation(app);
// Maker-Checker Release 1 (lib/postingControl.js) and the safe error answer (D1).
const PostingControl = require("./lib/postingControl");
const PermissionService = require("./services/permissionService");
const requireSuperAdmin = require("./middleware/requireSuperAdmin");
const { sendRouteError } = require("./lib/routeError");

app.get("/health", (req, res) => {
  res.json({ status: "ok" });
});


// Checkpoint 3B: payment-status recompute + payment-application logic
// lives in paymentApplicationService.js (extracted so it's directly
// unit-testable against the real DB) - destructured here so every
// existing call site below keeps calling these by the same bare names.
const {
  updateInvoicePaymentStatus,
  updateApvPaymentStatus,
  applyInvoicePayment,
  applyApvPayment,
  assertApvPayable,
  applyForeignSettlementToLines,
  settleApBeginning, // Phase 4F.2B
  unsettleApBeginning, // Phase 4F.2B
  ownPendingAllocation, // Phase 4F.2B
  stripRealizedFxLines, // Phase 4F.2C
} = require("./services/paymentApplicationService");

// Checkpoint 3FX (section 26): one audit entry per OR/CV that actually
// realized an FX difference, written on the SAME `conn` as the rest of
// the post so it only survives if the whole atomic transaction commits -
// an audit record for a rolled-back post would be worse than none.
// Per-application detail (source rate/payment rate/source base/payment
// base/FX account) is already fully reconstructable from
// transaction_applications itself (section 9), so this entry summarizes
// rather than repeats it.
async function logFxSettlementAudit(conn, { req, moduleKey, appliedType, appliedId, applications, fxResult, companyId }) {
  if (!fxResult || (fxResult.totalGainAmount === 0 && fxResult.totalLossAmount === 0)) return;

  const withFx = applications.filter((a) => a && a.fxDifference !== 0);
  await logAudit(conn, {
    module: moduleKey,
    entityType: appliedType,
    entityId: appliedId,
    companyId,
    action: "FOREIGN_SETTLEMENT_POSTED",
    description:
      `${appliedType} #${appliedId} posted a realized foreign-exchange settlement: ` +
      `Gain ${fxResult.totalGainAmount.toFixed(2)}, Loss ${fxResult.totalLossAmount.toFixed(2)}`,
    afterData: {
      totalGainAmount: fxResult.totalGainAmount,
      totalLossAmount: fxResult.totalLossAmount,
      applications: withFx.map((a) => ({
        sourceType: a.sourceCurrencyCode ? "INV/APV" : null,
        foreignAmountApplied: a.foreignAmountApplied,
        sourceExchangeRate: a.sourceExchangeRate,
        paymentExchangeRate: a.paymentExchangeRate,
        sourceBaseAmount: a.sourceBaseAmount,
        paymentBaseAmount: a.paymentBaseAmount,
        fxDifference: a.fxDifference,
        fxDirection: a.fxDirection,
        fxAccountCode: a.fxAccount?.accountCode || null,
      })),
    },
    user: req.user,
    ...requestMeta(req),
  });
}

// ===================== LOGIN =====================

const MAX_FAILED_LOGIN_ATTEMPTS = 5;
const LOCKOUT_MINUTES = 15;
const { recordFailedLogin } = require("./lib/loginAttempts");

app.post("/api/login", loginRateLimiter, async (req, res) => {
  try {
    const { password } = req.body;
    // One login identifier: the USERNAME or the account's E-MAIL (both unique,
    // matched case-insensitively by the columns' collation). A username match
    // wins over an e-mail match. Every other rule below - lockout, counters, the
    // third-failure alert, the generic answer - is unchanged and per account.
    const identifier = typeof req.body.username === "string" ? req.body.username.trim() : "";
    const username = identifier;
    const { ipAddress, userAgent } = requestMeta(req);

    const [rows] = identifier
      ? await pool.execute(
          `SELECT id, username, password, role, status, token_version, failed_login_count, locked_until,
             (locked_until IS NOT NULL AND locked_until > NOW()) AS is_locked
           FROM users WHERE username = ? OR email = ?
           ORDER BY (username = ?) DESC, id
           LIMIT 1`,
          [identifier, identifier, identifier]
        )
      : [[]];

    if (rows.length === 0) {
      await logAudit(pool, {
        module: "AUTH", entityType: "LOGIN", action: "LOGIN_FAILURE",
        description: `Login failed for unknown username "${username}"`,
        ipAddress, userAgent,
      });
      return res.status(401).json({
        success: false,
        message: "Invalid username or password",
      });
    }

    const user = rows[0];

    if (user.is_locked) {
      await logAudit(pool, {
        module: "AUTH", entityType: "LOGIN", action: "LOGIN_FAILURE",
        description: `Login blocked for ${user.username} - account locked until ${user.locked_until}`,
        user, ipAddress, userAgent,
      });
      return res.status(403).json({
        success: false,
        message: "Account temporarily locked due to repeated failed attempts. Please try again later.",
      });
    }

    // If your passwords are still plain text, temporarily use:
    // const isMatch = password === user.password;

    const isMatch = await bcrypt.compare(password, user.password);

    if (!isMatch) {
      // Atomic per-account increment + lockout + expired-lockout reset
      // (lib/loginAttempts.js). The lockout is committed BEFORE any e-mail work,
      // so nothing about e-mail delivery can affect it.
      const attempt = await recordFailedLogin(pool, user.id, { maxAttempts: MAX_FAILED_LOGIN_ATTEMPTS, lockoutMinutes: LOCKOUT_MINUTES });
      if (attempt.alreadyLocked) {
        await logAudit(pool, {
          module: "AUTH", entityType: "LOGIN", action: "LOGIN_FAILURE",
          description: `Login blocked for ${user.username} - account locked by a concurrent attempt`,
          user, ipAddress, userAgent,
        });
        return res.status(403).json({
          success: false,
          message: "Account temporarily locked due to repeated failed attempts. Please try again later.",
        });
      }
      const nextCount = attempt.count;
      const lockingNow = attempt.lockingNow;

      await logAudit(pool, {
        module: "AUTH", entityType: "LOGIN", action: "LOGIN_FAILURE",
        description: (lockingNow
          ? `Login failed for ${user.username} - account locked for ${LOCKOUT_MINUTES} minutes after ${nextCount} failed attempts`
          : `Login failed for ${user.username} (attempt ${nextCount}/${MAX_FAILED_LOGIN_ATTEMPTS})`) +
          (attempt.streakReset ? " - previous lockout had expired, new attempt streak" : ""),
        user, ipAddress, userAgent,
      });

      // 3rd consecutive failure -> one security email to the account's address
      // (services/securityAlertService.js). Not awaited: the response below is the
      // same generic 401 for every account and never waits for SMTP.
      SecurityAlertService.handleFailedLogin(user, nextCount, { ipAddress, userAgent });

      return res.status(401).json({
        success: false,
        message: "Invalid username or password",
      });
    }

    if (user.status && user.status !== "ACTIVE") {
      await logAudit(pool, {
        module: "AUTH", entityType: "LOGIN", action: "LOGIN_FAILURE",
        description: `Login blocked for ${user.username} - account status is ${user.status}`,
        user, ipAddress, userAgent,
      });
      return res.status(403).json({
        success: false,
        message: "This account is not active. Contact your administrator.",
      });
    }

    // 15-minute inactivity session (lib/sessionPolicy.js); refreshed by
    // POST /api/auth/keepalive while the user is active.
    const token = signSessionToken(user);

    pool.execute(
      "UPDATE users SET last_login_at = NOW(), failed_login_count = 0, locked_until = NULL WHERE id = ?",
      [user.id]
    ).catch((err) => {
      console.error("UPDATE LAST LOGIN ERROR:", err.message);
    });

    await logAudit(pool, {
      module: "AUTH", entityType: "LOGIN", action: "LOGIN_SUCCESS",
      description: `${user.username} logged in`,
      user, ipAddress, userAgent,
    });

    res.json({
      success: true,
      message: "Login successful",
      token,
      expiresInSeconds: SESSION_IDLE_SECONDS,
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
      },
    });
  } catch (err) {
    console.error("LOGIN ERROR:", err);
    res.status(500).json({ message: "Server error" });
  }
});

// ===================== GENERAL LIBRARIES API =====================

app.get("/api/genlib", authenticateToken, authorizePermission("FILESETUP.GENLIB", "VIEW"), async (req, res) => {
  try {
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);
    // Multi-Branch Foundation: shared (branch_id NULL) + authorized branch-only rows.
    const visibleBranchIds = await BranchResolution.setupBranchIds(req.user, { companyId, requestedBranchId: req.query.branchId });
    const [rows] = await pool.execute(`
      SELECT
        id,
        code,
        branch_id AS branchId,
        party_type AS type,
        name,
        status,
        DATE_FORMAT(start_date, '%Y-%m-%d') AS startDate,
        address1,
        address2,
        address3,
        attention,
        position,
        telephone,
        fax,
        mobile,
        tin,
        email,
        atc_code AS atcCode,
        ewt_code AS ewtCode,
        category,
        branch_code AS branchCode,
        rdo_code AS rdoCode,
        notes,
        is_prospective AS isProspective,
        is_client AS isClient,
        DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS createdAt
      FROM general_libraries
      WHERE company_id = ? AND ${BranchResolution.setupVisibilitySql("general_libraries", visibleBranchIds)}
      ORDER BY id DESC
    `, [companyId]);

    const records = rows.map((row) => ({
      ...row,
      isProspective: Boolean(row.isProspective),
      isClient: Boolean(row.isClient),
    }));

    res.json(records);
  } catch (err) {
    if (err.statusCode && err.statusCode < 500) return res.status(err.statusCode).json({ message: err.message, code: err.code });
    console.error("GET GENLIB ERROR:", err);
    res.status(500).json({ message: "Failed to load General Libraries" });
  }
});

// P1 TC1-022: a General Library party must have a code, a name and a known
// type - a blank-name party showed up as an empty option in every party and
// Gen Ref picker and made Save Draft fail on any line that picked it. Omitted
// optional fields are stored as NULL instead of failing with a 500.
const GENLIB_PARTY_TYPES = ["CUSTOMER", "SUPPLIER", "EMPLOYEE", "AFFILIATE", "BRANCH", "OTHER"];
const GENLIB_OPTIONAL_FIELDS = ["status", "startDate", "address1", "address2", "address3", "attention", "position", "telephone", "fax", "mobile", "tin", "email", "atcCode", "ewtCode", "category", "branchCode", "rdoCode", "notes"];
function normalizeGenlibInput(body) {
  const item = { ...(body || {}) };
  const code = String(item.code ?? "").trim();
  const name = String(item.name ?? "").trim();
  const type = String(item.type ?? item.partyType ?? "").trim().toUpperCase();
  if (!code) throw new HttpError(400, "Code is required.", "GENLIB_CODE_REQUIRED");
  if (!name) throw new HttpError(400, "Name is required.", "GENLIB_NAME_REQUIRED");
  if (!GENLIB_PARTY_TYPES.includes(type)) throw new HttpError(400, `Type must be one of: ${GENLIB_PARTY_TYPES.join(", ")}.`, "GENLIB_TYPE_INVALID");
  for (const f of GENLIB_OPTIONAL_FIELDS) if (item[f] === undefined || item[f] === "") item[f] = f === "status" ? "ACTIVE" : null;
  return { ...item, code, name, type };
}

app.post("/api/genlib", authenticateToken, authorizePermission("FILESETUP.GENLIB", "CREATE"), async (req, res) => {
  try {
    const item = normalizeGenlibInput(req.body);
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, item.companyId);
    // Multi-Branch Foundation: optional branch-only party (validated, never trusted).
    const branchId = await BranchResolution.resolveBranch(req.user, companyId, req.body?.branchId, { required: false });

    // Branch-aware code identity (genlibCodePolicy), checked and inserted in
    // one transaction so a concurrent writer cannot slip the same code in.
    const conn = await pool.getConnection();
    let result;
    try {
      await conn.beginTransaction();
      await GenLibCodePolicy.assertGenLibCodeAllowed(conn, { companyId, code: item.code, branchId, partyType: item.type });
    [result] = await conn.execute(
      `INSERT INTO general_libraries (
        company_id, code, party_type, name, status, start_date,
        address1, address2, address3, attention, position,
        telephone, fax, mobile, tin, email,
        atc_code, ewt_code, category, branch_code, rdo_code,
        notes, is_prospective, is_client, branch_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        companyId,
        item.code,
        item.type,
        item.name,
        item.status,
        item.startDate,
        item.address1,
        item.address2,
        item.address3,
        item.attention,
        item.position,
        item.telephone,
        item.fax,
        item.mobile,
        item.tin,
        item.email,
        item.atcCode,
        item.ewtCode,
        item.category,
        item.branchCode,
        item.rdoCode,
        item.notes,
        item.isProspective ? 1 : 0,
        item.isClient ? 1 : 0,
        branchId,
      ]
    );
      await conn.commit();
    } catch (txErr) {
      await conn.rollback().catch(() => {});
      throw txErr;
    } finally {
      conn.release();
    }

    res.json({
      success: true,
      message: "Record created successfully",
      id: result.insertId,
    });
  } catch (err) {
    const dbRefusal = GenLibCodePolicy.fromDatabaseError(err);
    if (dbRefusal) return res.status(dbRefusal.statusCode).json({ message: dbRefusal.message, code: dbRefusal.code });
    console.error("CREATE GENLIB ERROR:", err);

    if (err.statusCode) return res.status(err.statusCode).json({ message: err.message, code: err.code });
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(400).json({ message: "Code already exists" });
    }

    res.status(500).json({ message: "Failed to create record" });
  }
});

app.put("/api/genlib/:id", authenticateToken, authorizePermission("FILESETUP.GENLIB", "EDIT"), async (req, res) => {
  try {
    const { id } = req.params;
    const item = normalizeGenlibInput(req.body);
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, item.companyId);

    const [ownerRows] = await pool.execute("SELECT company_id, branch_id FROM general_libraries WHERE id = ?", [id]);
    if (!ownerRows.length || ownerRows[0].company_id !== companyId) {
      return res.status(404).json({ message: "Record not found" });
    }
    // Multi-Branch Foundation: another branch's record does not exist for this user;
    // branchId (when sent) moves it - validated - and null makes it shared again.
    await BranchResolution.assertSetupRecordVisible(req.user, ownerRows[0].branch_id);
    const branchId = req.body && Object.prototype.hasOwnProperty.call(req.body, "branchId")
      ? await BranchResolution.resolveBranch(req.user, companyId, req.body.branchId, { required: false })
      : ownerRows[0].branch_id;

    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      await GenLibCodePolicy.assertGenLibCodeAllowed(conn, { companyId, code: item.code, branchId, partyType: item.type, excludeId: id });
    await conn.execute(
      `UPDATE general_libraries SET
        code = ?,
        party_type = ?,
        name = ?,
        status = ?,
        start_date = ?,
        address1 = ?,
        address2 = ?,
        address3 = ?,
        attention = ?,
        position = ?,
        telephone = ?,
        fax = ?,
        mobile = ?,
        tin = ?,
        email = ?,
        atc_code = ?,
        ewt_code = ?,
        category = ?,
        branch_code = ?,
        rdo_code = ?,
        notes = ?,
        is_prospective = ?,
        is_client = ?,
        branch_id = ?
      WHERE id = ? AND company_id = ?`,
      [
        item.code,
        item.type,
        item.name,
        item.status,
        item.startDate,
        item.address1,
        item.address2,
        item.address3,
        item.attention,
        item.position,
        item.telephone,
        item.fax,
        item.mobile,
        item.tin,
        item.email,
        item.atcCode,
        item.ewtCode,
        item.category,
        item.branchCode,
        item.rdoCode,
        item.notes,
        item.isProspective ? 1 : 0,
        item.isClient ? 1 : 0,
        branchId,
        id,
        companyId,
      ]
    );
      await conn.commit();
    } catch (txErr) {
      await conn.rollback().catch(() => {});
      throw txErr;
    } finally {
      conn.release();
    }

    res.json({
      success: true,
      message: "Record updated successfully",
    });
  } catch (err) {
    const dbRefusal = GenLibCodePolicy.fromDatabaseError(err);
    if (dbRefusal) return res.status(dbRefusal.statusCode).json({ message: dbRefusal.message, code: dbRefusal.code });
    console.error("UPDATE GENLIB ERROR:", err);
    if (err.statusCode) return res.status(err.statusCode).json({ message: err.message, code: err.code });
    if (err.code === "ER_DUP_ENTRY") return res.status(400).json({ message: "Code already exists" });
    res.status(500).json({ message: "Failed to update record" });
  }
});

app.delete("/api/genlib/:id", authenticateToken, authorizePermission("FILESETUP.GENLIB", "DELETE"), async (req, res) => {
  try {
    const { id } = req.params;
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId || req.body?.companyId);

    const [ownerRows] = await pool.execute("SELECT company_id, branch_id FROM general_libraries WHERE id = ?", [id]);
    if (!ownerRows.length || ownerRows[0].company_id !== companyId) {
      return res.status(404).json({ message: "Record not found" });
    }
    await BranchResolution.assertSetupRecordVisible(req.user, ownerRows[0].branch_id);

    // Post-File-Setup fix: a party that transactions / beginning balances /
    // templates use is never deleted (no FK protects these references).
    const [[party]] = await pool.execute("SELECT id, code, company_id, branch_id FROM general_libraries WHERE id = ?", [id]);
    const references = await FileSetupDeleteService.countPartyReferences(party);
    if (Object.keys(references).length) {
      return res.status(409).json({
        message: "This record cannot be deleted because transactions, beginning balances or templates use it. Set it INACTIVE instead.",
        code: "GENLIB_IN_USE",
        error: "GENLIB_IN_USE",
        references,
      });
    }

    await pool.execute("DELETE FROM general_libraries WHERE id = ? AND company_id = ?", [id, companyId]);

    res.json({
      success: true,
      message: "Record deleted successfully",
    });
  } catch (err) {
    if (err.statusCode && err.statusCode < 500) return res.status(err.statusCode).json({ message: err.message, code: err.code });
    console.error("DELETE GENLIB ERROR:", err);
    res.status(500).json({ message: "Failed to delete record" });
  }
});

// Branches the template's "Branches" sheet lists: those of the request's
// company when it resolves, otherwise of every company the user belongs to.
async function templateOwnerBranches(req, { companyScoped }) {
  let companyId = null;
  if (companyScoped) {
    try {
      companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);
    } catch {
      companyId = null;
    }
  }
  return ImportBranchResolver.templateBranchRows(req.user, { companyId });
}

const OWNING_BRANCH_INSTRUCTIONS = (recordLabel) => [
  `Owning Branch is optional. Leave it blank (or type SHARED) for a shared ${recordLabel} that every branch of the company can use - this is the default and how every earlier import worked.`,
  `To create a branch-only ${recordLabel}, enter a Branch Code from the 'Branches' sheet. Only ACTIVE branches you are authorized for are accepted; an unknown, inactive, unauthorized or ambiguous branch skips the row with the reason.`,
  "A blank Owning Branch is never assigned to a branch automatically, even when the company has only one branch.",
  "The preview shows where every row will go (Shared or the branch code) before anything is saved.",
];

app.get("/api/genlib/template", authenticateToken, authorizePermission("FILESETUP.GENLIB", "VIEW"), async (req, res) => {
  try {
    const branches = await templateOwnerBranches(req, { companyScoped: true });
    const columns = [
        { key: "code", header: "Code", width: 14 },
        { key: "type", header: "Type", width: 14 },
        { key: "name", header: "Name", width: 28 },
        { key: "status", header: "Status", width: 12 },
        { key: "startDate", header: "Start Date", width: 14, note: "Format: YYYY-MM-DD" },
        { key: "address1", header: "Address1", width: 22 },
        { key: "address2", header: "Address2", width: 22 },
        { key: "address3", header: "Address3", width: 22 },
        { key: "attention", header: "Attention", width: 18 },
        { key: "position", header: "Position", width: 16 },
        { key: "telephone", header: "Telephone", width: 16 },
        { key: "fax", header: "Fax", width: 16 },
        { key: "mobile", header: "Mobile", width: 16 },
        { key: "tin", header: "TIN", width: 16 },
        { key: "email", header: "Email", width: 22 },
        { key: "atcCode", header: "ATC Code", width: 12 },
        { key: "ewtCode", header: "EWT Code", width: 12 },
        { key: "category", header: "Category", width: 14 },
        { key: "branchCode", header: "Branch Code", width: 14, note: "The party's BIR / TIN branch code (e.g. 000). Not the branch that owns the record - see Owning Branch." },
        { key: "rdoCode", header: "RDO Code", width: 12 },
        { key: "notes", header: "Notes", width: 24 },
        { key: "isProspective", header: "Is Prospective", width: 14, note: "YES or NO" },
        { key: "isClient", header: "Is Client", width: 12, note: "YES or NO" },
        { key: "owningBranch", header: "Owning Branch", width: 16, note: "Optional. Blank or SHARED = shared by every branch. Or a Branch Code from the 'Branches' sheet for a branch-only record." },
    ];
    // No example on the import sheet (the only sheet the importer reads) - it
    // is on the separate "Example" sheet (templateExamples.js).
    const buffer = await buildMultiSheetXlsxTemplate({ sheets: [{
      type: "import",
      name: "General Libraries",
      columns,
      dropdowns: {
        type: GenLibImportService.PARTY_TYPES,
        status: GenLibImportService.STATUS_OPTIONS,
        category: GenLibImportService.CATEGORY_OPTIONS,
        isProspective: ["YES", "NO"],
        isClient: ["YES", "NO"],
      },
    }, {
      type: "reference",
      name: "Branches",
      columns: [
        { key: "code", header: "Branch Code", width: 18 },
        { key: "name", header: "Branch Name", width: 30 },
        { key: "company", header: "Company", width: 30 },
      ],
      rows: [{ code: ImportBranchResolver.SHARED_KEYWORD, name: "Shared by every branch (default)", company: "" }, ...branches],
    }, {
      type: "reference",
      name: "Example",
      columns,
      rows: [TemplateExamples.GENLIB_EXAMPLE],
    }, {
      type: "instructions",
      name: "Instructions",
      title: "General Libraries Import Template",
      meta: [`Generated ${new Date().toISOString().slice(0, 10)}. The Branches sheet lists the active branches you may assign at that time.`],
      sections: [
        { heading: "How the import works", body: [
          "Only the first sheet ('General Libraries') is read. Code, Type and Name are required.",
          "The first sheet starts empty - enter your records from row 2. The 'Example' sheet shows a filled-in row for reference and is never imported.",
          "If a file from an older template still contains its example row (CUST-001 Sample Customer Inc.), that row is skipped with a reason, not imported.",
          "Codes are unique per Owning Branch within the company: the same code may be owned by several branches (with the same Type), but a shared code cannot also be used by a branch-only record (or the reverse). Existing codes are never overwritten; they are skipped with a reason.",
          "You see a preview first; nothing is saved until you confirm.",
        ] },
        { heading: "Owning Branch", body: OWNING_BRANCH_INSTRUCTIONS("party") },
      ],
    }] });

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader("Content-Disposition", 'attachment; filename="General_Libraries_Template.xlsx"');
    res.send(Buffer.from(buffer));
  } catch (err) {
    console.error("GENLIB TEMPLATE ERROR:", err);
    res.status(500).json({ message: "Failed to generate template" });
  }
});

// General Libraries import: preview -> confirm (same flow as COA / Group
// Codes). The preview only parses + validates (zero writes). Confirm
// resubmits the SAME file to /api/genlib/import, which parses and validates
// it again against the database as it is at that moment, then inserts every
// ready row in one transaction. Both use the existing upload middleware and
// FILESETUP.GENLIB CREATE permission.
async function parseGenLibImportFile(req, res) {
  if (!req.file) {
    res.status(400).json({ message: "No file uploaded" });
    return null;
  }
  // The import's company - resolved BEFORE validation (preview and confirm
  // alike) so existing codes and Owning Branch are checked within it.
  let companyId;
  try {
    companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.body?.companyId || req.query.companyId);
  } catch (err) {
    res.status(err.statusCode || 400).json({ message: err.message, code: err.code });
    return null;
  }
  const parsed = await GenLibImportService.parseAndValidateRows(req.file.buffer, req.file.originalname, { companyId, user: req.user });
  parsed.companyId = companyId;
  if (parsed.headers.length === 0) {
    res.status(400).json({ message: "The file appears to be empty" });
    return null;
  }
  if (parsed.missingRequiredColumns) {
    res.status(400).json({ message: "Could not find required Code and Name columns in the file", headers: parsed.headers });
    return null;
  }
  return parsed;
}

app.post(
  "/api/genlib/import/preview",
  authenticateToken,
  authorizePermission("FILESETUP.GENLIB", "CREATE"),
  handleUpload(templateImportUpload.single("file")),
  async (req, res) => {
    try {
      const parsed = await parseGenLibImportFile(req, res);
      if (!parsed) return;
      const { ready, skipped, warnings, hasOwnerColumn } = parsed;
      res.json({
        success: true,
        totalRows: ready.length + skipped.length,
        readyCount: ready.length,
        // owningBranch only when the file has the Owning Branch column, so a
        // legacy file's preview is exactly what it was.
        ready: ready.map((r) => ({ row: r.row, code: r.code, name: r.name, type: r.type, status: r.status, ...(hasOwnerColumn ? { owningBranch: r.owningBranchLabel } : {}) })),
        ...(hasOwnerColumn ? { ownership: ImportBranchResolver.ownershipSummary(ready) } : {}),
        skipped,
        warnings,
      });
    } catch (err) {
      console.error("GENLIB IMPORT PREVIEW ERROR:", err);
      res.status(500).json({ message: "Failed to read the file. Please check its format and try again." });
    }
  }
);

app.post(
  "/api/genlib/import",
  authenticateToken,
  authorizePermission("FILESETUP.GENLIB", "CREATE"),
  handleUpload(templateImportUpload.single("file")),
  async (req, res) => {
    try {
      const parsed = await parseGenLibImportFile(req, res);
      if (!parsed) return;
      const { ready, skipped, warnings, companyId } = parsed;

      let imported;
      try {
        imported = await GenLibImportService.insertGenLibRows(ready, companyId);
      } catch (insertErr) {
        // insertGenLibRows already rolled back - zero rows from this request
        // were committed. A duplicate here means another user created one of
        // these codes after this request validated the file.
        console.error("GENLIB IMPORT - BATCH INSERT FAILED, ROLLED BACK:", insertErr);
        // a code created / changed by another user meanwhile: the unique key
        // (ER_DUP_ENTRY), the code-registry triggers or a registry deadlock
        const concurrent = GenLibCodePolicy.isConcurrentCodeConflict(insertErr);
        return res.status(concurrent ? 409 : 500).json({
          success: false,
          message: concurrent
            ? "Another user created one of these codes while the import was running. The import was rolled back and no records were imported. Please try again."
            : "Import failed and was rolled back. No records were imported from this file. Please try again.",
          skipped,
          warnings,
        });
      }

      res.json({ success: true, imported, skipped, warnings });
    } catch (err) {
      console.error("GENLIB IMPORT ERROR:", err);
      res.status(500).json({ message: "Failed to import general libraries", error: err.message });
    }
  }
);

async function syncBankCodeForAccount(conn, coaId, code, title, validations) {
  const isBankAccount = (validations || []).includes("BANK / CASH");

  const [existing] = await conn.execute(
    "SELECT id FROM bank_codes WHERE coa_account_id = ?",
    [coaId]
  );

  if (isBankAccount) {
    if (existing.length > 0) {
      await conn.execute(
        "UPDATE bank_codes SET coa_code = ?, status = 'ACTIVE' WHERE coa_account_id = ?",
        [code, coaId]
      );
    } else {
      await conn.execute(
        `INSERT INTO bank_codes (bank_code, bank_name, account_name, coa_account_id, coa_code, status)
         VALUES (?, ?, ?, ?, ?, 'ACTIVE')`,
        [code, title, title, coaId, code]
      );
    }
  } else if (existing.length > 0) {
    await conn.execute(
      "UPDATE bank_codes SET status = 'INACTIVE' WHERE coa_account_id = ?",
      [coaId]
    );
  }
}

// ===================== COA API =====================

app.get("/api/coa", authenticateToken, authorizePermission("FILESETUP.COA", "VIEW"), async (req, res) => {
  try {
    // Multi-Branch Foundation: shared accounts (branch_id NULL - the existing
    // system-wide COA) + branch-only accounts of the caller's authorized branches.
    const visibleBranchIds = await BranchResolution.setupBranchIds(req.user, { requestedBranchId: req.query.branchId });
    const [accounts] = await pool.execute(`
      SELECT
        id,
        code,
        DATE_FORMAT(account_date, '%Y-%m-%d') AS date,
        title,
        account_class AS accountClass,
        description,
        branch_id AS branchId,
        DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS createdAt
      FROM chart_of_accounts
      WHERE ${BranchResolution.setupVisibilitySql("chart_of_accounts", visibleBranchIds)}
      ORDER BY id DESC
    `);

    for (const account of accounts) {
      const [validations] = await pool.execute(
        "SELECT validation_name FROM coa_validations WHERE coa_id = ?",
        [account.id]
      );

      const [groups] = await pool.execute(
        `SELECT
          id,
          group_code AS code,
          group_description AS description
        FROM coa_groups
        WHERE coa_id = ?`,
        [account.id]
      );

      account.validations = validations.map(
        (item) => item.validation_name
      );

      account.groups = groups;
    }

    res.json(accounts);
  } catch (err) {
    if (err.statusCode && err.statusCode < 500) return res.status(err.statusCode).json({ message: err.message, code: err.code });
    console.error("GET COA ERROR:", err);

    res.status(500).json({
      message: "Failed to load Chart of Accounts",
    });
  }
});

// TC-FS-001: server-side COA validation. The COA page already requires Code
// and Title; the API accepted blank values (MySQL stores '' in NOT NULL
// columns) and answered an invalid class / missing date with a 500. Same
// rules as the page, enforced on the server: 400 with a clear message.
const COA_CLASS_OPTIONS = ["ASSET", "LIABILITY", "EQUITY", "INCOME", "EXPENSE"];
function validateCoaInput(body) {
  const code = String(body?.code ?? "").trim();
  const title = String(body?.title ?? "").trim();
  const accountClass = String(body?.accountClass ?? "").trim().toUpperCase();
  const date = String(body?.date ?? "").trim();
  if (!code) throw new HttpError(400, "Code is required.", "COA_CODE_REQUIRED");
  if (!title) throw new HttpError(400, "Title is required.", "COA_TITLE_REQUIRED");
  if (!COA_CLASS_OPTIONS.includes(accountClass)) throw new HttpError(400, `Class must be one of: ${COA_CLASS_OPTIONS.join(", ")}.`, "COA_CLASS_INVALID");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, "Date is required (YYYY-MM-DD).", "COA_DATE_REQUIRED");
  return { code, title, accountClass, date };
}

// TC-FS-001: an account that is still referenced must not be deleted - the
// reference check now lives in services/fileSetupDeleteService.js (moved
// unchanged) so the single DELETE and the bulk Delete Selected share it.
const { countCoaReferences } = FileSetupDeleteService;

// Bulk "Delete Selected" (Post-File-Setup): the same permission as the single
// DELETE route, the same rules per record (fileSetupDeleteService), every id
// reported (deleted / blocked / skipped / failed). Nothing cascades.
function bulkDeleteRoute(path, permission, makeDeleteOne) {
  app.post(path, authenticateToken, authorizePermission(...permission), async (req, res) => {
    const parsed = FileSetupDeleteService.parseIds(req.body?.ids);
    if (parsed.error) return res.status(400).json({ message: parsed.error, code: "BULK_DELETE_INVALID" });
    try {
      const deleteOne = await makeDeleteOne(req);
      res.json(await FileSetupDeleteService.bulk(parsed.ids, deleteOne));
    } catch (err) {
      if (err.statusCode && err.statusCode < 500) return res.status(err.statusCode).json({ message: err.message, code: err.code });
      console.error(`BULK DELETE ${path} ERROR:`, err);
      res.status(500).json({ message: "Bulk delete failed. Nothing further was deleted." });
    }
  });
}
const auditMeta = (req) => ({ ipAddress: req.ip || null, userAgent: req.get("user-agent") || null });
bulkDeleteRoute("/api/coa/bulk-delete", ["FILESETUP.COA", "DELETE"], async (req) => (id) => FileSetupDeleteService.deleteCoa(req.user, id, { meta: auditMeta(req), bulk: true }));
bulkDeleteRoute("/api/genlib/bulk-delete", ["FILESETUP.GENLIB", "DELETE"], async (req) => {
  const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.body?.companyId || req.query.companyId);
  return (id) => FileSetupDeleteService.deleteGenLib(req.user, id, companyId, { meta: auditMeta(req), bulk: true });
});
bulkDeleteRoute("/api/group-codes/bulk-delete", ["FILESETUP.GROUP_CODES", "CONFIGURE"], async (req) => (id) => FileSetupDeleteService.deleteGroupCode(req.user, id, { meta: auditMeta(req), bulk: true }));
bulkDeleteRoute("/api/report-sections/bulk-delete", ["FILESETUP.REPORT_SECTIONS", "CONFIGURE"], async (req) => (id) => FileSetupDeleteService.deleteReportSection(req.user, id, { meta: auditMeta(req), bulk: true }));

app.post("/api/coa", authenticateToken, authorizePermission("FILESETUP.COA", "CREATE"), async (req, res) => {
  let input;
  try {
    input = validateCoaInput(req.body);
  } catch (err) {
    return res.status(err.statusCode || 400).json({ message: err.message, code: err.code });
  }
  const conn = await pool.getConnection();

  try {
    const { description, validations, groups } = req.body;
    const { code, date, title, accountClass } = input;
    // Multi-Branch Foundation: optional branch-only account (validated).
    const branchId = await BranchResolution.resolveBranchAnyCompany(req.user, req.body?.branchId);

    await conn.beginTransaction();
    // Multi-Branch Phase B: shared / branch code rules (locking check in this txn).
    await assertCoaCodeAllowed(conn, { code, branchId, accountClass });

    const [result] = await conn.execute(
      `INSERT INTO chart_of_accounts 
        (code, account_date, title, account_class, description, branch_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [code, date, title, accountClass, description ?? null, branchId]
    );

    const coaId = result.insertId;

    for (const validation of validations || []) {
      await conn.execute(
        "INSERT INTO coa_validations (coa_id, validation_name) VALUES (?, ?)",
        [coaId, validation]
      );
    }

    for (const group of groups || []) {
      await conn.execute(
        "INSERT INTO coa_groups (coa_id, group_code, group_description) VALUES (?, ?, ?)",
        [coaId, group.code, group.description]
      );
    }

    await syncBankCodeForAccount(conn, coaId, code, title, validations);

    await conn.commit();

    res.json({
      success: true,
      message: "Account created successfully",
      id: coaId,
    });
  } catch (err) {
    await conn.rollback();
    console.error("CREATE COA ERROR:", err);
    if (err.statusCode && err.statusCode < 500) return res.status(err.statusCode).json({ message: err.message, code: err.code });

    if (err.code === "ER_DUP_ENTRY") {
      return res.status(400).json({ message: "Account code already exists" });
    }

    res.status(500).json({ message: "Failed to create account" });
  } finally {
    conn.release();
  }
});

app.put("/api/coa/:id", authenticateToken, authorizePermission("FILESETUP.COA", "EDIT"), async (req, res) => {
  let input;
  try {
    input = validateCoaInput(req.body);
  } catch (err) {
    return res.status(err.statusCode || 400).json({ message: err.message, code: err.code });
  }
  const conn = await pool.getConnection();

  try {
    const { id } = req.params;
    const { description, validations, groups } = req.body;
    const { code, date, title, accountClass } = input;
    // Multi-Branch Foundation: another branch's account does not exist for this
    // user; branchId (when sent) moves it - validated - and null makes it shared.
    const [ownerRows] = await conn.execute("SELECT branch_id FROM chart_of_accounts WHERE id = ?", [id]);
    if (ownerRows.length) await BranchResolution.assertSetupRecordVisible(req.user, ownerRows[0].branch_id);
    const branchId = req.body && Object.prototype.hasOwnProperty.call(req.body, "branchId")
      ? await BranchResolution.resolveBranchAnyCompany(req.user, req.body.branchId)
      : (ownerRows[0]?.branch_id ?? null);

    await conn.beginTransaction();
    await assertCoaCodeAllowed(conn, { code, branchId, accountClass, excludeId: Number(id) });

    await conn.execute(
      `UPDATE chart_of_accounts 
       SET code = ?, account_date = ?, title = ?, account_class = ?, description = ?, branch_id = ?
       WHERE id = ?`,
      [code, date, title, accountClass, description ?? null, branchId, id]
    );

    await conn.execute("DELETE FROM coa_validations WHERE coa_id = ?", [id]);
    await conn.execute("DELETE FROM coa_groups WHERE coa_id = ?", [id]);

    for (const validation of validations || []) {
      await conn.execute(
        "INSERT INTO coa_validations (coa_id, validation_name) VALUES (?, ?)",
        [id, validation]
      );
    }

    for (const group of groups || []) {
      await conn.execute(
        "INSERT INTO coa_groups (coa_id, group_code, group_description) VALUES (?, ?, ?)",
        [id, group.code, group.description]
      );
    }

    await syncBankCodeForAccount(conn, id, code, title, validations);

    await conn.commit();

    res.json({
      success: true,
      message: "Account updated successfully",
    });
  } catch (err) {
    await conn.rollback();
    console.error("UPDATE COA ERROR:", err);
    if (err.statusCode && err.statusCode < 500) return res.status(err.statusCode).json({ message: err.message, code: err.code });
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(400).json({ message: "Account code already exists" });
    }
    res.status(500).json({ message: "Failed to update account" });
  } finally {
    conn.release();
  }
});

app.delete("/api/coa/:id", authenticateToken, authorizePermission("FILESETUP.COA", "DELETE"), async (req, res) => {
  try {
    const { id } = req.params;

    const [accountRows] = await pool.execute("SELECT id, code, branch_id FROM chart_of_accounts WHERE id = ?", [id]);
    if (accountRows.length) await BranchResolution.assertSetupRecordVisible(req.user, accountRows[0].branch_id);
    if (accountRows.length) {
      const references = await countCoaReferences(accountRows[0]);
      if (Object.keys(references).length) {
        return res.status(409).json({
          message: "This account cannot be deleted because it is used by transactions, beginning balances or other setup records.",
          code: "COA_IN_USE",
          error: "COA_IN_USE",
          references,
        });
      }
    }

    await pool.execute("DELETE FROM chart_of_accounts WHERE id = ?", [id]);

    res.json({
      success: true,
      message: "Account deleted successfully",
    });
  } catch (err) {
    if (err.statusCode && err.statusCode < 500) return res.status(err.statusCode).json({ message: err.message, code: err.code });
    console.error("DELETE COA ERROR:", err);
    res.status(500).json({ message: "Failed to delete account" });
  }
});

app.get("/api/coa/template", authenticateToken, authorizePermission("FILESETUP.COA", "VIEW"), async (req, res) => {
  try {
    const branches = await templateOwnerBranches(req, { companyScoped: false });
    const columns = [
        { key: "code", header: "Code", width: 14 },
        { key: "date", header: "Date", width: 14, note: "Format: YYYY-MM-DD. Leave blank to default to today." },
        { key: "title", header: "Title", width: 30 },
        { key: "accountClass", header: "Account Class", width: 16 },
        { key: "description", header: "Description", width: 30 },
        {
          key: "validations",
          header: "Validations",
          width: 30,
          note: `Semicolon-separated. Valid values: ${COAImportService.VALIDATION_OPTIONS.join("; ")}`,
        },
        { key: "groups", header: "Group Codes", width: 20, note: "Semicolon-separated group codes (see Group Codes setup)." },
        { key: "owningBranch", header: "Owning Branch", width: 16, note: "Optional. Blank or SHARED = shared account (every branch). Or a Branch Code from the 'Branches' sheet for a branch-only account." },
    ];
    // No example on the import sheet (the only sheet the importer reads) - it
    // is on the separate "Example" sheet (templateExamples.js).
    const buffer = await buildMultiSheetXlsxTemplate({ sheets: [{
      type: "import",
      name: "Chart of Accounts",
      columns,
      dropdowns: {
        accountClass: COAImportService.CLASS_OPTIONS,
      },
    }, {
      type: "reference",
      name: "Branches",
      columns: [
        { key: "code", header: "Branch Code", width: 18 },
        { key: "name", header: "Branch Name", width: 30 },
        { key: "company", header: "Company", width: 30 },
      ],
      rows: [{ code: ImportBranchResolver.SHARED_KEYWORD, name: "Shared by every branch (default)", company: "" }, ...branches],
    }, {
      type: "reference",
      name: "Example",
      columns,
      rows: [TemplateExamples.COA_EXAMPLE],
    }, {
      type: "instructions",
      name: "Instructions",
      title: "Chart of Accounts Import Template",
      meta: [`Generated ${new Date().toISOString().slice(0, 10)}. The Branches sheet lists the active branches you may assign at that time.`],
      sections: [
        { heading: "How the import works", body: [
          "Only the first sheet ('Chart of Accounts') is read. Code and Title are required; Account Class must be ASSET, LIABILITY, EQUITY, INCOME or EXPENSE.",
          "The first sheet starts empty - enter your accounts from row 2. The 'Example' sheet shows a filled-in row for reference and is never imported.",
          "If a file from an older template still contains its example row (1010 Cash on Hand, Petty cash fund), that row is skipped with a reason, not imported.",
          "Existing accounts are never overwritten; a code that already exists is skipped with the reason.",
          "The same code may be used by branch-only accounts of different branches (same Account Class); a shared code cannot be reused by a branch and vice versa.",
          "You see a preview first; nothing is saved until you confirm. Rows are listed by Account Code on the Chart of Accounts screen, not in file order.",
        ] },
        { heading: "Owning Branch", body: OWNING_BRANCH_INSTRUCTIONS("account") },
      ],
    }] });

    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.setHeader("Content-Disposition", 'attachment; filename="Chart_of_Accounts_Template.xlsx"');
    res.send(Buffer.from(buffer));
  } catch (err) {
    console.error("COA TEMPLATE ERROR:", err);
    res.status(500).json({ message: "Failed to generate template" });
  }
});

// Read-only preview: parses + validates the uploaded file (same
// COAImportService.parseAndValidateRows() the real import route uses) but
// never calls insertCOARows - zero database writes happen here. The
// frontend shows this result, and only on explicit user confirmation does
// it resubmit the SAME file to POST /api/coa/import below. Re-parsing on
// confirm (rather than trusting a client-echoed "ready" row list) means
// the import is always re-validated against the database's actual current
// state at write time, not a possibly-stale preview from moments earlier.
app.post(
  "/api/coa/import/preview",
  authenticateToken,
  authorizePermission("FILESETUP.COA", "CREATE"),
  handleUpload(coaImportUpload.single("file")),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ message: "No file uploaded" });
      }

      const { headers, ready, skipped, warnings, missingRequiredColumns, hasOwnerColumn } =
        await COAImportService.parseAndValidateRows(req.file.buffer, req.file.originalname, { user: req.user });

      if (headers.length === 0) {
        return res.status(400).json({ message: "The file appears to be empty" });
      }

      if (missingRequiredColumns) {
        return res.status(400).json({
          message: "Could not find required Code and Title columns in the file",
          headers,
        });
      }

      res.json({
        success: true,
        totalRows: ready.length + skipped.length,
        readyCount: ready.length,
        skipped,
        warnings,
        // Owning Branch column present: show where every ready row will go.
        ...(hasOwnerColumn
          ? {
              ownership: ImportBranchResolver.ownershipSummary(ready),
              ready: ready.map((r) => ({ row: r.rowNum, code: r.code, title: r.title, accountClass: r.accountClass, owningBranch: r.owningBranchLabel })),
            }
          : {}),
      });
    } catch (err) {
      console.error("COA IMPORT PREVIEW ERROR:", err);
      res.status(500).json({ message: "Failed to read the file. Please check its format and try again." });
    }
  }
);

app.post(
  "/api/coa/import",
  authenticateToken,
  authorizePermission("FILESETUP.COA", "CREATE"),
  handleUpload(coaImportUpload.single("file")),
  async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ message: "No file uploaded" });
      }

      const { headers, ready, skipped, warnings, missingRequiredColumns } =
        await COAImportService.parseAndValidateRows(req.file.buffer, req.file.originalname, { user: req.user });

      if (headers.length === 0) {
        return res.status(400).json({ message: "The file appears to be empty" });
      }

      if (missingRequiredColumns) {
        return res.status(400).json({
          message: "Could not find required Code and Title columns in the file",
          headers,
        });
      }

      let imported;
      try {
        imported = await COAImportService.insertCOARows(ready, syncBankCodeForAccount);
      } catch (insertErr) {
        // insertCOARows rolls back its own single batch transaction before
        // this throw - zero rows from THIS request were committed. Detailed
        // error stays server-side; the user gets an accurate, actionable
        // summary instead of a raw DB/library message.
        console.error("COA IMPORT - BATCH INSERT FAILED, ROLLED BACK:", insertErr);
        // A code rule hit inside the transaction (another user created a
        // conflicting code after validation) is a 409, not a server fault.
        const conflict = insertErr && (insertErr.statusCode === 409 || insertErr.code === "ER_DUP_ENTRY");
        return res.status(conflict && insertErr.statusCode === 409 ? 409 : 500).json({
          success: false,
          message: "Import failed and was rolled back. No accounts were imported from this file. Please try again.",
          skipped,
          warnings,
        });
      }

      res.json({ success: true, imported, skipped, warnings });
    } catch (err) {
      console.error("COA IMPORT ERROR:", err);
      res.status(500).json({ message: "Failed to import chart of accounts. Please check the file and try again." });
    }
  }
);

// ===================== INVOICE API =====================

app.get("/api/invoices", authenticateToken, authorizePermission("TRANSACTIONS.INVOICE", "VIEW"), async (req, res) => {
  try {
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);
    const [rows] = await pool.execute(`
      SELECT invoice_headers.branch_id AS branchId,         invoice_headers.id AS id,
        voucher_no AS voucherNo,
        customer_id AS customerId,
        customer_name AS customerName,
        DATE_FORMAT(transaction_date, '%Y-%m-%d') AS transactionDate,
        DATE_FORMAT(due_date, '%Y-%m-%d') AS dueDate,
        reference_no AS referenceNo,
        description,
        remarks,
        total_debit AS totalDebit,
        total_credit AS totalCredit,
        paid_amount AS paidAmount,
        balance_amount AS balanceAmount,
        payment_status AS paymentStatus,
        status,
        invoice_type AS invoiceType,
        recurrence_frequency AS recurrenceFrequency,
        invoice_headers.currency_id AS currencyId,
        cur.currency_code AS currencyCode,
        cur.currency_symbol AS currencySymbol,
        snap.foreign_total AS foreignTotal,
        invoice_headers.created_at AS createdAt,
        invoice_headers.updated_at AS updatedAt
      FROM invoice_headers
      LEFT JOIN currencies cur ON cur.id = invoice_headers.currency_id
      LEFT JOIN transaction_currency_snapshots snap ON snap.transaction_type = 'INV' AND snap.transaction_id = invoice_headers.id
      WHERE invoice_headers.company_id = ? AND ${await TxBranch.visibleSql(req.user, companyId, "invoice_headers")}
      ORDER BY invoice_headers.id DESC
    `, [companyId]);

    res.json(rows);
  } catch (err) {
    console.error("GET INVOICE ERROR:", err);
    res.status(err.statusCode || 500).json({ message: err.statusCode ? err.message : "Failed to load invoice records" });
  }
});

// P0 TC1-062: outstanding = authoritative AR / AP control amount (net of the
// document's own withholding line) - paid, never the header side total.
const ControlAmountService = require("./services/controlAmountService");
const TransactionPartyService = require("./services/transactionPartyService");
const INV_ORIGINAL_SQL = ControlAmountService.baseOriginalExpr("INV", "invoice_headers", "ca");
const INV_FOREIGN_ORIGINAL_SQL = ControlAmountService.foreignOriginalExpr("INV", "ca", "snap");
const APV_ORIGINAL_SQL = ControlAmountService.baseOriginalExpr("APV", "apv_headers", "ca");
const APV_FOREIGN_ORIGINAL_SQL = ControlAmountService.foreignOriginalExpr("APV", "ca", "snap");

app.get("/api/invoices/unpaid", authenticateToken, authorizePermission("TRANSACTIONS.INVOICE", "VIEW"), async (req, res) => {
  try {
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);
    // Multi-Branch Phase C-2B: the transaction's branch (the amount-field
    // modal) - validated server-side; another branch / company is refused.
    const lookupBranchId = await BranchResolution.resolveBranch(req.user, companyId, req.query.branchId, { required: false });
    const lookupBranchSql = (alias) => (lookupBranchId ? `AND ${alias}.branch_id = ${Number(lookupBranchId)}` : "");
    const { customerId, customerName } = req.query;

    const params = [companyId];
    let customerFilterInv = "";
    let customerFilterBb = "";

    if (customerId) {
      customerFilterInv = " AND customer_id = ? ";
      customerFilterBb = " AND l.party_id = ? ";
      params.push(customerId);
    } else if (customerName) {
      customerFilterInv = " AND TRIM(LOWER(customer_name)) = TRIM(LOWER(?)) ";
      customerFilterBb = " AND TRIM(LOWER(l.party_name)) = TRIM(LOWER(?)) ";
      params.push(customerName);
    }
    params.push(companyId);
    if (customerId) params.push(customerId);
    else if (customerName) params.push(customerName);

    const [rows] = await pool.execute(
      `
      SELECT
        invoice_headers.id AS id,
        DATE_FORMAT(invoice_headers.transaction_date, '%Y-%m-%d') AS transactionDate,
        'INV' AS sourceType,
        voucher_no AS voucherNo,
        customer_id AS customerId,
        customer_name AS customerName,
        ${INV_ORIGINAL_SQL} AS totalAmount,
        COALESCE(paid_amount, 0) AS paidAmount,
        GREATEST(${INV_ORIGINAL_SQL} - COALESCE(paid_amount, 0), 0) AS balanceAmount,
        invoice_headers.currency_id AS currencyId,
        cur.currency_code AS currencyCode,
        cur.currency_symbol AS currencySymbol,
        snap.exchange_rate AS sourceExchangeRate,
        ${INV_FOREIGN_ORIGINAL_SQL} AS foreignOriginalAmount,
        invoice_headers.foreign_paid_amount AS foreignPaidAmount,
        invoice_headers.foreign_balance_amount AS foreignBalanceAmount
      FROM invoice_headers
      LEFT JOIN currencies cur ON cur.id = invoice_headers.currency_id
      LEFT JOIN transaction_currency_snapshots snap ON snap.transaction_type = 'INV' AND snap.transaction_id = invoice_headers.id
      LEFT JOIN ${ControlAmountService.aggregateSql("INV")} ca ON ca.doc_id = invoice_headers.id
      WHERE invoice_headers.company_id = ? AND ${await TxBranch.visibleSql(req.user, companyId, "invoice_headers")}
        AND ${postedOnlySql("invoice_headers")} -- Phase C-1: Draft / Void / Cancelled are not payable
        AND ${INV_ORIGINAL_SQL} - COALESCE(paid_amount, 0) > 0.005
        AND COALESCE(payment_status, 'Unpaid') != 'Paid'
        ${customerFilterInv}
        ${lookupBranchSql("invoice_headers")}

      UNION ALL

      SELECT
        l.id,
        DATE_FORMAT(h.balance_date, '%Y-%m-%d') AS transactionDate,
        'AR_BEGINNING' AS sourceType,
        l.reference_no AS voucherNo,
        l.party_id AS customerId,
        l.party_name AS customerName,
        l.debit AS totalAmount,
        COALESCE(l.paid_amount, 0) AS paidAmount,
        COALESCE(l.balance_amount, l.debit, 0) AS balanceAmount,
        l.currency_id AS currencyId,
        bbcur.currency_code AS currencyCode,
        bbcur.currency_symbol AS currencySymbol,
        bbsnap.exchange_rate AS sourceExchangeRate,
        l.foreign_original_amount AS foreignOriginalAmount,
        l.foreign_paid_amount AS foreignPaidAmount,
        l.foreign_balance_amount AS foreignBalanceAmount
      FROM arap_beginning_balance_lines l
      JOIN arap_beginning_balance_headers h ON h.id = l.header_id
      LEFT JOIN currencies bbcur ON bbcur.id = l.currency_id
      LEFT JOIN transaction_currency_snapshots bbsnap ON bbsnap.transaction_type = 'AR_BEGINNING' AND bbsnap.transaction_id = l.id
      WHERE h.balance_type = 'AR'
        AND h.company_id = ? AND ${await TxBranch.visibleSql(req.user, companyId, "h")}
        AND ${postedOnlySql("h")} -- Phase C-1: only Posted AR beginning balances are payable
        AND COALESCE(l.balance_amount, l.debit, 0) > 0
        AND COALESCE(l.status, 'Unpaid') != 'Paid'
        ${customerFilterBb}
        ${lookupBranchSql("h")}

      ORDER BY voucherNo DESC
      `,
      params
    );

    res.json(rows);
  } catch (err) {
    // A refused company / branch keeps its own status (Phase C-2B: the branch filter).
    if (err.statusCode && err.statusCode < 500) return res.status(err.statusCode).json({ message: err.message, ...(err.code ? { code: err.code } : {}) });
    console.error("GET UNPAID INVOICE/AR BEGINNING ERROR:", err);
    res.status(500).json({ message: "Failed to load outstanding receivables" });
  }
});

app.get("/api/invoices/:id", authenticateToken, authorizePermission("TRANSACTIONS.INVOICE", "VIEW"), async (req, res) => {
  try {
    const { id } = req.params;
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const [headers] = await pool.execute(
      `SELECT invoice_headers.branch_id AS branchId,         id,
        voucher_no AS voucherNo,
        customer_id AS customerId,
        customer_name AS customerName,
        DATE_FORMAT(transaction_date, '%Y-%m-%d') AS transactionDate,
        DATE_FORMAT(due_date, '%Y-%m-%d') AS dueDate,
        terms,
        reference_no AS referenceNo,
        description,
        remarks,
        total_debit AS totalDebit,
        total_credit AS totalCredit,
        paid_amount AS paidAmount,
        balance_amount AS balanceAmount,
        payment_status AS paymentStatus,
        status,
        invoice_type AS invoiceType,
        recurrence_frequency AS recurrenceFrequency,
        atc_code AS atcCode,
        tax_type AS taxType,
        tax_rate AS taxRate,
        tax_withheld_amount AS taxWithheldAmount,
        taxable_base AS taxableBase,
        currency_id AS currencyId,
        created_at AS createdAt,
        updated_at AS updatedAt
      FROM invoice_headers
      WHERE id = ? AND company_id = ?`,
      [id, companyId]
    );

    if (headers.length === 0) {
      return res.status(404).json({ message: "Invoice not found" });
    }

    const [lines] = await pool.execute(
      `SELECT
        id,
        invoice_id AS invoiceId,
        account_id AS accountId,
        account_code AS accountCode,
        account_title AS accountTitle,
        particulars,
        debit,
        credit,
        gen_ref AS genRef,
        gen_name AS genName,
        foreign_debit AS foreignDebit,
        foreign_credit AS foreignCredit
      FROM invoice_lines
      WHERE invoice_id = ?
      ORDER BY id ASC`,
      [id]
    );

    const [applications] = await pool.execute(
      `SELECT
        id,
        source_type AS sourceType,
        source_id AS sourceId,
        applied_type AS appliedType,
        applied_id AS appliedId,
        amount,
        DATE_FORMAT(application_date, '%Y-%m-%d') AS applicationDate,
        created_at AS createdAt
      FROM transaction_applications
      WHERE source_type = 'INV'
        AND source_id = ?
      ORDER BY id DESC`,
      [id]
    );

    const currencySnapshot = await TransactionCurrencyService.getSnapshot("INV", id);
    const taxEntries = await TaxEntryService.loadTaxEntries("INV", id);

    res.json({
      ...headers[0],
      lines,
      applications,
      currency: currencySnapshot,
      taxEntries,
    });
  } catch (err) {
    console.error("GET INVOICE DETAILS ERROR:", err);
    res.status(err.statusCode || 500).json({ message: err.statusCode ? err.message : "Failed to load invoice details" });
  }
});

app.post("/api/invoices", authenticateToken, authorizePermission("TRANSACTIONS.INVOICE", "CREATE"), async (req, res) => {
  const conn = await pool.getConnection();

  try {
    const {
      voucherNo,
      customerId,
      customerName,
      transactionDate,
      dueDate,
      terms,
      referenceNo,
      description,
      remarks,
      totalDebit,
      totalCredit,
      status,
      invoiceType,
      recurrenceFrequency,
      lines,
      atcCode,
      taxWithheldAmount,
      currency,
    } = req.body;

    await conn.beginTransaction();

    const total = Number(totalDebit || 0); // gross in the TRANSACTION currency
    const finalStatus = status || "DRAFT";
    PostingControl.assertDraftOnCreate("INV", finalStatus);

    // EWT stays completely unchanged - still operates on the raw
    // transaction-currency lines/gross, exactly as the EWT phase built it.
    const ewt = await resolveTaxWithholding(conn, {
      moduleLabel: "Invoice",
      atcCode,
      lines,
      totalCredit: total,
      clientTaxWithheldAmount: taxWithheldAmount,
      vatKeyword: "output vat",
    });

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, currency?.companyId);
    await assertVoucherNoUnique(conn, { module: "INV", companyId, voucherNo });
    await AccountingPeriodService.assertPeriodOpen({
      companyId, transactionDate, operation: "CREATE", user: req.user,
    }, conn);
    assertRequiredTransactionLines(lines);
    const currencyResult = await TransactionCurrencyService.resolveTransactionCurrency({
      user: req.user, companyId, transactionType: "INV", transactionId: null, currencyPayload: currency,
      lines, grossAmount: total, vatKeyword: "output vat", taxWithheldAmount: ewt.taxWithheldAmount,
      isPosting: String(finalStatus).toUpperCase() === "POSTED",
    });

    // Phase 7C.1: reconciles the submitted EWT journal line (if any)
    // against the authoritative `ewt` result computed above - a brand-new
    // transaction has no existing atc_code, so any non-null atcCode here
    // is by definition a new EWT application and requires a matching
    // line. Throws before any row is written; caught by this route's own
    // catch block below (rollback + statusCode/code-aware response).
    const reconciledEwt = TaxEntryService.reconcileEwtTaxEntry({
      ewt, lines: currencyResult.lines, existingAtcCode: null, expectedSide: "debit", moduleLabel: "Invoice",
    });

    // P1: the INV party must be a CUSTOMER of this company (server-enforced, Drafts included).
    await TransactionPartyService.resolveTransactionParty(conn, { module: "INV", companyId, partyId: customerId });
    const txBranchId = await TxBranch.prepareCreate(conn, req.user, { companyId, body: req.body, partyIds: [customerId] }); // Phase C-1
    const [result] = await conn.execute(
      `INSERT INTO invoice_headers (
        company_id,
        voucher_no,
        customer_id,
        customer_name,
        transaction_date,
        due_date,
        terms,
        reference_no,
        description,
        remarks,
        total_debit,
        total_credit,
        paid_amount,
        balance_amount,
        payment_status,
        status,
        invoice_type,
        recurrence_frequency,
        atc_code,
        tax_type,
        tax_rate,
        tax_withheld_amount,
        taxable_base,
        currency_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        companyId,
        normalizeVoucherNo(voucherNo),
        customerId || null,
        customerName || "",
        transactionDate || null,
        dueDate || transactionDate || null,
        terms || null,
        referenceNo || "",
        description || "",
        remarks || "",
        currencyResult.baseTotalDebit,
        currencyResult.baseTotalCredit,
        0,
        currencyResult.baseTotalDebit,
        "Unpaid",
        finalStatus,
        invoiceType === "Recurring" ? "Recurring" : "Standard",
        invoiceType === "Recurring" ? recurrenceFrequency || "Monthly" : null,
        ewt.atcCode,
        ewt.taxType,
        ewt.taxRate,
        // Stored EWT figures are BASE-currency (BIR remittance/Form 2307
        // reports assume PHP) - the snapshot table below separately keeps
        // the transaction-currency (foreign) EWT for display/audit.
        ewt.atcCode ? currencyResult.baseTotals.baseEwt : null,
        ewt.atcCode ? currencyResult.baseTotals.baseSubtotal : null,
        currencyResult.currencyId,
      ]
    );

    const invoiceId = result.insertId;
    await TxBranch.assign(conn, "invoice_headers", invoiceId, txBranchId);

    // Phase 7C: each client line may carry an optional `taxEntry` object
    // (from the Input/Output VAT or EWT popup) - it survives
    // resolveTransactionCurrency() untouched (computeBaseLines() spreads
    // `...line` first) since that function has no reason to know about it.
    // A VAT-type entry's amount is independently re-validated against the
    // ONE centralized helper before it's allowed onto this line - see
    // taxEntryService.js's own comment on why a mismatch is rejected
    // rather than silently corrected, unlike EWT's header-only precedent.
    const taxEntriesToSave = [];

    for (const line of currencyResult.lines) {
      if (line.taxEntry && (line.taxEntry.entryType === "INPUT_VAT" || line.taxEntry.entryType === "OUTPUT_VAT")) {
        TaxEntryService.validateVatTaxEntry(line.taxEntry, line.foreignDebit || line.foreignCredit);
      }

      const [lineResult] = await conn.execute(
        `INSERT INTO invoice_lines (
          invoice_id,
          account_id,
          account_code,
          account_title,
          particulars,
          debit,
          credit,
          gen_ref,
          gen_name,
          foreign_debit,
          foreign_credit
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          invoiceId,
          line.accountId || null,
          line.accountCode || "",
          line.accountTitle || "",
          line.particulars || "",
          line.baseDebit,
          line.baseCredit,
          line.genRef || "",
          line.genName || "",
          line.foreignDebit,
          line.foreignCredit,
        ]
      );

      if (reconciledEwt && line === reconciledEwt.lineRef) {
        // Phase 7C.1: the EWT line's saved metadata comes from the
        // RECONCILED (backend-authoritative) entry, never the client's raw
        // taxEntry - see reconcileEwtTaxEntry()'s own comment for why this
        // is what guarantees header/structured-entry/journal-line
        // agreement by construction.
        taxEntriesToSave.push({
          ...reconciledEwt.entry,
          lineId: lineResult.insertId,
          accountId: line.accountId || null,
        });
      } else if (line.taxEntry) {
        // Phase 7C bug fix (caught via Playwright, see the completion
        // report's "bugs discovered/fixed" item): a RELOADED taxEntry
        // already carries its OWN lineId/accountId fields (from
        // loadTaxEntries()'s own SELECT aliases) - spreading it AFTER
        // these two let that stale, previous-save lineId silently
        // clobber the line that was just actually inserted THIS save.
        // The structural fields (lineId/accountId) must always win over
        // whatever the client echoed back; only the content fields
        // (party/amounts/etc.) come from the client's taxEntry.
        taxEntriesToSave.push({
          ...line.taxEntry,
          lineId: lineResult.insertId,
          accountId: line.accountId || null,
        });
      }
    }

    await TaxEntryService.saveTaxEntries(conn, {
      companyId, transactionType: "INV", transactionId: invoiceId,
      entries: taxEntriesToSave, userId: req.user.id,
    });

    await TransactionCurrencyService.saveSnapshot(conn, {
      companyId, transactionType: "INV", transactionId: invoiceId,
      currencyId: currencyResult.currencyId, currencyCode: currencyResult.currencyCode,
      baseCurrencyId: currencyResult.baseCurrencyId, baseCurrencyCode: currencyResult.baseCurrencyCode,
      rateInfo: currencyResult.rateInfo, foreignTotals: currencyResult.foreignTotals, baseTotals: currencyResult.baseTotals,
      userId: req.user.id, lockNow: String(finalStatus).toUpperCase() === "POSTED",
    });

    // P0 TC1-062 mirror: seed paid/balance/payment_status from the
    // authoritative AR control amount (net of customer withholding), the
    // same way PUT /api/invoices already recomputes it after an edit.
    await updateInvoicePaymentStatus(conn, invoiceId);

    // Mints this invoice's verification token + HMAC signature exactly
    // once, inside this same transaction - see invoiceVerificationService's
    // own header for why it is never regenerated afterward (reprints, PDF
    // exports, and emails all reuse it).
    await InvoiceVerificationService.issueVerification(conn, {
      invoiceId,
      voucherNo: normalizeVoucherNo(voucherNo),
      transactionDate: transactionDate || null,
      customerId: customerId || null,
      customerName: customerName || "",
      totalDebit: currencyResult.baseTotalDebit,
      totalCredit: currencyResult.baseTotalCredit,
      currencyId: currencyResult.currencyId,
      companyId,
    });

    await logAudit(conn, {
      module: "INV",
      entityType: "INV",
      entityId: invoiceId,
      companyId,
      action: "CREATE",
      description: `Invoice ${voucherNo} created (${finalStatus})`,
      afterData: {
        voucherNo, customerName, transactionDate, status: finalStatus,
        totalDebit: currencyResult.baseTotalDebit, totalCredit: currencyResult.baseTotalCredit,
        currencyCode: currencyResult.currencyCode,
      },
      user: req.user,
    });

    await PostingControl.recordCreated(conn, "INV", invoiceId, req.user);
    await conn.commit();

    res.json({
      success: true,
      message: "Invoice saved successfully",
      id: invoiceId,
    });
  } catch (err) {
    await conn.rollback();
    console.error("CREATE INVOICE ERROR:", err);

    if (handleVoucherDupError(err, res)) return;

    res.status(err.statusCode || 500).json({ message: err.message || "Failed to save invoice", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  } finally {
    conn.release();
  }
});

app.put("/api/invoices/:id", authenticateToken, authorizePermission("TRANSACTIONS.INVOICE", "EDIT"), async (req, res) => {
  const conn = await pool.getConnection();

  try {
    const { id } = req.params;

    const {
      voucherNo,
      customerId,
      customerName,
      transactionDate,
      dueDate,
      terms,
      referenceNo,
      description,
      remarks,
      totalDebit,
      totalCredit,
      status,
      invoiceType,
      recurrenceFrequency,
      lines,
      atcCode,
      taxWithheldAmount,
      currency,
    } = req.body;

    await conn.beginTransaction();

    const finalStatus = status || "DRAFT";
    const foreignGross = Number(totalDebit || 0);

    const ewt = await resolveTaxWithholding(conn, {
      moduleLabel: "Invoice",
      atcCode,
      lines,
      totalCredit: foreignGross,
      clientTaxWithheldAmount: taxWithheldAmount,
      vatKeyword: "output vat",
    });

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, currency?.companyId);
    await assertVoucherNoUnique(conn, { module: "INV", companyId, voucherNo, excludeId: id });
    // atc_code is fetched alongside the existing ownership/status columns
    // (Phase 7C.1's existingAtcCode - see reconcileEwtTaxEntry's own
    // comment for why comparing against this exact stored value is what
    // exempts an untouched legacy re-save from the new line requirement).
    const [ownerRows] = await conn.execute("SELECT company_id, transaction_date, status, atc_code, voucher_no, customer_name, total_debit, total_credit, verification_token FROM invoice_headers WHERE id = ?", [id]);
    if (!ownerRows.length || ownerRows[0].company_id !== companyId) {
      await conn.rollback();
      return res.status(404).json({ message: "Invoice not found" });
    }
    // Phase 7A.1: Posted accounting history is immutable - this is an
    // accounting-integrity rule, not an RBAC check, so it applies
    // regardless of role (including SUPER_ADMIN) and cannot be bypassed by
    // the client re-submitting status:"Draft" in the payload, since the
    // decision is based on the STORED status, never the incoming one.
    if (String(ownerRows[0].status).toUpperCase() === "POSTED") {
      await conn.rollback();
      return res.status(409).json({ message: "Posted transactions cannot be edited.", code: "TRANSACTION_ALREADY_POSTED" });
    }
    // Both the period being edited out of and the period being moved into
    // must be open (Checkpoint 5 section 13 - date movement is validated
    // at both ends, not just the destination).
    const existingDateISO = AccountingPeriodService.toDateOnly(ownerRows[0].transaction_date);
    await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate: existingDateISO, operation: "EDIT", user: req.user }, conn);
    if (transactionDate && transactionDate !== existingDateISO) {
      await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate, operation: "EDIT", user: req.user }, conn);
    }
    assertRequiredTransactionLines(lines);
    const currencyResult = await TransactionCurrencyService.resolveTransactionCurrency({
      user: req.user, companyId, transactionType: "INV", transactionId: Number(id), currencyPayload: currency,
      lines, grossAmount: foreignGross, vatKeyword: "output vat", taxWithheldAmount: ewt.taxWithheldAmount,
      isPosting: String(finalStatus).toUpperCase() === "POSTED",
    });

    // Phase 7C.1: see the identical comment in POST /api/invoices above.
    const reconciledEwt = TaxEntryService.reconcileEwtTaxEntry({
      ewt, lines: currencyResult.lines, existingAtcCode: ownerRows[0].atc_code, expectedSide: "debit", moduleLabel: "Invoice",
    });

    // P1: the INV party must be a CUSTOMER of this company (server-enforced, Drafts included).
    await TransactionPartyService.resolveTransactionParty(conn, { module: "INV", companyId, partyId: customerId, existing: { table: "invoice_headers", column: "customer_id", id } });
    await TxBranch.enforceUpdate(conn, req.user, { table: "invoice_headers", id, companyId, body: req.body, partyIds: [customerId], status: req.body?.status }); // Phase C-1
    const postingGate = await PostingControl.beginEdit(conn, { module: "INV", id: req.params.id, user: req.user, finalStatus });
    await conn.execute(
      `UPDATE invoice_headers SET
        voucher_no = ?,
        customer_id = ?,
        customer_name = ?,
        transaction_date = ?,
        due_date = ?,
        terms = ?,
        reference_no = ?,
        description = ?,
        remarks = ?,
        total_debit = ?,
        total_credit = ?,
        status = ?,
        invoice_type = ?,
        recurrence_frequency = ?,
        atc_code = ?,
        tax_type = ?,
        tax_rate = ?,
        tax_withheld_amount = ?,
        taxable_base = ?,
        currency_id = ?
      WHERE id = ? AND company_id = ?`,
      [
        normalizeVoucherNo(voucherNo),
        customerId || null,
        customerName || "",
        transactionDate || null,
        dueDate || transactionDate || null,
        terms || null,
        referenceNo || "",
        description || "",
        remarks || "",
        currencyResult.baseTotalDebit,
        currencyResult.baseTotalCredit,
        finalStatus,
        invoiceType === "Recurring" ? "Recurring" : "Standard",
        invoiceType === "Recurring" ? recurrenceFrequency || "Monthly" : null,
        ewt.atcCode,
        ewt.taxType,
        ewt.taxRate,
        ewt.atcCode ? currencyResult.baseTotals.baseEwt : null,
        ewt.atcCode ? currencyResult.baseTotals.baseSubtotal : null,
        currencyResult.currencyId,
        id,
        companyId,
      ]
    );

    await conn.execute("DELETE FROM invoice_lines WHERE invoice_id = ?", [id]);

    // Phase 7C: see the identical comment in POST /api/invoices above.
    const taxEntriesToSave = [];

    for (const line of currencyResult.lines) {
      if (line.taxEntry && (line.taxEntry.entryType === "INPUT_VAT" || line.taxEntry.entryType === "OUTPUT_VAT")) {
        TaxEntryService.validateVatTaxEntry(line.taxEntry, line.foreignDebit || line.foreignCredit);
      }

      const [lineResult] = await conn.execute(
        `INSERT INTO invoice_lines (
          invoice_id,
          account_id,
          account_code,
          account_title,
          particulars,
          debit,
          credit,
          gen_ref,
          gen_name,
          foreign_debit,
          foreign_credit
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          line.accountId || null,
          line.accountCode || "",
          line.accountTitle || "",
          line.particulars || "",
          line.baseDebit,
          line.baseCredit,
          line.genRef || "",
          line.genName || "",
          line.foreignDebit,
          line.foreignCredit,
        ]
      );

      if (reconciledEwt && line === reconciledEwt.lineRef) {
        // Phase 7C.1: the EWT line's saved metadata comes from the
        // RECONCILED (backend-authoritative) entry, never the client's raw
        // taxEntry - see reconcileEwtTaxEntry()'s own comment for why this
        // is what guarantees header/structured-entry/journal-line
        // agreement by construction.
        taxEntriesToSave.push({
          ...reconciledEwt.entry,
          lineId: lineResult.insertId,
          accountId: line.accountId || null,
        });
      } else if (line.taxEntry) {
        // Phase 7C bug fix (caught via Playwright, see the completion
        // report's "bugs discovered/fixed" item): a RELOADED taxEntry
        // already carries its OWN lineId/accountId fields (from
        // loadTaxEntries()'s own SELECT aliases) - spreading it AFTER
        // these two let that stale, previous-save lineId silently
        // clobber the line that was just actually inserted THIS save.
        // The structural fields (lineId/accountId) must always win over
        // whatever the client echoed back; only the content fields
        // (party/amounts/etc.) come from the client's taxEntry.
        taxEntriesToSave.push({
          ...line.taxEntry,
          lineId: lineResult.insertId,
          accountId: line.accountId || null,
        });
      }
    }

    await TaxEntryService.saveTaxEntries(conn, {
      companyId, transactionType: "INV", transactionId: Number(id),
      entries: taxEntriesToSave, userId: req.user.id,
    });

    await TransactionCurrencyService.saveSnapshot(conn, {
      companyId, transactionType: "INV", transactionId: Number(id),
      currencyId: currencyResult.currencyId, currencyCode: currencyResult.currencyCode,
      baseCurrencyId: currencyResult.baseCurrencyId, baseCurrencyCode: currencyResult.baseCurrencyCode,
      rateInfo: currencyResult.rateInfo, foreignTotals: currencyResult.foreignTotals, baseTotals: currencyResult.baseTotals,
      userId: req.user.id, lockNow: String(finalStatus).toUpperCase() === "POSTED",
    });

    await updateInvoicePaymentStatus(conn, id);

    // Reached only while the invoice is still not POSTED (see the
    // TRANSACTION_ALREADY_POSTED guard above) - a legitimate pre-issuance
    // revision, so the signature is refreshed over the edited data while
    // reusing the SAME token. See invoiceVerificationService.reSignVerification's
    // own comment for why this can never mask a genuine post-issuance
    // alteration.
    await InvoiceVerificationService.reSignVerification(conn, {
      invoiceId: Number(id),
      verificationToken: ownerRows[0].verification_token,
      voucherNo: normalizeVoucherNo(voucherNo),
      transactionDate: transactionDate || null,
      customerId: customerId || null,
      customerName: customerName || "",
      totalDebit: currencyResult.baseTotalDebit,
      totalCredit: currencyResult.baseTotalCredit,
      currencyId: currencyResult.currencyId,
      companyId,
    });

    await logAudit(conn, {
      module: "INV",
      entityType: "INV",
      entityId: Number(id),
      companyId,
      // Phase 4C: the request that moves the Draft to Posted is recorded as
      // POST (one event - this one); every other save stays EDIT. Decided by
      // the posting gate under the row lock; if the post is then refused
      // (postingGate.finish) this row rolls back with the transaction.
      action: postingGate.isPosting ? "POST" : "EDIT",
      description: `Invoice ${normalizeVoucherNo(voucherNo)} ${postingGate.isPosting ? "posted" : "edited"}`,
      beforeData: {
        voucherNo: ownerRows[0].voucher_no,
        customerName: ownerRows[0].customer_name,
        transactionDate: existingDateISO,
        status: ownerRows[0].status,
        totalDebit: ownerRows[0].total_debit,
        totalCredit: ownerRows[0].total_credit,
      },
      afterData: {
        voucherNo: normalizeVoucherNo(voucherNo),
        customerName,
        transactionDate: transactionDate || existingDateISO,
        status: finalStatus,
        totalDebit: currencyResult.baseTotalDebit,
        totalCredit: currencyResult.baseTotalCredit,
        currencyCode: currencyResult.currencyCode,
      },
      user: req.user,
    });

    await postingGate.finish(conn);
    await conn.commit();

    res.json({
      success: true,
      message: "Invoice updated successfully",
    });
  } catch (err) {
    await conn.rollback();
    console.error("UPDATE INVOICE ERROR:", err);

    if (handleVoucherDupError(err, res)) return;

    res.status(err.statusCode || 500).json({ message: err.message || "Failed to update invoice", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  } finally {
    conn.release();
  }
});

app.delete("/api/invoices/:id", authenticateToken, authorizePermission("TRANSACTIONS.INVOICE", "DELETE"), async (req, res) => {
  const conn = await pool.getConnection();

  try {
    const { id } = req.params;
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId || req.body?.companyId);

    await conn.beginTransaction();

    // FOR UPDATE: locks this invoice's own row for the life of the
    // transaction, so a concurrent applyInvoicePayment() call (which takes
    // the SAME FOR UPDATE lock on this row before inserting its
    // transaction_applications row) is forced to serialize against this
    // delete rather than racing past the active-application guard below.
    // Whichever side acquires the lock first is the one whose view of
    // "does an application exist" is authoritative for the other.
    const [ownerRows] = await conn.execute("SELECT company_id, transaction_date, status, voucher_no, customer_name FROM invoice_headers WHERE id = ? FOR UPDATE", [id]);
    if (!ownerRows.length || ownerRows[0].company_id !== companyId) {
      await conn.rollback();
      return res.status(404).json({ message: "Invoice not found" });
    }
    // Phase 7A.1: Posted transactions cannot be deleted - an accounting-
    // integrity rule, applies regardless of role.
    if (String(ownerRows[0].status).toUpperCase() === "POSTED") {
      await conn.rollback();
      return res.status(409).json({ message: "Posted transactions cannot be deleted.", code: "TRANSACTION_ALREADY_POSTED" });
    }
    const delDateISO = AccountingPeriodService.toDateOnly(ownerRows[0].transaction_date);
    await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate: delDateISO, operation: "DELETE", user: req.user }, conn);

    // Payment-application integrity guard: a transaction_applications row
    // is "active" simply by existing (this codebase has no status column
    // or soft-delete concept for applications - see applyInvoicePayment/
    // updateInvoicePaymentStatus, which both treat row existence as the
    // sole signal). Deleting an invoice that still has one would silently
    // destroy an OR's documented settlement history with no audit trail of
    // the loss. Reject rather than delete the application rows.
    const [[activeApp]] = await conn.execute(
      "SELECT COUNT(*) AS n FROM transaction_applications WHERE source_type = 'INV' AND source_id = ?",
      [id]
    );
    if (Number(activeApp.n) > 0) {
      await conn.rollback();
      return res.status(409).json({
        message: "This invoice has one or more active payment applications and cannot be deleted.",
        code: "INVOICE_HAS_ACTIVE_PAYMENTS",
      });
    }

    await conn.execute(
      `DELETE FROM transaction_applications
       WHERE source_type = 'INV'
         AND source_id = ?`,
      [id]
    );

    await conn.execute("DELETE FROM invoice_headers WHERE id = ? AND company_id = ?", [id, companyId]);

    await logAudit(conn, {
      module: "INV",
      entityType: "INV",
      entityId: Number(id),
      companyId,
      action: "DELETE",
      description: `Invoice ${ownerRows[0].voucher_no} deleted`,
      beforeData: {
        voucherNo: ownerRows[0].voucher_no,
        customerName: ownerRows[0].customer_name,
        status: ownerRows[0].status,
        transactionDate: delDateISO,
      },
      user: req.user,
    });

    await conn.commit();

    res.json({
      success: true,
      message: "Invoice deleted successfully",
    });
  } catch (err) {
    await conn.rollback();
    console.error("DELETE INVOICE ERROR:", err);
    res.status(err.statusCode || 500).json({ message: err.statusCode ? err.message : "Failed to delete invoice", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  } finally {
    conn.release();
  }
});


// ===================== OFFICIAL RECEIPT API =====================

app.get("/api/or", authenticateToken, authorizePermission("TRANSACTIONS.OR", "VIEW"), async (req, res) => {
  try {
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);
    const [rows] = await pool.execute(`
      SELECT or_headers.branch_id AS branchId,         or_headers.id AS id,
        voucher_no AS voucherNo,
        customer_id AS customerId,
        customer_name AS customerName,
        DATE_FORMAT(transaction_date, '%Y-%m-%d') AS transactionDate,
        reference_no AS referenceNo,
        receipt_no AS receiptNo,
        description,
        total_debit AS totalDebit,
        total_credit AS totalCredit,
        status,
        payment_method AS paymentMethod,
        bank_account_id AS bankAccountId,
        check_no AS checkNo,
        DATE_FORMAT(check_date, '%Y-%m-%d') AS checkDate,
        payment_reference AS paymentReference,
        DATE_FORMAT(payment_date, '%Y-%m-%d') AS paymentDate,
        or_headers.currency_id AS currencyId,
        cur.currency_code AS currencyCode,
        cur.currency_symbol AS currencySymbol,
        snap.foreign_total AS foreignTotal
      FROM or_headers
      LEFT JOIN currencies cur ON cur.id = or_headers.currency_id
      LEFT JOIN transaction_currency_snapshots snap ON snap.transaction_type = 'OR' AND snap.transaction_id = or_headers.id
      WHERE or_headers.company_id = ? AND ${await TxBranch.visibleSql(req.user, companyId, "or_headers")}
      ORDER BY or_headers.id DESC
    `, [companyId]);

    res.json(rows);
  } catch (err) {
    console.error("GET OR ERROR:", err);
    res.status(500).json({ message: "Failed to load OR records" });
  }
});

app.post("/api/or", authenticateToken, authorizePermission("TRANSACTIONS.OR", "CREATE"), async (req, res) => {
  const conn = await pool.getConnection();

  try {
    await conn.beginTransaction();

    const {
      voucherNo,
      customerId,
      customerName,
      transactionDate,
      referenceNo,
      receiptNo,
      description,
      totalDebit,
      totalCredit,
      status,
      paymentMethod,
      bankAccountId,
      checkNo,
      checkDate,
      lines = [],
      invoiceApplications = [],
      atcCode,
      taxWithheldAmount,
      currency,
    } = req.body;

    const finalCustomerId = customerId ?? req.body.partyId ?? null;
    const finalCustomerName = customerName || req.body.partyName || "";
    const finalStatus = status || "Draft";
    PostingControl.assertDraftOnCreate("OR", finalStatus);
    const isPosting = String(finalStatus).toUpperCase() === "POSTED";

    const ewt = await resolveTaxWithholding(conn, {
      moduleLabel: "OR",
      atcCode,
      lines,
      totalCredit: Number(totalDebit) || 0,
      clientTaxWithheldAmount: taxWithheldAmount,
      vatKeyword: "output vat",
    });

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, currency?.companyId);
    await assertVoucherNoUnique(conn, { module: "OR", companyId, voucherNo });
    // Locked on the OR's OWN accounting date only - an OR settling an
    // older closed-period Invoice is normal and must remain allowed (the
    // accounting effect happens in the OR's period, not the Invoice's -
    // Checkpoint 5 section 16/17).
    await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate, operation: "CREATE", user: req.user }, conn);
    assertRequiredTransactionLines(lines);
    // P0 TC1-084 (Option A): a posted OR that moves the AR control account must be
    // fully applied - there is no unapplied/advance-payment subledger.
    await ControlAmountService.assertControlAmountFullyApplied(conn, {
      type: "OR", lines, isPosting,
      appliedTotal: (invoiceApplications || []).reduce((sum, a) => sum + (Number(a.amount) || 0), 0),
    });
    const currencyResult = await TransactionCurrencyService.resolveTransactionCurrency({
      user: req.user, companyId, transactionType: "OR", transactionId: null, currencyPayload: currency,
      lines, grossAmount: Number(totalDebit) || 0, vatKeyword: "output vat", taxWithheldAmount: ewt.taxWithheldAmount,
      isPosting,
    });

    // R9: one validated set of payment fields (method, bank account, check
    // or transfer details) - see paymentDetailsService.
    const payment = await PaymentDetails.resolvePaymentDetails(conn, req.body, { isPosting });
    // P1: the OR party must be a CUSTOMER of this company (server-enforced, Drafts included).
    await TransactionPartyService.resolveTransactionParty(conn, { module: "OR", companyId, partyId: customerId });
    const txBranchId = await TxBranch.prepareCreate(conn, req.user, { companyId, body: req.body, partyIds: [customerId] }); // Phase C-1
    const [result] = await conn.execute(
      `INSERT INTO or_headers(
        company_id,
        voucher_no,
        customer_id,
        customer_name,
        transaction_date,
        reference_no,
        receipt_no,
        description,
        total_debit,
        total_credit,
        status,
        payment_method,
        bank_account_id,
        check_no,
        check_date,
        payment_reference,
        payment_date,
        atc_code,
        tax_type,
        tax_rate,
        tax_withheld_amount,
        taxable_base,
        currency_id
      )
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        companyId,
        (normalizeVoucherNo(voucherNo) || ""),
        finalCustomerId,
        finalCustomerName,
        transactionDate || null,
        referenceNo || "",
        receiptNo || "",
        description || "",
        currencyResult.baseTotalDebit,
        currencyResult.baseTotalCredit,
        finalStatus,
        payment.paymentMethod,
        payment.bankAccountId,
        payment.checkNo,
        payment.checkDate,
        payment.paymentReference,
        payment.paymentDate,
        ewt.atcCode,
        ewt.taxType,
        ewt.taxRate,
        ewt.atcCode ? currencyResult.baseTotals.baseEwt : null,
        ewt.atcCode ? currencyResult.baseTotals.baseSubtotal : null,
        currencyResult.currencyId,
      ]
    );

    const orId = result.insertId;
    await TxBranch.assign(conn, "or_headers", orId, txBranchId);

    for (const line of currencyResult.lines) {
      await conn.execute(
        `INSERT INTO or_lines(
          or_id,
          account_id,
          account_code,
          account_title,
          particulars,
          gen_ref,
          gen_name,
          debit,
          credit,
          foreign_debit,
          foreign_credit
        )
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        [
          orId,
          line.accountId ?? null,
          line.accountCode || "",
          line.accountTitle || "",
          line.particulars || "",
          line.genRef || "",
          line.genName || "",
          line.baseDebit,
          line.baseCredit,
          line.foreignDebit,
          line.foreignCredit,
        ]
      );
    }

    const orApplications = [];
    for (const appItem of invoiceApplications) {
      orApplications.push(
        await applyInvoicePayment(conn, {
          appItem,
          appliedType: "OR",
          appliedId: orId,
          paymentCurrencyCode: currencyResult.currencyCode,
          paymentExchangeRate: currencyResult.rateInfo.exchangeRate,
          baseCurrencyCode: currencyResult.baseCurrencyCode,
          fallbackDate: transactionDate,
          isPosting,
          companyId,
        })
      );
    }
    // Checkpoint 3FX: corrects the auto-filled AR line to each invoice's
    // own historical rate and adds the realized FX gain/loss line(s)
    // needed to keep this OR balanced - a complete no-op when every
    // application settled at its source's own rate (fxDifference all 0).
    const orFxResult = await applyForeignSettlementToLines(conn, {
      headerTable: "or_headers", lineTable: "or_lines", lineIdCol: "or_id",
      transactionId: orId, applications: orApplications, perspective: "RECEIVABLE",
    });
    await logFxSettlementAudit(conn, {
      req, moduleKey: "TRANSACTIONS.OR", appliedType: "OR", appliedId: orId, companyId,
      applications: orApplications, fxResult: orFxResult,
    });

    await TransactionCurrencyService.saveSnapshot(conn, {
      companyId, transactionType: "OR", transactionId: orId,
      currencyId: currencyResult.currencyId, currencyCode: currencyResult.currencyCode,
      baseCurrencyId: currencyResult.baseCurrencyId, baseCurrencyCode: currencyResult.baseCurrencyCode,
      rateInfo: currencyResult.rateInfo, foreignTotals: currencyResult.foreignTotals, baseTotals: currencyResult.baseTotals,
      userId: req.user.id, lockNow: isPosting,
    });

    // Phase 4: PAYMENT_APPLIED - a curated, document-level summary of the
    // applications just created (same module/entityType as this OR's own
    // CREATE event below), mirroring how logFxSettlementAudit already
    // summarizes applications rather than writing one row per
    // transaction_applications insert. Only fires when applications were
    // actually created - an OR with zero invoiceApplications gets no event.
    // orApplications[i] is the (possibly null, when skipped) result paired
    // with invoiceApplications[i] at the same index, from the loop above.
    const appliedPayments = invoiceApplications
      .map((appItem, i) => ({ appItem, result: orApplications[i] }))
      .filter((p) => p.result)
      .map((p) => ({
        sourceType: p.appItem.sourceType === "AR_BEGINNING" ? "AR_BEGINNING" : "INV",
        sourceId: p.appItem.sourceId ?? p.appItem.invoiceId ?? null,
        amount: p.result.foreignAmountApplied,
        applicationDate: p.appItem.applicationDate || transactionDate,
      }));
    if (appliedPayments.length > 0) {
      await logAudit(conn, {
        module: "TRANSACTIONS.OR",
        entityType: "OR",
        entityId: orId,
        companyId,
        action: "PAYMENT_APPLIED",
        description: `OR ${voucherNo} applied ${appliedPayments.length} payment(s)`,
        afterData: { applications: appliedPayments },
        user: req.user,
      });
    }

    // CREATE only - payment/application auditing (invoiceApplications,
    // transaction_applications) is a separate future phase, deliberately
    // not touched here.
    await logAudit(conn, {
      module: "TRANSACTIONS.OR",
      entityType: "OR",
      entityId: orId,
      companyId,
      action: "CREATE",
      description: `OR ${voucherNo} created (${finalStatus})`,
      afterData: {
        voucherNo, customerName, transactionDate, status: finalStatus,
        totalDebit: currencyResult.baseTotalDebit, totalCredit: currencyResult.baseTotalCredit,
        currencyCode: currencyResult.currencyCode,
      },
      user: req.user,
    });

    await PostingControl.recordCreated(conn, "OR", orId, req.user);
    await conn.commit();

    res.json({
      success: true,
      id: orId,
      message: "OR saved successfully",
    });
  } catch (err) {
    await conn.rollback();
    console.error("CREATE OR ERROR:", err);

    if (handleVoucherDupError(err, res)) return;
    res.status(err.statusCode || 500).json({
      message: err.message || "Failed to save OR",
      ...(err.statusCode && err.code ? { code: err.code } : {}),
    });
  } finally {
    conn.release();
  }
});

app.get("/api/or/:id", authenticateToken, authorizePermission("TRANSACTIONS.OR", "VIEW"), async (req, res) => {
  try {
    const { id } = req.params;
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const [headers] = await pool.execute(
      `SELECT or_headers.branch_id AS branchId,         id,
        voucher_no AS voucherNo,
        customer_id AS customerId,
        customer_name AS customerName,
        DATE_FORMAT(transaction_date, '%Y-%m-%d') AS transactionDate,
        reference_no AS referenceNo,
        receipt_no AS receiptNo,
        description,
        remarks,
        total_debit AS totalDebit,
        total_credit AS totalCredit,
        status,
        payment_method AS paymentMethod,
        bank_account_id AS bankAccountId,
        check_no AS checkNo,
        DATE_FORMAT(check_date, '%Y-%m-%d') AS checkDate,
        payment_reference AS paymentReference,
        DATE_FORMAT(payment_date, '%Y-%m-%d') AS paymentDate,
        atc_code AS atcCode,
        tax_type AS taxType,
        tax_rate AS taxRate,
        tax_withheld_amount AS taxWithheldAmount,
        taxable_base AS taxableBase,
        currency_id AS currencyId
      FROM or_headers
      WHERE id = ? AND company_id = ?`,
      [id, companyId]
    );

    if (headers.length === 0) {
      return res.status(404).json({ message: "OR not found" });
    }

    const [lines] = await pool.execute(
      `SELECT
        id,
        or_id AS orId,
        account_id AS accountId,
        account_code AS accountCode,
        account_title AS accountTitle,
        particulars,
        debit,
        credit,
        gen_ref AS genRef,
        gen_name AS genName,
        foreign_debit AS foreignDebit,
        foreign_credit AS foreignCredit
      FROM or_lines
      WHERE or_id = ?
      ORDER BY id ASC`,
      [id]
    );

    const [applications] = await pool.execute(
      `SELECT
        id,
        source_type AS sourceType,
        source_id AS sourceId,
        applied_type AS appliedType,
        applied_id AS appliedId,
        amount,
        DATE_FORMAT(application_date, '%Y-%m-%d') AS applicationDate,
        source_currency_code AS sourceCurrencyCode,
        payment_currency_code AS paymentCurrencyCode,
        foreign_amount_applied AS foreignAmountApplied,
        source_exchange_rate AS sourceExchangeRate,
        payment_exchange_rate AS paymentExchangeRate,
        source_base_amount AS sourceBaseAmount,
        payment_base_amount AS paymentBaseAmount,
        fx_difference AS fxDifference,
        fx_direction AS fxDirection
      FROM transaction_applications
      WHERE applied_type = 'OR'
        AND applied_id = ?
      ORDER BY id DESC`,
      [id]
    );

    const currencySnapshot = await TransactionCurrencyService.getSnapshot("OR", id);

    res.json({
      ...headers[0],
      lines,
      applications,
      currency: currencySnapshot,
    });
  } catch (err) {
    console.error("GET OR DETAILS ERROR:", err);
    res.status(500).json({ message: "Failed to load OR details" });
  }
});

app.put("/api/or/:id", authenticateToken, authorizePermission("TRANSACTIONS.OR", "EDIT"), async (req, res) => {
  const conn = await pool.getConnection();

  try {
    const { id } = req.params;

    const {
      voucherNo,
      customerId,
      customerName,
      transactionDate,
      referenceNo,
      receiptNo,
      description,
      totalDebit,
      totalCredit,
      status,
      paymentMethod,
      bankAccountId,
      checkNo,
      checkDate,
      lines = [],
      invoiceApplications = [],
      atcCode,
      taxWithheldAmount,
      currency,
    } = req.body;

    const finalStatus = status || "Draft";
    const isPosting = String(finalStatus).toUpperCase() === "POSTED";

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, currency?.companyId);
    await assertVoucherNoUnique(conn, { module: "OR", companyId, voucherNo, excludeId: id });

    await conn.beginTransaction();

    const [ownerRows] = await conn.execute("SELECT company_id, transaction_date, status, voucher_no, customer_name, total_debit, total_credit FROM or_headers WHERE id = ?", [id]);
    if (!ownerRows.length || ownerRows[0].company_id !== companyId) {
      await conn.rollback();
      return res.status(404).json({ message: "OR not found" });
    }
    // Phase 7A.1: a Posted OR cannot be freely edited. This guards OR's OWN
    // record only - it is structurally separate from updateInvoicePaymentStatus(),
    // which other OR/CV routes call as a side effect to keep a SOURCE
    // Invoice's paid_amount/balance_amount/payment_status in sync with
    // settlement applications; that call never goes through this route and
    // is unaffected by this guard.
    if (String(ownerRows[0].status).toUpperCase() === "POSTED") {
      await conn.rollback();
      return res.status(409).json({ message: "Posted transactions cannot be edited.", code: "TRANSACTION_ALREADY_POSTED" });
    }
    const existingDateISO = AccountingPeriodService.toDateOnly(ownerRows[0].transaction_date);
    await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate: existingDateISO, operation: "EDIT", user: req.user }, conn);
    if (transactionDate && transactionDate !== existingDateISO) {
      await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate, operation: "EDIT", user: req.user }, conn);
    }

    /*
     * STEP 1:
     * Load the OR's previous applications so their payment effects
     * can be reversed before the edited applications are saved.
     */
    const [oldApplications] = await conn.execute(
      `SELECT
         source_type AS sourceType,
         source_id AS sourceId,
         amount,
         DATE_FORMAT(application_date, '%Y-%m-%d') AS applicationDate
       FROM transaction_applications
       WHERE applied_type = 'OR'
         AND applied_id = ?`,
      [id]
    );

    // Phase 4: PAYMENT_UNAPPLIED - a curated, document-level summary of the
    // applications about to be removed, using the oldApplications rows STEP
    // 1 already loaded (no extra query). Only fires when there actually
    // were old applications to remove.
    if (oldApplications.length > 0) {
      await logAudit(conn, {
        module: "TRANSACTIONS.OR",
        entityType: "OR",
        entityId: Number(id),
        companyId,
        action: "PAYMENT_UNAPPLIED",
        description: `OR ${ownerRows[0].voucher_no} removed ${oldApplications.length} payment(s)`,
        beforeData: {
          applications: oldApplications.map((a) => ({
            sourceType: a.sourceType,
            sourceId: a.sourceId,
            amount: a.amount,
            applicationDate: a.applicationDate,
          })),
        },
        user: req.user,
      });
    }

    /*
     * STEP 2:
     * Remove the previous applications first.
     * Invoice status will later be recalculated using the remaining
     * transaction applications.
     */
    const postingGate = await PostingControl.beginEdit(conn, { module: "OR", id: req.params.id, user: req.user, finalStatus });
    await conn.execute(
      `DELETE FROM transaction_applications
       WHERE applied_type = 'OR'
         AND applied_id = ?`,
      [id]
    );

    /*
     * STEP 3:
     * Reverse old payments applied to AR beginning balances.
     */
    for (const oldItem of oldApplications) {
      const oldAmount = Number(oldItem.amount || 0);

      if (oldItem.sourceType === "AR_BEGINNING") {
        await conn.execute(
          `
          UPDATE arap_beginning_balance_lines
          SET paid_amount = GREATEST(
                COALESCE(paid_amount, 0) - ?,
                0
              ),
              balance_amount = LEAST(
                COALESCE(balance_amount, debit, 0) + ?,
                COALESCE(debit, 0)
              ),
              status = CASE
                WHEN GREATEST(COALESCE(paid_amount, 0) - ?, 0) <= 0
                  THEN 'Unpaid'
                WHEN LEAST(
                  COALESCE(balance_amount, debit, 0) + ?,
                  COALESCE(debit, 0)
                ) > 0
                  THEN 'Partially Paid'
                ELSE 'Paid'
              END
          WHERE id = ?
          `,
          [
            oldAmount,
            oldAmount,
            oldAmount,
            oldAmount,
            oldItem.sourceId,
          ]
        );

        // Checkpoint 3D: recompute foreign paid/balance from source of
        // truth (the transaction_applications rows already deleted in STEP
        // 2) rather than reverse-arithmetic on the foreign side - same
        // "recompute, don't decrement" pattern updateInvoicePaymentStatus
        // already uses. No-op for a base-currency beginning balance (no
        // snapshot -> hasForeignCurrency: false).
        const foreignState = await TransactionCurrencyService.getForeignPaymentState(conn, {
          transactionType: "AR_BEGINNING",
          transactionId: oldItem.sourceId,
        });
        if (foreignState.hasForeignCurrency) {
          await conn.execute(
            `UPDATE arap_beginning_balance_lines SET foreign_paid_amount = ?, foreign_balance_amount = ? WHERE id = ?`,
            [foreignState.foreignPaidAmount, foreignState.foreignBalanceAmount, oldItem.sourceId]
          );
        }
      }
    }

    /*
     * STEP 4:
     * Recalculate invoice balances after old OR applications
     * have been removed.
     */
    for (const oldItem of oldApplications) {
      if (oldItem.sourceType === "INV") {
        await updateInvoicePaymentStatus(conn, oldItem.sourceId);
      }
    }

    /*
     * STEP 5:
     * Update the OR header.
     */
    const ewt = await resolveTaxWithholding(conn, {
      moduleLabel: "OR",
      atcCode,
      lines,
      totalCredit: Number(totalDebit) || 0,
      clientTaxWithheldAmount: taxWithheldAmount,
      vatKeyword: "output vat",
    });

    assertRequiredTransactionLines(lines);
    // P0 TC1-084 (Option A): a posted OR that moves the AR control account must be
    // fully applied - there is no unapplied/advance-payment subledger.
    await ControlAmountService.assertControlAmountFullyApplied(conn, {
      type: "OR", lines, isPosting,
      appliedTotal: (invoiceApplications || []).reduce((sum, a) => sum + (Number(a.amount) || 0), 0),
    });
    const currencyResult = await TransactionCurrencyService.resolveTransactionCurrency({
      user: req.user, companyId, transactionType: "OR", transactionId: Number(id), currencyPayload: currency,
      lines, grossAmount: Number(totalDebit) || 0, vatKeyword: "output vat", taxWithheldAmount: ewt.taxWithheldAmount,
      isPosting,
    });

    // R9: one validated set of payment fields (method, bank account, check
    // or transfer details) - see paymentDetailsService.
    const payment = await PaymentDetails.resolvePaymentDetails(conn, req.body, { isPosting });
    const paymentBefore = await PaymentDetails.loadPaymentDetails(conn, "or_headers", id);
    // P1: the OR party must be a CUSTOMER of this company (server-enforced, Drafts included).
    await TransactionPartyService.resolveTransactionParty(conn, { module: "OR", companyId, partyId: customerId, existing: { table: "or_headers", column: "customer_id", id } });
    await TxBranch.enforceUpdate(conn, req.user, { table: "or_headers", id, companyId, body: req.body, partyIds: [customerId], status: req.body?.status }); // Phase C-1
    await conn.execute(
      `UPDATE or_headers SET
         voucher_no = ?,
         customer_id = ?,
         customer_name = ?,
         transaction_date = ?,
         reference_no = ?,
         receipt_no = ?,
         description = ?,
         total_debit = ?,
         total_credit = ?,
         status = ?,
         payment_method = ?,
         bank_account_id = ?,
         check_no = ?,
         check_date = ?,
         payment_reference = ?,
         payment_date = ?,
         atc_code = ?,
         tax_type = ?,
         tax_rate = ?,
         tax_withheld_amount = ?,
         taxable_base = ?,
         currency_id = ?
       WHERE id = ? AND company_id = ?`,
      [
        (normalizeVoucherNo(voucherNo) || ""),
        customerId || null,
        customerName || "",
        transactionDate || null,
        referenceNo || "",
        receiptNo || "",
        description || "",
        currencyResult.baseTotalDebit,
        currencyResult.baseTotalCredit,
        finalStatus,
        payment.paymentMethod,
        payment.bankAccountId,
        payment.checkNo,
        payment.checkDate,
        payment.paymentReference,
        payment.paymentDate,
        ewt.atcCode,
        ewt.taxType,
        ewt.taxRate,
        ewt.atcCode ? currencyResult.baseTotals.baseEwt : null,
        ewt.atcCode ? currencyResult.baseTotals.baseSubtotal : null,
        currencyResult.currencyId,
        id,
        companyId,
      ]
    );
    await PaymentDetails.auditPaymentChange(conn, {
      module: "TRANSACTIONS.OR", entityType: "OR", entityId: Number(id), companyId,
      label: `OR ${normalizeVoucherNo(voucherNo) || ""}`, before: paymentBefore, after: payment, user: req.user,
    });

    /*
     * STEP 6:
     * Replace the OR journal lines.
     */
    await conn.execute(
      `DELETE FROM or_lines
       WHERE or_id = ?`,
      [id]
    );

    for (const line of currencyResult.lines) {
      await conn.execute(
        `INSERT INTO or_lines (
           or_id,
           account_id,
           account_code,
           account_title,
           particulars,
           gen_ref,
           gen_name,
           debit,
           credit,
           foreign_debit,
           foreign_credit
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          line.accountId || null,
          line.accountCode || "",
          line.accountTitle || "",
          line.particulars || "",
          line.genRef || "",
          line.genName || "",
          line.baseDebit,
          line.baseCredit,
          line.foreignDebit,
          line.foreignCredit,
        ]
      );
    }

    /*
     * STEP 7:
     * Save the edited invoice applications.
     */
    const orApplications = [];
    for (const appItem of invoiceApplications) {
      orApplications.push(
        await applyInvoicePayment(conn, {
          appItem,
          appliedType: "OR",
          appliedId: Number(id),
          paymentCurrencyCode: currencyResult.currencyCode,
          paymentExchangeRate: currencyResult.rateInfo.exchangeRate,
          baseCurrencyCode: currencyResult.baseCurrencyCode,
          fallbackDate: transactionDate,
          isPosting,
          companyId,
        })
      );
    }
    const orFxResult = await applyForeignSettlementToLines(conn, {
      headerTable: "or_headers", lineTable: "or_lines", lineIdCol: "or_id",
      transactionId: Number(id), applications: orApplications, perspective: "RECEIVABLE",
    });
    await logFxSettlementAudit(conn, {
      req, moduleKey: "TRANSACTIONS.OR", appliedType: "OR", appliedId: Number(id), companyId,
      applications: orApplications, fxResult: orFxResult,
    });

    await TransactionCurrencyService.saveSnapshot(conn, {
      companyId, transactionType: "OR", transactionId: Number(id),
      currencyId: currencyResult.currencyId, currencyCode: currencyResult.currencyCode,
      baseCurrencyId: currencyResult.baseCurrencyId, baseCurrencyCode: currencyResult.baseCurrencyCode,
      rateInfo: currencyResult.rateInfo, foreignTotals: currencyResult.foreignTotals, baseTotals: currencyResult.baseTotals,
      userId: req.user.id, lockNow: isPosting,
    });

    // Phase 4: PAYMENT_APPLIED - the reapply counterpart to STEP 1's
    // PAYMENT_UNAPPLIED above, describing the NEW application set from
    // STEP 7. orApplications[i] pairs with invoiceApplications[i] (same
    // loop index, possibly null when a raw entry was skipped by
    // applyInvoicePayment).
    const editAppliedPayments = invoiceApplications
      .map((appItem, i) => ({ appItem, result: orApplications[i] }))
      .filter((p) => p.result)
      .map((p) => ({
        sourceType: p.appItem.sourceType === "AR_BEGINNING" ? "AR_BEGINNING" : "INV",
        sourceId: p.appItem.sourceId ?? p.appItem.invoiceId ?? null,
        amount: p.result.foreignAmountApplied,
        applicationDate: p.appItem.applicationDate || transactionDate || existingDateISO,
      }));
    if (editAppliedPayments.length > 0) {
      await logAudit(conn, {
        module: "TRANSACTIONS.OR",
        entityType: "OR",
        entityId: Number(id),
        companyId,
        action: "PAYMENT_APPLIED",
        description: `OR ${normalizeVoucherNo(voucherNo) || ""} applied ${editAppliedPayments.length} payment(s)`,
        afterData: { applications: editAppliedPayments },
        user: req.user,
      });
    }

    // Document-level EDIT audit only - the invoiceApplications
    // reversal/reapply above (STEPs 1-7) is described separately by the
    // PAYMENT_UNAPPLIED/PAYMENT_APPLIED events above, not repeated here.
    await logAudit(conn, {
      module: "TRANSACTIONS.OR",
      entityType: "OR",
      entityId: Number(id),
      companyId,
      // Phase 4C: the request that moves the Draft to Posted is recorded as
      // POST (one event - this one); every other save stays EDIT. Decided by
      // the posting gate under the row lock; if the post is then refused
      // (postingGate.finish) this row rolls back with the transaction.
      action: postingGate.isPosting ? "POST" : "EDIT",
      description: `OR ${normalizeVoucherNo(voucherNo) || ""} ${postingGate.isPosting ? "posted" : "edited"}`,
      beforeData: {
        voucherNo: ownerRows[0].voucher_no,
        customerName: ownerRows[0].customer_name,
        transactionDate: existingDateISO,
        status: ownerRows[0].status,
        totalDebit: ownerRows[0].total_debit,
        totalCredit: ownerRows[0].total_credit,
      },
      afterData: {
        voucherNo: normalizeVoucherNo(voucherNo) || "",
        customerName,
        transactionDate: transactionDate || existingDateISO,
        status: finalStatus,
        totalDebit: currencyResult.baseTotalDebit,
        totalCredit: currencyResult.baseTotalCredit,
        currencyCode: currencyResult.currencyCode,
      },
      user: req.user,
    });

    await postingGate.finish(conn);
    await conn.commit();

    res.json({
      success: true,
      message: "Official Receipt updated successfully",
    });
  } catch (err) {
    await conn.rollback();

    console.error("UPDATE OR ERROR:", err);

    if (handleVoucherDupError(err, res)) return;

    res.status(err.statusCode || 500).json({
      message: err.message || "Failed to update Official Receipt",
      ...(err.statusCode && err.code ? { code: err.code } : {}),
    });
  } finally {
    conn.release();
  }
});

// Batch 8: server-side render of the customer-facing OR PDF. The DATA
// comes from the EXISTING print framework
// (transactionPrintDataService.getTransactionDocument - same accounting
// content, company profile, currency, applied invoices and Phase 7K.1
// reversal linkage the browser print uses). The drawing is a thin
// CommonJS pdf-lib pass in OrPdfService (the rich browser renderer
// src/print/pdf/documentPdfBuilder.js is an ES module in a "type":
// "module" dir and cannot be required from this CJS server - see
// orPdfService.js's header).
async function renderOrPdfBuffer({ id, companyId }) {
  const data = await TransactionPrintDataService.getTransactionDocument("or", id, {
    withEntries: false, // customer-facing "without entries" copy
    companyId,
  });
  const bytes = await OrPdfService.buildOrPdf({
    doc: data.doc,
    lines: data.lines,
    party: data.party,
    company: data.company,
    reversal: data.reversal || null,
  });
  return { buffer: Buffer.from(bytes), doc: data.doc, party: data.party, company: data.company };
}

// POST /api/or/:id/email - permission-gated, company-scoped, READ-ONLY on
// the OR (no header/line write, no tax rows, no applications). Only side
// effects: an audit_logs row + a best-effort SMTP send.
app.post("/api/or/:id/email", authenticateToken, authorizePermission("TRANSACTIONS.OR", "EMAIL"), async (req, res) => {
  try {
    const { id } = req.params;
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.body?.companyId);

    const [headers] = await pool.execute(
      `SELECT h.id, h.voucher_no AS voucherNo, h.customer_id AS customerId, h.customer_name AS customerName,
              DATE_FORMAT(h.transaction_date, '%Y-%m-%d') AS transactionDate, h.status,
              h.total_debit AS totalDebit, h.total_credit AS totalCredit,
              g.email AS customerEmail
       FROM or_headers h
       LEFT JOIN general_libraries g ON g.id = h.customer_id AND g.company_id = h.company_id
       WHERE h.id = ? AND h.company_id = ?`,
      [id, companyId]
    );
    if (!headers.length) {
      return res.status(404).json({ message: "Official Receipt not found" });
    }
    const or = headers[0];

    const recipient = OrEmailService.resolveRecipient({
      requestTo: req.body?.to,
      customerEmail: or.customerEmail,
    });
    if (!recipient.email) {
      return res.status(400).json({
        message: recipient.source === "request"
          ? "The email address provided is not valid."
          : "No recipient email: provide one, or set the customer's email in General Libraries.",
        code: "EMAIL_RECIPIENT_REQUIRED",
      });
    }

    const { buffer } = await renderOrPdfBuffer({ id: or.id, companyId });

    const companyName = (await TransactionPrintDataService.getCompanyProfile(companyId))?.name || "";
    const subject = String(req.body?.subject || "").trim() || OrEmailService.orEmailSubject(or.voucherNo, companyName);
    const { text, html } = OrEmailService.orEmailBody({
      voucherNo: or.voucherNo,
      customerName: or.customerName,
      companyName,
      transactionDate: or.transactionDate,
      amountText: null,
      customMessage: req.body?.message,
    });
    const filename = OrEmailService.safePdfFilename(`OR-${or.voucherNo || or.id}`);

    const result = await EmailService.sendDocumentEmail({
      to: recipient.email,
      subject,
      text,
      html,
      attachments: [{ filename, content: buffer, contentType: "application/pdf" }],
    });

    await logAudit(pool, {
      module: "TRANSACTIONS.OR",
      entityType: "OR",
      entityId: Number(or.id),
      companyId,
      action: "EMAIL",
      description:
        `Emailed OR ${or.voucherNo} to ${recipient.email} (source=${recipient.source}) - ` +
        `${result.delivered ? "delivered" : `not delivered: ${result.reason}`}. Subject: ${subject}`.slice(0, 500),
      afterData: {
        voucherNo: or.voucherNo,
        recipient: recipient.email,
        recipientSource: recipient.source,
        subject,
        attachment: filename,
        delivered: result.delivered,
        reason: result.reason || null,
      },
      user: req.user,
      ...requestMeta(req),
    });

    res.json({
      success: true,
      delivered: result.delivered,
      ...(result.reason ? { reason: result.reason } : {}),
      recipient: recipient.email,
      recipientSource: recipient.source,
      subject,
      attachment: filename,
    });
  } catch (err) {
    console.error("OR EMAIL ERROR:", err);
    res.status(err.statusCode || 500).json({
      message: err.message || "Failed to email Official Receipt",
      ...(err.statusCode && err.code ? { code: err.code } : {}),
    });
  }
});

// ===================== APV API =====================

app.get("/api/apv", authenticateToken, authorizePermission("TRANSACTIONS.APV", "VIEW"), async (req, res) => {
  try {
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);
    const [rows] = await pool.execute(`
      SELECT apv_headers.branch_id AS branchId,         apv_headers.id AS id,
        voucher_no AS voucherNo,
        supplier_id AS supplierId,
        supplier_name AS supplierName,
        DATE_FORMAT(transaction_date, '%Y-%m-%d') AS transactionDate,
        DATE_FORMAT(due_date, '%Y-%m-%d') AS dueDate,
        reference_no AS referenceNo,
        description,
        remarks,
        total_debit AS totalDebit,
        total_credit AS totalCredit,
        paid_amount AS paidAmount,
        balance_amount AS balanceAmount,
        payment_status AS paymentStatus,
        status,
        apv_headers.currency_id AS currencyId,
        cur.currency_code AS currencyCode,
        cur.currency_symbol AS currencySymbol,
        snap.foreign_total AS foreignTotal,
        apv_headers.created_at AS createdAt,
        apv_headers.updated_at AS updatedAt
      FROM apv_headers
      LEFT JOIN currencies cur ON cur.id = apv_headers.currency_id
      LEFT JOIN transaction_currency_snapshots snap ON snap.transaction_type = 'APV' AND snap.transaction_id = apv_headers.id
      WHERE apv_headers.company_id = ? AND ${await TxBranch.visibleSql(req.user, companyId, "apv_headers")}
      ORDER BY apv_headers.id DESC
    `, [companyId]);

    res.json(rows);
  } catch (err) {
    console.error("GET APV ERROR:", err);
    res.status(500).json({ message: "Failed to load APV records" });
  }
});

app.get("/api/apv/unpaid", authenticateToken, authorizePermission("TRANSACTIONS.APV", "VIEW"), async (req, res) => {
  try {
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);
    // Multi-Branch Phase C-2B: the transaction's branch (the amount-field
    // modal) - validated server-side; another branch / company is refused.
    const lookupBranchId = await BranchResolution.resolveBranch(req.user, companyId, req.query.branchId, { required: false });
    const lookupBranchSql = (alias) => (lookupBranchId ? `AND ${alias}.branch_id = ${Number(lookupBranchId)}` : "");
    const { supplierId, supplierName } = req.query;

    const params = [companyId];
    let supplierFilterApv = "";
    let supplierFilterBb = "";

    if (supplierId) {
      supplierFilterApv = " AND supplier_id = ? ";
      supplierFilterBb = " AND l.party_id = ? ";
      params.push(supplierId);
    } else if (supplierName) {
      supplierFilterApv = " AND TRIM(LOWER(supplier_name)) = TRIM(LOWER(?)) ";
      supplierFilterBb = " AND TRIM(LOWER(l.party_name)) = TRIM(LOWER(?)) ";
      params.push(supplierName);
    }
    params.push(companyId);
    if (supplierId) params.push(supplierId);
    else if (supplierName) params.push(supplierName);

    const [rows] = await pool.execute(
      `
      SELECT
        apv_headers.id AS id,
        DATE_FORMAT(apv_headers.transaction_date, '%Y-%m-%d') AS transactionDate,
        'APV' AS sourceType,
        voucher_no AS voucherNo,
        supplier_id AS supplierId,
        supplier_name AS supplierName,
        ${APV_ORIGINAL_SQL} AS totalAmount,
        COALESCE(paid_amount, 0) AS paidAmount,
        GREATEST(${APV_ORIGINAL_SQL} - COALESCE(paid_amount, 0), 0) AS balanceAmount,
        apv_headers.currency_id AS currencyId,
        cur.currency_code AS currencyCode,
        cur.currency_symbol AS currencySymbol,
        snap.exchange_rate AS sourceExchangeRate,
        ${APV_FOREIGN_ORIGINAL_SQL} AS foreignOriginalAmount,
        apv_headers.foreign_paid_amount AS foreignPaidAmount,
        apv_headers.foreign_balance_amount AS foreignBalanceAmount
      FROM apv_headers
      LEFT JOIN currencies cur ON cur.id = apv_headers.currency_id
      LEFT JOIN transaction_currency_snapshots snap ON snap.transaction_type = 'APV' AND snap.transaction_id = apv_headers.id
      LEFT JOIN ${ControlAmountService.aggregateSql("APV")} ca ON ca.doc_id = apv_headers.id
      -- Payment eligibility = the AP Aging recognition rule: a Posted APV
      -- (Draft / Cancelled / Void are not payables), not reversed by a
      -- Posted APV_REVERSAL JV, with an outstanding balance (fully paid
      -- ones drop out; partially paid ones stay with their remaining balance).
      WHERE apv_headers.company_id = ? AND ${await TxBranch.visibleSql(req.user, companyId, "apv_headers")}
        AND ${postedOnlySql("apv_headers")}
        AND NOT EXISTS (
          SELECT 1 FROM jv_headers rev
           WHERE rev.company_id = apv_headers.company_id
             AND rev.source_module = 'APV_REVERSAL'
             AND rev.source_reference_id = apv_headers.id
             AND UPPER(rev.status) = 'POSTED'
        )
        AND ${APV_ORIGINAL_SQL} - COALESCE(paid_amount, 0) > 0.005
        AND COALESCE(payment_status, 'Unpaid') != 'Paid'
        ${supplierFilterApv}
        ${lookupBranchSql("apv_headers")}

      UNION ALL

      SELECT
        l.id,
        DATE_FORMAT(h.balance_date, '%Y-%m-%d') AS transactionDate,
        'AP_BEGINNING' AS sourceType,
        l.reference_no AS voucherNo,
        l.party_id AS supplierId,
        l.party_name AS supplierName,
        l.credit AS totalAmount,
        COALESCE(l.paid_amount, 0) AS paidAmount,
        COALESCE(l.balance_amount, l.credit, 0) AS balanceAmount,
        l.currency_id AS currencyId,
        bbcur.currency_code AS currencyCode,
        bbcur.currency_symbol AS currencySymbol,
        bbsnap.exchange_rate AS sourceExchangeRate,
        l.foreign_original_amount AS foreignOriginalAmount,
        l.foreign_paid_amount AS foreignPaidAmount,
        l.foreign_balance_amount AS foreignBalanceAmount
      FROM arap_beginning_balance_lines l
      JOIN arap_beginning_balance_headers h ON h.id = l.header_id
      LEFT JOIN currencies bbcur ON bbcur.id = l.currency_id
      LEFT JOIN transaction_currency_snapshots bbsnap ON bbsnap.transaction_type = 'AP_BEGINNING' AND bbsnap.transaction_id = l.id
      WHERE h.balance_type = 'AP'
        AND h.company_id = ? AND ${await TxBranch.visibleSql(req.user, companyId, "h")}
        AND ${postedOnlySql("h")}
        AND COALESCE(l.balance_amount, l.credit, 0) > 0
        AND COALESCE(l.status, 'Unpaid') != 'Paid'
        ${supplierFilterBb}
        ${lookupBranchSql("h")}

      ORDER BY voucherNo DESC
      `,
      params
    );

    res.json(rows);
  } catch (err) {
    // An access refusal from the company check (e.g. another company's
    // companyId -> 403) keeps its own status instead of becoming a 500.
    if (err.statusCode && err.statusCode < 500) return res.status(err.statusCode).json({ message: err.message, ...(err.code ? { code: err.code } : {}) });
    console.error("GET UNPAID APV/AP BEGINNING ERROR:", err);
    res.status(500).json({ message: "Failed to load outstanding payables" });
  }
});

app.get("/api/apv/:id", authenticateToken, authorizePermission("TRANSACTIONS.APV", "VIEW"), async (req, res) => {
  try {
    const { id } = req.params;
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const [headers] = await pool.execute(
      `SELECT apv_headers.branch_id AS branchId,         id,
        voucher_no AS voucherNo,
        supplier_id AS supplierId,
        supplier_name AS supplierName,
        DATE_FORMAT(transaction_date, '%Y-%m-%d') AS transactionDate,
        DATE_FORMAT(due_date, '%Y-%m-%d') AS dueDate,
        reference_no AS referenceNo,
        description,
        remarks,
        total_debit AS totalDebit,
        total_credit AS totalCredit,
        paid_amount AS paidAmount,
        balance_amount AS balanceAmount,
        payment_status AS paymentStatus,
        status,
        source_po_id AS sourcePoId,
        atc_code AS atcCode,
        tax_type AS taxType,
        tax_rate AS taxRate,
        tax_withheld_amount AS taxWithheldAmount,
        taxable_base AS taxableBase,
        payee_tin AS payeeTin,
        currency_id AS currencyId,
        created_at AS createdAt,
        updated_at AS updatedAt
      FROM apv_headers
      WHERE id = ? AND company_id = ?`,
      [id, companyId]
    );

    if (headers.length === 0) {
      return res.status(404).json({ message: "APV not found" });
    }

    const [lines] = await pool.execute(
      `SELECT
        id,
        apv_id AS apvId,
        account_id AS accountId,
        account_code AS accountCode,
        account_title AS accountTitle,
        particulars,
        debit,
        credit,
        gen_ref AS genRef,
        gen_name AS genName,
        foreign_debit AS foreignDebit,
        foreign_credit AS foreignCredit
      FROM apv_lines
      WHERE apv_id = ?
      ORDER BY id ASC`,
      [id]
    );

    const [applications] = await pool.execute(
      `SELECT
        id,
        source_type AS sourceType,
        source_id AS sourceId,
        applied_type AS appliedType,
        applied_id AS appliedId,
        amount,
        DATE_FORMAT(application_date, '%Y-%m-%d') AS applicationDate,
        created_at AS createdAt
      FROM transaction_applications
      WHERE source_type = 'APV'
        AND source_id = ?
      ORDER BY id DESC`,
      [id]
    );

    const currencySnapshot = await TransactionCurrencyService.getSnapshot("APV", id);
    const taxEntries = await TaxEntryService.loadTaxEntries("APV", id);
    // Phase 7K.1: derived reversed-state from the linked Posted reversing JV.
    const rev = await findPostedReversalJv(pool, { companyId, module: "APV", originalId: Number(id) });

    res.json({
      ...headers[0],
      lines,
      applications,
      currency: currencySnapshot,
      taxEntries,
      reversal: rev
        ? { reversed: true, reversedByVoucher: rev.voucherNo, reversalJvId: rev.id, reversalDate: rev.reversalDate }
        : { reversed: false },
    });
  } catch (err) {
    sendRouteError(res, err, "GET APV DETAILS ERROR", "Failed to load APV details"); // D1
  }
});

// Creation itself lives in services/apvCreateService.js (shared with the
// RFP -> APV conversion); this route keeps its transaction, company
// resolution, response and error handling.
app.post("/api/apv", authenticateToken, authorizePermission("TRANSACTIONS.APV", "CREATE"), async (req, res) => {
  const conn = await pool.getConnection();

  try {
    await conn.beginTransaction();

    const apv = await createApvRecord(conn, {
      user: req.user,
      body: req.body,
      resolveCompanyId: () => CurrencyService.resolveCompanyIdForWrite(req.user, req.body.currency?.companyId),
    });

    await conn.commit();

    res.json({
      success: true,
      message: "APV saved successfully",
      id: apv.id,
    });
  } catch (err) {
    await conn.rollback();
    console.error("CREATE APV ERROR:", err);

    if (handleVoucherDupError(err, res)) return;

    res.status(err.statusCode || 500).json({ message: err.message || "Failed to save APV", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  } finally {
    conn.release();
  }
});

app.put("/api/apv/:id", authenticateToken, authorizePermission("TRANSACTIONS.APV", "EDIT"), async (req, res) => {
  const conn = await pool.getConnection();

  try {
    const { id } = req.params;

    const {
      voucherNo,
      supplierId,
      supplierName,
      transactionDate,
      dueDate,
      referenceNo,
      description,
      remarks,
      totalDebit,
      totalCredit,
      status,
      lines,
      atcCode,
      taxWithheldAmount,
      payeeTin,
      currency,
    } = req.body;

    await conn.beginTransaction();

    const finalStatus = status || "DRAFT";
    assertWriteStatus(finalStatus); // Phase 7K
    const foreignGross = Number(totalCredit || 0);

    // Recomputed on every explicit edit, same as on create - this is an
    // "edit where allowed" per the corrected-logic policy, not a background
    // bulk correction of historical rows (that's the separate, read-only
    // Phase 4 audit). A transaction nobody opens/re-saves is never touched.
    const ewt = await resolveApvTaxWithholding(conn, {
      atcCode,
      lines,
      totalCredit: foreignGross,
      clientTaxWithheldAmount: taxWithheldAmount,
    });

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, currency?.companyId);
    await assertVoucherNoUnique(conn, { module: "APV", companyId, voucherNo, excludeId: id });
    // atc_code fetched alongside for Phase 7C.1's existingAtcCode - see the
    // identical comment in PUT /api/invoices/:id above.
    const [ownerRows] = await conn.execute("SELECT company_id, transaction_date, status, atc_code, voucher_no, supplier_name, total_debit, total_credit FROM apv_headers WHERE id = ?", [id]);
    if (!ownerRows.length || ownerRows[0].company_id !== companyId) {
      await conn.rollback();
      return res.status(404).json({ message: "APV not found" });
    }
    // Phase 7A.1: Posted transactions cannot be freely edited.
    if (String(ownerRows[0].status).toUpperCase() === "POSTED") {
      await conn.rollback();
      return res.status(409).json({ message: "Posted transactions cannot be edited.", code: "TRANSACTION_ALREADY_POSTED" });
    }
    // Phase 7K: a Cancelled or Void APV is terminal - not generally editable.
    if (["CANCELLED", "VOID"].includes(String(ownerRows[0].status).toUpperCase())) {
      await conn.rollback();
      return res.status(409).json({ message: `This APV is ${ownerRows[0].status} and cannot be edited.`, code: "TRANSACTION_NOT_EDITABLE" });
    }
    const existingDateISO = AccountingPeriodService.toDateOnly(ownerRows[0].transaction_date);
    await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate: existingDateISO, operation: "EDIT", user: req.user }, conn);
    if (transactionDate && transactionDate !== existingDateISO) {
      await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate, operation: "EDIT", user: req.user }, conn);
    }
    assertRequiredTransactionLines(lines);
    // Phase 5B.1B: same tax-line rule as create; lines this APV already has are
    // carried through unchanged (recurring / pre-tax-entry Drafts keep posting).
    await assertApvTaxLines(conn, { lines, apvId: Number(id) });
    const currencyResult = await TransactionCurrencyService.resolveTransactionCurrency({
      user: req.user, companyId, transactionType: "APV", transactionId: Number(id), currencyPayload: currency,
      lines, grossAmount: foreignGross, vatKeyword: "input vat", taxWithheldAmount: ewt.taxWithheldAmount,
      isPosting: String(finalStatus).toUpperCase() === "POSTED",
    });

    // Phase 7C.1: see the identical comment in POST /api/invoices above.
    const reconciledEwt = TaxEntryService.reconcileEwtTaxEntry({
      ewt, lines: currencyResult.lines, existingAtcCode: ownerRows[0].atc_code, expectedSide: "credit", moduleLabel: "APV",
    });

    // P1: the APV party must be a SUPPLIER of this company (server-enforced, Drafts included).
    await TransactionPartyService.resolveTransactionParty(conn, { module: "APV", companyId, partyId: supplierId, existing: { table: "apv_headers", column: "supplier_id", id } });
    await TxBranch.enforceUpdate(conn, req.user, { table: "apv_headers", id, companyId, body: req.body, partyIds: [supplierId], status: req.body?.status }); // Phase C-1
    const postingGate = await PostingControl.beginEdit(conn, { module: "APV", id: req.params.id, user: req.user, finalStatus });
    await conn.execute(
      `UPDATE apv_headers SET
        voucher_no = ?,
        supplier_id = ?,
        supplier_name = ?,
        transaction_date = ?,
        due_date = CASE WHEN ? THEN due_date ELSE ? END,
        reference_no = ?,
        description = ?,
        remarks = ?,
        total_debit = ?,
        total_credit = ?,
        status = ?,
        atc_code = ?,
        tax_type = ?,
        tax_rate = ?,
        tax_withheld_amount = ?,
        taxable_base = ?,
        payee_tin = ?,
        currency_id = ?
      WHERE id = ? AND company_id = ?`,
      [
        normalizeVoucherNo(voucherNo),
        supplierId || null,
        supplierName || "",
        transactionDate || null,
        // A request that does not send dueDate keeps the stored due date
        // (AP aging reads it); only an explicit value replaces it.
        dueDate === undefined ? 1 : 0,
        dueDate || null,
        referenceNo || "",
        description || "",
        remarks || "",
        currencyResult.baseTotalDebit,
        currencyResult.baseTotalCredit,
        finalStatus,
        ewt.atcCode,
        ewt.taxType,
        ewt.taxRate,
        ewt.atcCode ? currencyResult.baseTotals.baseEwt : null,
        ewt.atcCode ? currencyResult.baseTotals.baseSubtotal : null,
        payeeTin || null,
        currencyResult.currencyId,
        id,
        companyId,
      ]
    );

    await conn.execute("DELETE FROM apv_lines WHERE apv_id = ?", [id]);

    const taxEntriesToSave = [];

    for (const line of currencyResult.lines) {
      if (line.taxEntry && line.taxEntry.entryType === "INPUT_VAT") {
        TaxEntryService.validateVatTaxEntry(line.taxEntry, line.foreignDebit || line.foreignCredit);
      }

      const [lineResult] = await conn.execute(
        `INSERT INTO apv_lines (
          apv_id,
          account_id,
          account_code,
          account_title,
          particulars,
          debit,
          credit,
          gen_ref,
          gen_name,
          foreign_debit,
          foreign_credit
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          line.accountId || null,
          line.accountCode || "",
          line.accountTitle || "",
          line.particulars || "",
          line.baseDebit,
          line.baseCredit,
          line.genRef || "",
          line.genName || "",
          line.foreignDebit,
          line.foreignCredit,
        ]
      );

      if (reconciledEwt && line === reconciledEwt.lineRef) {
        // Phase 7C.1: the EWT line's saved metadata comes from the
        // RECONCILED (backend-authoritative) entry, never the client's raw
        // taxEntry - see reconcileEwtTaxEntry()'s own comment for why this
        // is what guarantees header/structured-entry/journal-line
        // agreement by construction.
        taxEntriesToSave.push({
          ...reconciledEwt.entry,
          lineId: lineResult.insertId,
          accountId: line.accountId || null,
        });
      } else if (line.taxEntry) {
        // Phase 7C bug fix (caught via Playwright, see the completion
        // report's "bugs discovered/fixed" item): a RELOADED taxEntry
        // already carries its OWN lineId/accountId fields (from
        // loadTaxEntries()'s own SELECT aliases) - spreading it AFTER
        // these two let that stale, previous-save lineId silently
        // clobber the line that was just actually inserted THIS save.
        // The structural fields (lineId/accountId) must always win over
        // whatever the client echoed back; only the content fields
        // (party/amounts/etc.) come from the client's taxEntry.
        taxEntriesToSave.push({
          ...line.taxEntry,
          lineId: lineResult.insertId,
          accountId: line.accountId || null,
        });
      }
    }

    await TaxEntryService.saveTaxEntries(conn, {
      companyId, transactionType: "APV", transactionId: Number(id),
      entries: taxEntriesToSave, userId: req.user.id,
    });

    await TransactionCurrencyService.saveSnapshot(conn, {
      companyId, transactionType: "APV", transactionId: Number(id),
      currencyId: currencyResult.currencyId, currencyCode: currencyResult.currencyCode,
      baseCurrencyId: currencyResult.baseCurrencyId, baseCurrencyCode: currencyResult.baseCurrencyCode,
      rateInfo: currencyResult.rateInfo, foreignTotals: currencyResult.foreignTotals, baseTotals: currencyResult.baseTotals,
      userId: req.user.id, lockNow: String(finalStatus).toUpperCase() === "POSTED",
    });

    await updateApvPaymentStatus(conn, id);

    // module/entityType: "TRANSACTIONS"/"APV" - matches APV's own existing
    // Cancel/Void/Reverse/Delete/Create audit events, keeping APV's whole
    // audit trail under one consistent module value.
    await logAudit(conn, {
      module: "TRANSACTIONS",
      entityType: "APV",
      entityId: Number(id),
      companyId,
      // Phase 4C: the request that moves the Draft to Posted is recorded as
      // POST (one event - this one); every other save stays EDIT. Decided by
      // the posting gate under the row lock; if the post is then refused
      // (postingGate.finish) this row rolls back with the transaction.
      action: postingGate.isPosting ? "POST" : "EDIT",
      description: `APV ${normalizeVoucherNo(voucherNo)} ${postingGate.isPosting ? "posted" : "edited"}`,
      beforeData: {
        voucherNo: ownerRows[0].voucher_no,
        supplierName: ownerRows[0].supplier_name,
        transactionDate: existingDateISO,
        status: ownerRows[0].status,
        totalDebit: ownerRows[0].total_debit,
        totalCredit: ownerRows[0].total_credit,
      },
      afterData: {
        voucherNo: normalizeVoucherNo(voucherNo),
        supplierName,
        transactionDate: transactionDate || existingDateISO,
        status: finalStatus,
        totalDebit: currencyResult.baseTotalDebit,
        totalCredit: currencyResult.baseTotalCredit,
        currencyCode: currencyResult.currencyCode,
      },
      user: req.user,
    });

    await postingGate.finish(conn);
    await conn.commit();

    res.json({
      success: true,
      message: "APV updated successfully",
    });
  } catch (err) {
    await conn.rollback();
    console.error("UPDATE APV ERROR:", err);

    if (handleVoucherDupError(err, res)) return;

    res.status(err.statusCode || 500).json({ message: err.message || "Failed to update APV", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  } finally {
    conn.release();
  }
});

app.delete("/api/apv/:id", authenticateToken, authorizePermission("TRANSACTIONS.APV", "DELETE"), async (req, res) => {
  const conn = await pool.getConnection();

  try {
    const { id } = req.params;
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId || req.body?.companyId);

    await conn.beginTransaction();

    // FOR UPDATE: locks this APV's own row for the life of the
    // transaction, so a concurrent applyApvPayment() call (which takes the
    // SAME FOR UPDATE lock on this row before inserting its
    // transaction_applications row) is forced to serialize against this
    // delete rather than racing past the active-application guard below.
    const [ownerRows] = await conn.execute("SELECT company_id, transaction_date, status, voucher_no, supplier_name FROM apv_headers WHERE id = ? FOR UPDATE", [id]);
    if (!ownerRows.length || ownerRows[0].company_id !== companyId) {
      await conn.rollback();
      return res.status(404).json({ message: "APV not found" });
    }
    // Phase 7A.1: Posted transactions cannot be deleted.
    if (String(ownerRows[0].status).toUpperCase() === "POSTED") {
      await conn.rollback();
      return res.status(409).json({ message: "Posted transactions cannot be deleted.", code: "TRANSACTION_ALREADY_POSTED" });
    }
    // Phase 7K: physical delete is Draft-only. A Cancelled or Void APV is a
    // retained accounting record (audit trail + its own tax/EWT snapshots) -
    // it must never be physically removed via this legacy route, even though
    // the normal toolbar no longer exposes Delete for APV at all.
    if (["CANCELLED", "VOID"].includes(String(ownerRows[0].status).toUpperCase())) {
      await conn.rollback();
      return res.status(409).json({ message: `A ${ownerRows[0].status} APV cannot be deleted.`, code: "TRANSACTION_NOT_EDITABLE" });
    }
    const delDateISO = AccountingPeriodService.toDateOnly(ownerRows[0].transaction_date);
    await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate: delDateISO, operation: "DELETE", user: req.user }, conn);

    // Payment-application integrity guard: same rationale as the identical
    // guard in DELETE /api/invoices/:id above - a transaction_applications
    // row is "active" simply by existing. Reusing the existing
    // APV_HAS_ACTIVE_PAYMENTS code (already used by POST /api/apv/:id/void
    // for the equivalent "an active CV still settles this APV" case) rather
    // than inventing a new one for a conceptually identical situation.
    const [[activeApp]] = await conn.execute(
      "SELECT COUNT(*) AS n FROM transaction_applications WHERE source_type = 'APV' AND source_id = ?",
      [id]
    );
    if (Number(activeApp.n) > 0) {
      await conn.rollback();
      return res.status(409).json({
        message: "This APV has one or more active payment applications and cannot be deleted.",
        code: "APV_HAS_ACTIVE_PAYMENTS",
      });
    }

    await conn.execute(
      `DELETE FROM transaction_applications
       WHERE source_type = 'APV'
         AND source_id = ?`,
      [id]
    );

    await conn.execute("DELETE FROM apv_headers WHERE id = ? AND company_id = ?", [id, companyId]);

    // module/entityType: "TRANSACTIONS"/"APV" - matches APV's own existing
    // Cancel/Void/Reverse audit events (see below in this file) rather than
    // the JV/Petty-Cash-style short module code, so APV's own audit trail
    // stays under one consistent module value instead of fragmenting across
    // "TRANSACTIONS" (cancel/void/reverse) and "APV" (delete).
    await logAudit(conn, {
      module: "TRANSACTIONS",
      entityType: "APV",
      entityId: Number(id),
      companyId,
      action: "DELETE",
      description: `APV ${ownerRows[0].voucher_no} deleted`,
      beforeData: {
        voucherNo: ownerRows[0].voucher_no,
        supplierName: ownerRows[0].supplier_name,
        status: ownerRows[0].status,
        transactionDate: delDateISO,
      },
      user: req.user,
    });

    await conn.commit();

    res.json({
      success: true,
      message: "APV deleted successfully",
    });
  } catch (err) {
    await conn.rollback();
    console.error("DELETE APV ERROR:", err);
    res.status(err.statusCode || 500).json({ message: err.statusCode ? err.message : "Failed to delete APV", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  } finally {
    conn.release();
  }
});

// Phase 7K: for a Posted Void, the ORIGINAL transaction's accounting period
// must allow a VOID. A CLOSED period is never reopened here - the caller is
// told a reversal is required instead (that is a later subphase). SOFT_CLOSED
// keeps its existing authorized-user behaviour.
async function assertVoidPeriodOrReversalRequired(conn, { companyId, transactionDate, user }) {
  try {
    await AccountingPeriodService.assertPeriodOpen(
      { companyId, transactionDate, operation: "VOID", user },
      conn
    );
  } catch (err) {
    if (err && err.code === "ACCOUNTING_PERIOD_CLOSED") {
      throw new HttpError(
        409,
        "The original accounting period is closed. Void-in-place is not allowed; a reversal transaction is required.",
        "REVERSAL_REQUIRED"
      );
    }
    throw err;
  }
}

// POST /api/apv/:id/cancel  - Draft APV -> Cancelled. Retains header, lines,
// INPUT_VAT/EWT structured rows, currency snapshot and voucher number.
// Draft cancellation has no recognized ledger effect, so it is allowed
// regardless of the original period's lock state (approved Phase 7K policy).
app.post("/api/apv/:id/cancel", authenticateToken, authorizePermission("TRANSACTIONS.APV", "DELETE"), async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const { id } = req.params;
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId || req.body?.companyId);
    const reason = assertReason(req.body?.reason);

    await conn.beginTransaction();
    const [rows] = await conn.execute(
      "SELECT company_id, status, voucher_no FROM apv_headers WHERE id = ? FOR UPDATE",
      [id]
    );
    if (!rows.length || rows[0].company_id !== companyId) {
      await conn.rollback();
      return res.status(404).json({ message: "APV not found" });
    }
    const prev = String(rows[0].status || "");
    const prevUp = prev.toUpperCase();
    if (prevUp === "CANCELLED") {
      await conn.rollback();
      return res.status(409).json({ message: "This APV is already cancelled.", code: "TRANSACTION_ALREADY_CANCELLED" });
    }
    if (prevUp === "VOID") {
      await conn.rollback();
      return res.status(409).json({ message: "A voided APV cannot be cancelled.", code: "TRANSACTION_NOT_EDITABLE" });
    }
    if (prevUp === "POSTED") {
      await conn.rollback();
      return res.status(409).json({ message: "A posted APV cannot be cancelled. Use Void instead.", code: "TRANSACTION_ALREADY_POSTED" });
    }

    await conn.execute("UPDATE apv_headers SET status = ? WHERE id = ? AND company_id = ?", [CANCELLED, id, companyId]);
    await logAudit(conn, {
      module: "TRANSACTIONS", entityType: "APV", entityId: Number(id), companyId, action: "CANCEL",
      description: `Cancelled APV ${rows[0].voucher_no || id}. Reason: ${reason}`.slice(0, 500),
      beforeData: { status: prev }, afterData: { status: CANCELLED, reason },
      user: { ...req.user, ...requestMeta(req) },
    });
    await conn.commit();
    res.json({ success: true, id: Number(id), status: CANCELLED });
  } catch (err) {
    await conn.rollback();
    console.error("CANCEL APV ERROR:", err);
    res.status(err.statusCode || 500).json({ message: err.statusCode ? err.message : "Failed to cancel APV", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  } finally {
    conn.release();
  }
});

// POST /api/apv/:id/void  - Posted APV -> Void. Retains everything; ledger
// reports stop recognizing it because recognition is POSTED-only. Blocked
// if an active (non-void, non-cancelled) CV still settles this APV.
app.post("/api/apv/:id/void", authenticateToken, authorizePermission("TRANSACTIONS.APV", "VOID"), async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const { id } = req.params;
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId || req.body?.companyId);
    const reason = assertReason(req.body?.reason);

    await conn.beginTransaction();
    // Phase 4D: claim the document without queueing (concurrent Void / Reverse -> 409 TRANSACTION_BUSY)
    const rows = await ReversalGuard.lockDocumentForChange(conn, "SELECT company_id, status, voucher_no, transaction_date FROM apv_headers WHERE id = ?", [id], "APV");
    if (!rows.length || rows[0].company_id !== companyId) {
      await conn.rollback();
      return res.status(404).json({ message: "APV not found" });
    }
    const prev = String(rows[0].status || "");
    const prevUp = prev.toUpperCase();
    if (prevUp === "VOID") {
      await conn.rollback();
      return res.status(409).json({ message: "This APV is already void.", code: "TRANSACTION_ALREADY_VOIDED" });
    }
    if (prevUp === "CANCELLED") {
      await conn.rollback();
      return res.status(409).json({ message: "A cancelled APV cannot be voided.", code: "TRANSACTION_NOT_EDITABLE" });
    }
    if (prevUp !== "POSTED") {
      await conn.rollback();
      return res.status(409).json({ message: "Only a Posted APV can be voided. Cancel the Draft instead.", code: "TRANSACTION_NOT_POSTED" });
    }
    await PostingControl.assertCanReverse(conn, { module: "APV", id, user: req.user }); // Maker-Checker R1
    // Phase 4D: a reversed APV stays Posted - voiding it too would remove its effect twice.
    await ReversalGuard.assertNotReversed(conn, { module: "APV", companyId, id });

    // APV settlement protection - do NOT cascade-void the CV.
    const [[appRow]] = await conn.execute(
      `SELECT COUNT(*) AS n
         FROM transaction_applications ta
         JOIN cv_headers c ON c.id = ta.applied_id
        WHERE ta.applied_type = 'CV' AND ta.source_type = 'APV' AND ta.source_id = ?
          -- Phase 4F.2B (Commit B): only a POSTED CV settles an APV; a Draft CV that
          -- references it fails cleanly when posted (APV_NOT_PAYABLE) instead of blocking this.
          AND UPPER(c.status) = 'POSTED'`,
      [id]
    );
    if (Number(appRow.n) > 0) {
      await conn.rollback();
      return res.status(409).json({
        message: "This APV is settled by one or more active Check Vouchers. Void those Check Vouchers first.",
        code: "APV_HAS_ACTIVE_PAYMENTS",
      });
    }

    const dateISO = AccountingPeriodService.toDateOnly(rows[0].transaction_date);
    await assertVoidPeriodOrReversalRequired(conn, { companyId, transactionDate: dateISO, user: req.user });
    // Phase 4D: never change a finalized bank reconciliation (an APV line on a bank GL account)
    await ReversalGuard.assertBankReconciliationAllows(conn, { module: "APV", companyId, id: Number(id), operation: "VOID", effectiveDate: dateISO });

    await conn.execute("UPDATE apv_headers SET status = ? WHERE id = ? AND company_id = ?", [VOID, id, companyId]);
    await logAudit(conn, {
      module: "TRANSACTIONS", entityType: "APV", entityId: Number(id), companyId, action: "VOID",
      description: `Voided APV ${rows[0].voucher_no || id}. Reason: ${reason}`.slice(0, 500),
      beforeData: { status: prev }, afterData: { status: VOID, reason },
      user: { ...req.user, ...requestMeta(req) },
    });
    await conn.commit();
    res.json({ success: true, id: Number(id), status: VOID });
  } catch (err) {
    await conn.rollback();
    console.error("VOID APV ERROR:", err);
    res.status(err.statusCode || 500).json({ message: err.statusCode ? err.message : "Failed to void APV", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  } finally {
    conn.release();
  }
});

// Phase 7K.1: build a Posted reversing JV for an already-loaded Posted
// APV/CV. Original stays Posted; swapped debit/credit net it to zero in
// every POSTED-only ledger report. Copies the original FX rate context
// (no re-resolution). INPUT_VAT structured rows (APV only) are mirrored
// with negated amounts and the SAME vat_code/treatment/entry_mode. EWT is
// handled by report exclusion, not negative rows. Caller owns the txn.
// Phase 4E: also JV / PCV originals (same model: separate Posted JV, original
// untouched). Their currency snapshots are stored as "JV" / "PETTY_CASH".
const REVERSAL_ORIGINAL = {
  APV: { lineTable: "apv_lines", fkCol: "apv_id", snapshotType: "APV", taxType: "APV" },
  CV: { lineTable: "cv_lines", fkCol: "cv_id", snapshotType: "CV", taxType: null },
  JV: { lineTable: "jv_lines", fkCol: "jv_id", snapshotType: "JV", taxType: "JV" },
  PCV: { lineTable: "petty_cash_lines", fkCol: "petty_cash_id", snapshotType: "PETTY_CASH", taxType: "PETTY_CASH" },
  // Phase 4F: a memo's snapshot / tax type is per memo_type (MEMO_DEBIT /
  // MEMO_CREDIT) - passed by the caller as docType.
  MEMO: { lineTable: "memo_lines", fkCol: "memo_id", snapshotType: null, taxType: null },
};
// Structured tax rows a reversal can mirror with negated amounts (EWT stays
// report-excluded, never a negative row - Phase 7K.1 spec section 17).
const MIRRORABLE_TAX_ENTRY_TYPES = new Set(["INPUT_VAT", "OUTPUT_VAT"]);
// docType (Phase 4F, memos): the document's own transaction type for its
// currency snapshot / tax rows (MEMO_DEBIT / MEMO_CREDIT); voucherModule: the
// short code in the reversal voucher number and label (DM / CM - Debit and
// Credit Memo numbers are unique only per memo type).
async function performReversal(conn, { module, companyId, original, reason, user, reversalDate, docType = null, voucherModule = null }) {
  const cfg = REVERSAL_ORIGINAL[module];
  if (!cfg) throw new HttpError(500, `Unknown reversal module "${module}".`);
  const { lineTable, fkCol } = cfg;
  const sourceModule = REVERSAL_SOURCE_MODULE[module];
  const code = voucherModule || module;
  const label = `Reversal of ${code} ${original.voucher_no}`;
  const snapshotType = docType || cfg.snapshotType;
  const taxType = docType || cfg.taxType;

  const [origLines] = await conn.execute(
    `SELECT id, account_id, account_code, account_title, particulars, gen_ref, gen_name,
            debit, credit, foreign_debit, foreign_credit
       FROM ${lineTable} WHERE ${fkCol} = ? ORDER BY id ASC`,
    [original.id]
  );

  // Phase 7I: the reversal JV must satisfy the zero-line guard exactly like
  // a real JV. Swapped originals are non-zero and balanced.
  // allowNegative: a reversal mirrors stored history exactly, even a legacy
  // line recorded before the negative-amount guard existed.
  assertRequiredTransactionLines(
    origLines.map((ol) => ({ debit: Number(ol.credit) || 0, credit: Number(ol.debit) || 0 })),
    { allowNegative: true }
  );

  const snapshot = await TransactionCurrencyService.getSnapshot(snapshotType, original.id);
  let taxEntries = [];
  if (module === "APV") {
    taxEntries = (await TaxEntryService.loadTaxEntries("APV", original.id)).filter((e) => e.entryType === "INPUT_VAT");
  } else if (taxType) {
    // Phase 4E: no JV / PCV route writes structured tax rows today; if one
    // exists anyway it is mirrored (VAT) - or the reversal is refused rather
    // than silently leaving a tax row without its opposite.
    taxEntries = await TaxEntryService.loadTaxEntries(taxType, original.id);
    const unsupported = taxEntries.find((e) => !MIRRORABLE_TAX_ENTRY_TYPES.has(e.entryType));
    if (unsupported) {
      throw new HttpError(409, `This ${module} carries a ${unsupported.entryType} tax entry that a reversal cannot mirror. Contact an administrator.`, "TAX_ENTRY_REVERSAL_UNSUPPORTED");
    }
  }

  const revVoucherNo = reversalVoucherNo(code, original.voucher_no);
  await assertVoucherNoUnique(conn, { module: "JV", companyId, voucherNo: revVoucherNo });

  const [hdr] = await conn.execute(
    `INSERT INTO jv_headers
       (company_id, voucher_no, transaction_date, reference_no, prepared_for, description, remarks,
        total_debit, total_credit, status, source_module, source_reference_id, created_by, posted_by, posted_at, currency_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'Posted', ?, ?, ?, ?, NOW(), ?)`,
    [
      companyId, revVoucherNo, reversalDate, original.voucher_no,
      original.party_name || null,
      `${label} posted ${AccountingPeriodService.toDateOnly(original.transaction_date)}. Reason: ${reason}`,
      `Reason: ${reason}`,
      Number(original.total_credit) || 0, Number(original.total_debit) || 0,
      sourceModule, original.id, user.id, user.id, original.currency_id || null,
    ]
  );
  const reversalJvId = hdr.insertId;
  // Multi-Branch Foundation: the reversal JV inherits the original's branch;
  // a user outside that branch is refused (rolls the whole reversal back).
  await ReversalBranchService.applyOriginalBranch(conn, { module, originalId: original.id, reversalJvId, companyId, user });

  const lineIdMap = new Map();
  for (const ol of origLines) {
    const rl = buildReversalLine(ol, label);
    const [lr] = await conn.execute(
      `INSERT INTO jv_lines (jv_id, account_id, account_code, account_title, particulars, gen_ref, gen_name,
                             debit, credit, foreign_debit, foreign_credit)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [reversalJvId, rl.accountId, rl.accountCode, rl.accountTitle, rl.particulars, rl.genRef, rl.genName,
       rl.debit, rl.credit, rl.foreignDebit, rl.foreignCredit]
    );
    lineIdMap.set(ol.id, lr.insertId);
  }

  if (snapshot) {
    await TransactionCurrencyService.saveSnapshot(conn, {
      companyId, transactionType: "JV", transactionId: reversalJvId,
      currencyId: snapshot.currencyId, currencyCode: snapshot.currencyCode,
      baseCurrencyId: snapshot.baseCurrencyId, baseCurrencyCode: snapshot.baseCurrencyCode,
      rateInfo: {
        exchangeRate: snapshot.exchangeRate, rateDate: snapshot.rateDate,
        rateSource: snapshot.rateSource || "REVERSAL_COPY", rateBasis: snapshot.rateBasis,
        rateStatus: snapshot.rateStatus, rateRetrievedAt: snapshot.rateRetrievedAt,
        rateIngestionMethod: snapshot.rateIngestionMethod, systemRate: snapshot.systemRate,
        overrideRate: snapshot.overrideRate, overrideReason: snapshot.overrideReason,
        overrideBy: snapshot.overrideBy, overrideAt: snapshot.overrideAt,
      },
      foreignTotals: {
        foreignSubtotal: snapshot.foreignSubtotal, foreignTax: snapshot.foreignTax,
        foreignEwt: snapshot.foreignEwt, foreignTotal: snapshot.foreignTotal,
      },
      baseTotals: {
        baseSubtotal: snapshot.baseSubtotal, baseTax: snapshot.baseTax,
        baseEwt: snapshot.baseEwt, baseTotal: snapshot.baseTotal,
      },
      userId: user.id, lockNow: true,
    });
  }

  if (taxEntries.length) {
    const entries = [];
    for (const te of taxEntries) {
      const revLineId = lineIdMap.get(te.lineId);
      if (!revLineId) continue;
      entries.push(buildReversalTaxEntry(te, revLineId));
    }
    if (entries.length) {
      await TaxEntryService.saveTaxEntries(conn, {
        companyId, transactionType: "JV", transactionId: reversalJvId, entries, userId: user.id,
      });
    }
  }

  return { reversalJvId, reversalVoucherNo: revVoucherNo, reversedLines: origLines.length, reversedTaxRows: taxEntries.length };
}

// POST /api/apv/:id/reverse - closed-period Posted APV -> a Posted reversing
// JV dated today. Original APV stays Posted. Requires TRANSACTIONS.APV/VOID.
app.post("/api/apv/:id/reverse", authenticateToken, authorizePermission("TRANSACTIONS.APV", "VOID"), async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const { id } = req.params;
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId || req.body?.companyId);
    const reason = assertReason(req.body?.reason);

    await conn.beginTransaction();
    // Phase 4D: claim the document without queueing (concurrent Void / Reverse -> 409 TRANSACTION_BUSY)
    const rows = await ReversalGuard.lockDocumentForChange(conn, "SELECT id, company_id, status, voucher_no, transaction_date, supplier_name AS party_name, currency_id, total_debit, total_credit FROM apv_headers WHERE id = ?", [id], "APV");
    if (!rows.length || rows[0].company_id !== companyId) {
      await conn.rollback();
      return res.status(404).json({ message: "APV not found" });
    }
    const original = rows[0];
    const prevUp = String(original.status || "").toUpperCase();
    if (prevUp === "VOID" || prevUp === "CANCELLED") {
      await conn.rollback();
      return res.status(409).json({ message: `A ${original.status} APV cannot be reversed.`, code: "TRANSACTION_NOT_EDITABLE" });
    }
    if (prevUp !== "POSTED") {
      await conn.rollback();
      return res.status(409).json({ message: "Only a Posted APV can be reversed.", code: "TRANSACTION_NOT_POSTED" });
    }
    await PostingControl.assertCanReverse(conn, { module: "APV", id, user: req.user }); // Maker-Checker R1
    const existing = await findPostedReversalJv(conn, { companyId, module: "APV", originalId: Number(id) });
    if (existing) {
      await conn.rollback();
      return res.status(409).json({
        message: `This APV was already reversed by ${existing.voucherNo}.`,
        code: "TRANSACTION_ALREADY_REVERSED", reversalJvId: existing.id, reversalVoucher: existing.voucherNo,
      });
    }

    const [[appRow]] = await conn.execute(
      `SELECT COUNT(*) AS n FROM transaction_applications ta
         JOIN cv_headers c ON c.id = ta.applied_id
        WHERE ta.applied_type = 'CV' AND ta.source_type = 'APV' AND ta.source_id = ?
          -- Phase 4F.2B (Commit B): only a POSTED CV settles an APV; a Draft CV that
          -- references it fails cleanly when posted (APV_NOT_PAYABLE) instead of blocking this.
          AND UPPER(c.status) = 'POSTED'`,
      [id]
    );
    if (Number(appRow.n) > 0) {
      await conn.rollback();
      return res.status(409).json({
        message: "This APV is settled by one or more active Check Vouchers. Reverse or void those Check Vouchers first.",
        code: "APV_HAS_ACTIVE_PAYMENTS",
      });
    }

    const reversalDate = AccountingPeriodService.toDateOnly(new Date());
    await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate: reversalDate, operation: "REVERSE", user: req.user }, conn);
    // Phase 4D: the reversing JV must not land inside a finalized bank reconciliation
    await ReversalGuard.assertBankReconciliationAllows(conn, { module: "APV", companyId, id: Number(id), operation: "REVERSE", effectiveDate: reversalDate });

    const result = await performReversal(conn, { module: "APV", companyId, original, reason, user: req.user, reversalDate });

    await logAudit(conn, {
      module: "TRANSACTIONS", entityType: "APV", entityId: Number(id), companyId, action: "REVERSE",
      description: `Reversed APV ${original.voucher_no} via JV ${result.reversalVoucherNo} dated ${reversalDate}. Reason: ${reason}`.slice(0, 500),
      beforeData: { status: "Posted" },
      afterData: { status: "Posted", reversalJvId: result.reversalJvId, reversalVoucher: result.reversalVoucherNo, reversalDate, reason },
      user: { ...req.user, ...requestMeta(req) },
    });
    await conn.commit();
    res.json({ success: true, id: Number(id), status: "Posted", reversalJvId: result.reversalJvId, reversalVoucher: result.reversalVoucherNo, reversalDate });
  } catch (err) {
    await conn.rollback();
    console.error("REVERSE APV ERROR:", err);
    if (handleVoucherDupError(err, res)) return;
    res.status(err.statusCode || 500).json({ message: err.statusCode ? err.message : "Failed to reverse APV", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  } finally {
    conn.release();
  }
});

// ===================== PURCHASE ORDER API =====================

app.get("/api/purchase-orders", authenticateToken, authorizePermission("TRANSACTIONS.PURCHASE_ORDER", "VIEW"), async (req, res) => {
  try {
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);
    const [rows] = await pool.execute(`
      SELECT purchase_order_headers.branch_id AS branchId,         purchase_order_headers.id AS id,
        voucher_no AS voucherNo,
        supplier_id AS supplierId,
        supplier_name AS supplierName,
        DATE_FORMAT(transaction_date, '%Y-%m-%d') AS transactionDate,
        reference_no AS referenceNo,
        description,
        remarks,
        total_debit AS totalDebit,
        total_credit AS totalCredit,
        status,
        purchase_order_headers.currency_id AS currencyId,
        cur.currency_code AS currencyCode,
        cur.currency_symbol AS currencySymbol,
        snap.foreign_total AS foreignTotal,
        purchase_order_headers.created_at AS createdAt,
        purchase_order_headers.updated_at AS updatedAt
      FROM purchase_order_headers
      LEFT JOIN currencies cur ON cur.id = purchase_order_headers.currency_id
      LEFT JOIN transaction_currency_snapshots snap ON snap.transaction_type = 'PO' AND snap.transaction_id = purchase_order_headers.id
      WHERE purchase_order_headers.company_id = ? AND ${await TxBranch.visibleSql(req.user, companyId, "purchase_order_headers")}
      ORDER BY purchase_order_headers.id DESC
    `, [companyId]);

    res.json(rows);
  } catch (err) {
    console.error("GET PURCHASE ORDER ERROR:", err);
    res.status(500).json({ message: "Failed to load Purchase Order records" });
  }
});

app.get("/api/purchase-orders/open", authenticateToken, authorizePermission("TRANSACTIONS.PURCHASE_ORDER", "VIEW"), async (req, res) => {
  try {
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);
    const { supplierId, supplierName } = req.query;

    const params = [companyId];
    let filter = "";

    if (supplierId) {
      filter = " AND supplier_id = ? ";
      params.push(supplierId);
    } else if (supplierName) {
      filter = " AND TRIM(LOWER(supplier_name)) = TRIM(LOWER(?)) ";
      params.push(supplierName);
    }

    const [rows] = await pool.execute(
      `
      SELECT
        id,
        voucher_no AS voucherNo,
        supplier_id AS supplierId,
        supplier_name AS supplierName,
        DATE_FORMAT(transaction_date, '%Y-%m-%d') AS transactionDate,
        reference_no AS referenceNo,
        description,
        total_debit AS totalDebit,
        total_credit AS totalCredit,
        status
      FROM purchase_order_headers
      WHERE status = 'Open'
        AND company_id = ?
        AND ${await TxBranch.visibleSql(req.user, companyId, "purchase_order_headers")}
        ${filter}
      ORDER BY id DESC
      `,
      params
    );

    res.json(rows);
  } catch (err) {
    console.error("GET OPEN PURCHASE ORDERS ERROR:", err);
    res.status(500).json({ message: "Failed to load open Purchase Orders" });
  }
});

app.get("/api/purchase-orders/:id", authenticateToken, authorizePermission("TRANSACTIONS.PURCHASE_ORDER", "VIEW"), async (req, res) => {
  try {
    const { id } = req.params;
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const [headers] = await pool.execute(
      `SELECT purchase_order_headers.branch_id AS branchId,         id,
        voucher_no AS voucherNo,
        supplier_id AS supplierId,
        supplier_name AS supplierName,
        DATE_FORMAT(transaction_date, '%Y-%m-%d') AS transactionDate,
        reference_no AS referenceNo,
        description,
        remarks,
        total_debit AS totalDebit,
        total_credit AS totalCredit,
        status,
        atc_code AS atcCode,
        tax_type AS taxType,
        tax_rate AS taxRate,
        tax_withheld_amount AS taxWithheldAmount,
        taxable_base AS taxableBase,
        payee_tin AS payeeTin,
        currency_id AS currencyId,
        created_at AS createdAt,
        updated_at AS updatedAt
      FROM purchase_order_headers
      WHERE id = ? AND company_id = ?`,
      [id, companyId]
    );

    if (headers.length === 0) {
      return res.status(404).json({ message: "Purchase Order not found" });
    }

    const [lines] = await pool.execute(
      `SELECT
        id,
        po_id AS poId,
        account_id AS accountId,
        account_code AS accountCode,
        account_title AS accountTitle,
        particulars,
        debit,
        credit,
        gen_ref AS genRef,
        gen_name AS genName,
        foreign_debit AS foreignDebit,
        foreign_credit AS foreignCredit
      FROM purchase_order_lines
      WHERE po_id = ?
      ORDER BY id ASC`,
      [id]
    );

    const currencySnapshot = await TransactionCurrencyService.getSnapshot("PO", id);

    res.json({
      ...headers[0],
      lines,
      currency: currencySnapshot,
    });
  } catch (err) {
    console.error("GET PURCHASE ORDER DETAILS ERROR:", err);
    res.status(500).json({ message: "Failed to load Purchase Order details" });
  }
});

app.post("/api/purchase-orders", authenticateToken, authorizePermission("TRANSACTIONS.PURCHASE_ORDER", "CREATE"), async (req, res) => {
  const conn = await pool.getConnection();

  try {
    const {
      voucherNo,
      supplierId,
      supplierName,
      transactionDate,
      referenceNo,
      description,
      remarks,
      totalCredit,
      status,
      lines,
      atcCode,
      taxWithheldAmount,
      payeeTin,
      currency,
    } = req.body;

    const finalStatus = status === "Draft" ? "Draft" : "Open";
    PostingControl.assertDraftOnCreate("PO", finalStatus);
    // PO never posts to GL (confirmed non-GL - absent from every ledger/
    // trial-balance union). Its own commitment boundary is Draft -> Open,
    // the PO equivalent of Invoice/APV's Draft -> Posted, so the currency
    // locks there instead of on a "Posted" status that PO doesn't have.
    const isPosting = finalStatus === "Open";
    const foreignGross = Number(totalCredit || 0);

    const ewt = await resolveTaxWithholding(conn, {
      moduleLabel: "PO",
      atcCode,
      lines,
      totalCredit: foreignGross,
      clientTaxWithheldAmount: taxWithheldAmount,
      vatKeyword: "input vat",
    });

    await conn.beginTransaction();

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, currency?.companyId);
    await assertVoucherNoUnique(conn, { module: "PO", companyId, voucherNo });
    // PO never affects the ledger (see above), so this is a backdating/
    // audit-trail consistency control rather than a ledger-protection one
    // (Checkpoint 5 section 24 - documented decision, not an oversight).
    await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate, operation: "CREATE", user: req.user }, conn);
    assertRequiredTransactionLines(lines);
    const currencyResult = await TransactionCurrencyService.resolveTransactionCurrency({
      user: req.user, companyId, transactionType: "PO", transactionId: null, currencyPayload: currency,
      lines, grossAmount: foreignGross, vatKeyword: "input vat", taxWithheldAmount: ewt.taxWithheldAmount,
      isPosting,
    });

    // P1: the PO party must be a SUPPLIER of this company (server-enforced, Drafts included).
    await TransactionPartyService.resolveTransactionParty(conn, { module: "PO", companyId, partyId: supplierId });
    const txBranchId = await TxBranch.prepareCreate(conn, req.user, { companyId, body: req.body, partyIds: [supplierId] }); // Phase C-1
    const [result] = await conn.execute(
      `INSERT INTO purchase_order_headers (
        company_id,
        voucher_no,
        supplier_id,
        supplier_name,
        transaction_date,
        reference_no,
        description,
        remarks,
        total_debit,
        total_credit,
        status,
        atc_code,
        tax_type,
        tax_rate,
        tax_withheld_amount,
        taxable_base,
        payee_tin,
        currency_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        companyId,
        normalizeVoucherNo(voucherNo),
        supplierId || null,
        supplierName || "",
        transactionDate || null,
        referenceNo || "",
        description || "",
        remarks || "",
        currencyResult.baseTotalDebit,
        currencyResult.baseTotalCredit,
        finalStatus,
        ewt.atcCode,
        ewt.taxType,
        ewt.taxRate,
        ewt.atcCode ? currencyResult.baseTotals.baseEwt : null,
        ewt.atcCode ? currencyResult.baseTotals.baseSubtotal : null,
        payeeTin || null,
        currencyResult.currencyId,
      ]
    );

    const poId = result.insertId;
    await TxBranch.assign(conn, "purchase_order_headers", poId, txBranchId);

    for (const line of currencyResult.lines) {
      await conn.execute(
        `INSERT INTO purchase_order_lines (
          po_id,
          account_id,
          account_code,
          account_title,
          particulars,
          debit,
          credit,
          gen_ref,
          gen_name,
          foreign_debit,
          foreign_credit
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          poId,
          line.accountId || null,
          line.accountCode || "",
          line.accountTitle || "",
          line.particulars || "",
          line.baseDebit,
          line.baseCredit,
          line.genRef || "",
          line.genName || "",
          line.foreignDebit,
          line.foreignCredit,
        ]
      );
    }

    await TransactionCurrencyService.saveSnapshot(conn, {
      companyId, transactionType: "PO", transactionId: poId,
      currencyId: currencyResult.currencyId, currencyCode: currencyResult.currencyCode,
      baseCurrencyId: currencyResult.baseCurrencyId, baseCurrencyCode: currencyResult.baseCurrencyCode,
      rateInfo: currencyResult.rateInfo, foreignTotals: currencyResult.foreignTotals, baseTotals: currencyResult.baseTotals,
      userId: req.user.id, lockNow: isPosting,
    });

    await logAudit(conn, {
      module: "PO",
      entityType: "PO",
      entityId: poId,
      companyId,
      action: "CREATE",
      description: `Purchase Order ${voucherNo} created (${finalStatus})`,
      afterData: {
        voucherNo, supplierName, transactionDate, status: finalStatus,
        totalDebit: currencyResult.baseTotalDebit, totalCredit: currencyResult.baseTotalCredit,
        currencyCode: currencyResult.currencyCode,
      },
      user: req.user,
    });

    await PostingControl.recordCreated(conn, "PO", poId, req.user);
    await conn.commit();

    res.json({
      success: true,
      message: "Purchase Order saved successfully",
      id: poId,
    });
  } catch (err) {
    await conn.rollback();
    console.error("CREATE PURCHASE ORDER ERROR:", err);

    if (handleVoucherDupError(err, res)) return;

    res.status(err.statusCode || 500).json({ message: err.message || "Failed to save Purchase Order", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  } finally {
    conn.release();
  }
});

app.put("/api/purchase-orders/:id", authenticateToken, authorizePermission("TRANSACTIONS.PURCHASE_ORDER", "EDIT"), async (req, res) => {
  const conn = await pool.getConnection();

  try {
    const { id } = req.params;

    const {
      voucherNo,
      supplierId,
      supplierName,
      transactionDate,
      referenceNo,
      description,
      remarks,
      totalCredit,
      status,
      lines,
      atcCode,
      taxWithheldAmount,
      payeeTin,
      currency,
    } = req.body;

    const finalStatus = status || "Open";
    const isPosting = finalStatus !== "Draft";
    const foreignGross = Number(totalCredit || 0);

    const ewt = await resolveTaxWithholding(conn, {
      moduleLabel: "PO",
      atcCode,
      lines,
      totalCredit: foreignGross,
      clientTaxWithheldAmount: taxWithheldAmount,
      vatKeyword: "input vat",
    });

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, currency?.companyId);
    await assertVoucherNoUnique(conn, { module: "PO", companyId, voucherNo, excludeId: id });

    await conn.beginTransaction();

    const [ownerRows] = await conn.execute("SELECT company_id, transaction_date, voucher_no, supplier_name, status, total_debit, total_credit FROM purchase_order_headers WHERE id = ?", [id]);
    if (!ownerRows.length || ownerRows[0].company_id !== companyId) {
      await conn.rollback();
      return res.status(404).json({ message: "Purchase Order not found" });
    }
    const existingDateISO = AccountingPeriodService.toDateOnly(ownerRows[0].transaction_date);
    await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate: existingDateISO, operation: "EDIT", user: req.user }, conn);
    if (transactionDate && transactionDate !== existingDateISO) {
      await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate, operation: "EDIT", user: req.user }, conn);
    }

    assertRequiredTransactionLines(lines);
    const currencyResult = await TransactionCurrencyService.resolveTransactionCurrency({
      user: req.user, companyId, transactionType: "PO", transactionId: Number(id), currencyPayload: currency,
      lines, grossAmount: foreignGross, vatKeyword: "input vat", taxWithheldAmount: ewt.taxWithheldAmount,
      isPosting,
    });

    // P1: the PO party must be a SUPPLIER of this company (server-enforced, Drafts included).
    await TransactionPartyService.resolveTransactionParty(conn, { module: "PO", companyId, partyId: supplierId, existing: { table: "purchase_order_headers", column: "supplier_id", id } });
    await TxBranch.enforceUpdate(conn, req.user, { table: "purchase_order_headers", id, companyId, body: req.body, partyIds: [supplierId], status: req.body?.status }); // Phase C-1
    const postingGate = await PostingControl.beginEdit(conn, { module: "PO", id: req.params.id, user: req.user, finalStatus });
    await conn.execute(
      `UPDATE purchase_order_headers SET
        voucher_no = ?,
        supplier_id = ?,
        supplier_name = ?,
        transaction_date = ?,
        reference_no = ?,
        description = ?,
        remarks = ?,
        total_debit = ?,
        total_credit = ?,
        status = ?,
        atc_code = ?,
        tax_type = ?,
        tax_rate = ?,
        tax_withheld_amount = ?,
        taxable_base = ?,
        payee_tin = ?,
        currency_id = ?
      WHERE id = ? AND company_id = ?`,
      [
        normalizeVoucherNo(voucherNo),
        supplierId || null,
        supplierName || "",
        transactionDate || null,
        referenceNo || "",
        description || "",
        remarks || "",
        currencyResult.baseTotalDebit,
        currencyResult.baseTotalCredit,
        finalStatus,
        ewt.atcCode,
        ewt.taxType,
        ewt.taxRate,
        ewt.atcCode ? currencyResult.baseTotals.baseEwt : null,
        ewt.atcCode ? currencyResult.baseTotals.baseSubtotal : null,
        payeeTin || null,
        currencyResult.currencyId,
        id,
        companyId,
      ]
    );

    await conn.execute("DELETE FROM purchase_order_lines WHERE po_id = ?", [id]);

    for (const line of currencyResult.lines) {
      await conn.execute(
        `INSERT INTO purchase_order_lines (
          po_id,
          account_id,
          account_code,
          account_title,
          particulars,
          debit,
          credit,
          gen_ref,
          gen_name,
          foreign_debit,
          foreign_credit
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          line.accountId || null,
          line.accountCode || "",
          line.accountTitle || "",
          line.particulars || "",
          line.baseDebit,
          line.baseCredit,
          line.genRef || "",
          line.genName || "",
          line.foreignDebit,
          line.foreignCredit,
        ]
      );
    }

    await TransactionCurrencyService.saveSnapshot(conn, {
      companyId, transactionType: "PO", transactionId: Number(id),
      currencyId: currencyResult.currencyId, currencyCode: currencyResult.currencyCode,
      baseCurrencyId: currencyResult.baseCurrencyId, baseCurrencyCode: currencyResult.baseCurrencyCode,
      rateInfo: currencyResult.rateInfo, foreignTotals: currencyResult.foreignTotals, baseTotals: currencyResult.baseTotals,
      userId: req.user.id, lockNow: isPosting,
    });

    await logAudit(conn, {
      module: "PO",
      entityType: "PO",
      entityId: Number(id),
      companyId,
      // Phase 4C: a Purchase Order is not a GL posting - Draft -> Open is
      // recorded as OPEN (one event - this one); every other save stays EDIT.
      action: postingGate.isPosting && String(finalStatus).toUpperCase() === "OPEN" ? "OPEN" : "EDIT",
      description: `Purchase Order ${normalizeVoucherNo(voucherNo)} ${postingGate.isPosting && String(finalStatus).toUpperCase() === "OPEN" ? "opened" : "edited"}`,
      beforeData: {
        voucherNo: ownerRows[0].voucher_no,
        supplierName: ownerRows[0].supplier_name,
        transactionDate: existingDateISO,
        status: ownerRows[0].status,
        totalDebit: ownerRows[0].total_debit,
        totalCredit: ownerRows[0].total_credit,
      },
      afterData: {
        voucherNo: normalizeVoucherNo(voucherNo),
        supplierName,
        transactionDate: transactionDate || existingDateISO,
        status: finalStatus,
        totalDebit: currencyResult.baseTotalDebit,
        totalCredit: currencyResult.baseTotalCredit,
        currencyCode: currencyResult.currencyCode,
      },
      user: req.user,
    });

    await postingGate.finish(conn);
    await conn.commit();

    res.json({
      success: true,
      message: "Purchase Order updated successfully",
    });
  } catch (err) {
    await conn.rollback();
    console.error("UPDATE PURCHASE ORDER ERROR:", err);
    if (handleVoucherDupError(err, res)) return;
    res.status(err.statusCode || 500).json({ message: err.message || "Failed to update Purchase Order", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  } finally {
    conn.release();
  }
});

app.delete("/api/purchase-orders/:id", authenticateToken, authorizePermission("TRANSACTIONS.PURCHASE_ORDER", "DELETE"), async (req, res) => {
  try {
    const { id } = req.params;
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId || req.body?.companyId);

    const [ownerRows] = await pool.execute("SELECT company_id, transaction_date, voucher_no, supplier_name, status FROM purchase_order_headers WHERE id = ?", [id]);
    if (!ownerRows.length || ownerRows[0].company_id !== companyId) {
      return res.status(404).json({ message: "Purchase Order not found" });
    }
    const delDateISO = AccountingPeriodService.toDateOnly(ownerRows[0].transaction_date);
    await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate: delDateISO, operation: "DELETE", user: req.user });

    // Maker-Checker R1: an opened (non-Draft) PO was released by a checker -
    // it is no longer the maker's to delete (same rule as Posted documents in
    // the other modules). The DELETE is also conditional, so a concurrent
    // "open" cannot slip between the check and the delete.
    const poSod = PostingControl.sodEnforced();
    if (poSod && PostingControl.isPostingStatus("PO", ownerRows[0].status)) {
      return res.status(409).json({ message: "This purchase order is no longer a Draft and cannot be deleted.", code: "TRANSACTION_ALREADY_POSTED" });
    }
    const [poDel] = await pool.execute(
      `DELETE FROM purchase_order_headers WHERE id = ? AND company_id = ?${poSod ? " AND UPPER(status) = 'DRAFT'" : ""}`,
      [id, companyId]
    );
    if (poSod && poDel.affectedRows !== 1) {
      return res.status(409).json({ message: "This purchase order is no longer a Draft and cannot be deleted.", code: "TRANSACTION_ALREADY_POSTED" });
    }

    // This route has never used a transaction (pool.execute throughout, no
    // conn/beginTransaction) - preserved as-is per the additive-only scope
    // of this phase. The audit INSERT below uses the same bare `pool`, not a
    // new connection/transaction, so no transaction boundary is introduced.
    await logAudit(pool, {
      module: "PO",
      entityType: "PO",
      entityId: Number(id),
      companyId,
      action: "DELETE",
      description: `Purchase Order ${ownerRows[0].voucher_no} deleted`,
      beforeData: {
        voucherNo: ownerRows[0].voucher_no,
        supplierName: ownerRows[0].supplier_name,
        status: ownerRows[0].status,
        transactionDate: delDateISO,
      },
      user: req.user,
    });

    res.json({
      success: true,
      message: "Purchase Order deleted successfully",
    });
  } catch (err) {
    console.error("DELETE PURCHASE ORDER ERROR:", err);
    res.status(err.statusCode || 500).json({ message: err.statusCode ? err.message : "Failed to delete Purchase Order", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  }
});

// ===================== QUOTATION API =====================

// Phase 7H: the next quotation number is scoped to `companyId` (and the
// year, which the SQ<yy>- prefix already resets) - never a global MAX
// across companies. The DB UNIQUE(company_id, quotation_no) is the
// concurrency-safe backstop against a MAX+1 race; no reservation table.
async function generateQuotationNo(conn, companyId) {
  const yy = String(new Date().getFullYear()).slice(-2);
  const prefix = `SQ${yy}-`;

  // Only well-formed SQ<yy>-<digits> numbers for THIS company drive the
  // sequence - a non-standard legacy/imported value never derails it.
  const [rows] = await conn.execute(
    `SELECT quotation_no FROM quotation_headers
     WHERE company_id = ? AND quotation_no REGEXP '^SQ[0-9][0-9]-[0-9]+$' AND quotation_no LIKE ?
     ORDER BY CAST(SUBSTRING_INDEX(quotation_no, '-', -1) AS UNSIGNED) DESC LIMIT 1`,
    [companyId, `${prefix}%`]
  );

  let seq = 1;
  if (rows.length > 0) {
    const match = rows[0].quotation_no.match(/-(\d+)$/);
    if (match) seq = parseInt(match[1], 10) + 1;
  }

  return `${prefix}${String(seq).padStart(5, "0")}`;
}

app.get("/api/quotations", authenticateToken, authorizePermission("TRANSACTIONS.QUOTATION", "VIEW"), async (req, res) => {
  try {
    // Phase 7H: company-scoped, same pattern as every other transaction list.
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);
    const [rows] = await pool.execute(`
      SELECT quotation_headers.branch_id AS branchId,         id,
        quotation_no AS quotationNo,
        customer_id AS customerId,
        customer_name AS customerName,
        customer_address AS customerAddress,
        contact_name AS contactName,
        DATE_FORMAT(quotation_date, '%Y-%m-%d') AS quotationDate,
        DATE_FORMAT(expiration_date, '%Y-%m-%d') AS expirationDate,
        status,
        notes,
        total_amount AS totalAmount,
        converted_invoice_id AS convertedInvoiceId,
        created_at AS createdAt,
        updated_at AS updatedAt
      FROM quotation_headers
      WHERE company_id = ? AND ${await TxBranch.visibleSql(req.user, companyId, "quotation_headers")}
      ORDER BY id DESC
    `, [companyId]);

    res.json(rows);
  } catch (err) {
    console.error("GET QUOTATIONS ERROR:", err);
    res.status(err.statusCode || 500).json({ message: err.statusCode ? err.message : "Failed to load Quotations" });
  }
});

app.get("/api/quotations/:id", authenticateToken, authorizePermission("TRANSACTIONS.QUOTATION", "VIEW"), async (req, res) => {
  try {
    const { id } = req.params;
    // Phase 7H: id + authorized company - a Company A user must not fetch
    // Company B's quotation by guessing the id (returns the same 404).
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const [headers] = await pool.execute(
      `SELECT quotation_headers.branch_id AS branchId,         id,
        quotation_no AS quotationNo,
        customer_id AS customerId,
        customer_name AS customerName,
        customer_address AS customerAddress,
        contact_name AS contactName,
        DATE_FORMAT(quotation_date, '%Y-%m-%d') AS quotationDate,
        DATE_FORMAT(expiration_date, '%Y-%m-%d') AS expirationDate,
        status,
        notes,
        total_amount AS totalAmount,
        converted_invoice_id AS convertedInvoiceId,
        created_at AS createdAt,
        updated_at AS updatedAt
      FROM quotation_headers
      WHERE id = ? AND company_id = ?`,
      [id, companyId]
    );

    if (headers.length === 0) {
      return res.status(404).json({ message: "Quotation not found" });
    }

    const [lines] = await pool.execute(
      `SELECT
        id,
        quotation_id AS quotationId,
        sort_order AS sortOrder,
        line_type AS lineType,
        description,
        notes,
        quantity,
        unit_label AS unitLabel,
        unit_price AS unitPrice,
        tax_rate AS taxRate,
        amount,
        account_id AS accountId,
        account_code AS accountCode,
        account_title AS accountTitle
      FROM quotation_lines
      WHERE quotation_id = ?
      ORDER BY sort_order ASC, id ASC`,
      [id]
    );

    res.json({
      ...headers[0],
      lines,
    });
  } catch (err) {
    console.error("GET QUOTATION DETAILS ERROR:", err);
    res.status(err.statusCode || 500).json({ message: err.statusCode ? err.message : "Failed to load Quotation details" });
  }
});

app.post("/api/quotations", authenticateToken, authorizePermission("TRANSACTIONS.QUOTATION", "CREATE"), async (req, res) => {
  const conn = await pool.getConnection();

  try {
    const {
      customerId,
      customerName,
      customerAddress,
      contactName,
      quotationDate,
      expirationDate,
      status,
      notes,
      totalAmount,
      lines,
    } = req.body;

    // Phase 7H: create is bound to the caller's authorized company - an
    // arbitrary body companyId for a company the user cannot access is
    // rejected by resolveCompanyIdForWrite.
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.body?.companyId);
    assertRequiredQuotationLines(lines);

    await conn.beginTransaction();

    const quotationNo = await generateQuotationNo(conn, companyId);
    await assertVoucherNoUnique(conn, { module: "QUOTATION", companyId, voucherNo: quotationNo });

    // P1: the QUOTATION party must be a CUSTOMER of this company (server-enforced, Drafts included).
    await TransactionPartyService.resolveTransactionParty(conn, { module: "QUOTATION", companyId, partyId: customerId });
    const txBranchId = await TxBranch.prepareCreate(conn, req.user, { companyId, body: req.body, partyIds: [customerId] }); // Phase C-1
    const [result] = await conn.execute(
      `INSERT INTO quotation_headers (
        company_id,
        quotation_no,
        customer_id,
        customer_name,
        customer_address,
        contact_name,
        quotation_date,
        expiration_date,
        status,
        notes,
        total_amount
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        companyId,
        quotationNo,
        customerId || null,
        customerName || "",
        customerAddress || "",
        contactName || "",
        quotationDate || null,
        expirationDate || null,
        status === "Sent" ? "Sent" : "Draft",
        notes || "",
        totalAmount || 0,
      ]
    );

    const quotationId = result.insertId;
    await TxBranch.assign(conn, "quotation_headers", quotationId, txBranchId);

    let sortOrder = 0;
    for (const line of lines || []) {
      await conn.execute(
        `INSERT INTO quotation_lines (
          quotation_id,
          sort_order,
          line_type,
          description,
          notes,
          quantity,
          unit_label,
          unit_price,
          tax_rate,
          amount,
          account_id,
          account_code,
          account_title
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          quotationId,
          sortOrder++,
          line.lineType === "section" ? "section" : "item",
          line.description || "",
          line.notes || "",
          Number(line.quantity) || 0,
          line.unitLabel || "Units",
          Number(line.unitPrice) || 0,
          Number(line.taxRate) || 0,
          Number(line.amount) || 0,
          line.accountId || null,
          line.accountCode || null,
          line.accountTitle || null,
        ]
      );
    }

    // Quotation has no currency/GL-posting concept (confirmed - never
    // posts to the ledger), so afterData has no currencyCode field, unlike
    // every module that does resolve one. CREATE only - the separate
    // convert-to-invoice action is not audited by this phase.
    await logAudit(conn, {
      module: "QUOTATION",
      entityType: "QUOTATION",
      entityId: quotationId,
      companyId,
      action: "CREATE",
      description: `Quotation ${quotationNo} created (${status || "Draft"})`,
      afterData: {
        quotationNo, customerName, quotationDate, status: status || "Draft",
        totalAmount,
      },
      user: req.user,
    });

    await conn.commit();

    res.json({
      success: true,
      message: "Quotation saved successfully",
      id: quotationId,
      quotationNo,
    });
  } catch (err) {
    await conn.rollback();
    console.error("CREATE QUOTATION ERROR:", err);
    if (handleVoucherDupError(err, res)) return;
    res.status(err.statusCode || 500).json({ message: err.statusCode ? err.message : "Failed to save Quotation", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  } finally {
    conn.release();
  }
});

app.put("/api/quotations/:id", authenticateToken, authorizePermission("TRANSACTIONS.QUOTATION", "EDIT"), async (req, res) => {
  const conn = await pool.getConnection();

  try {
    const { id } = req.params;
    // Phase 7H: edit only within the caller's authorized company. A body
    // companyId cannot re-home the quotation (the UPDATE never writes
    // company_id) and cannot reach another company's row (the WHERE below
    // is id + companyId).
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.body?.companyId);

    const [existing] = await conn.execute(
      "SELECT status, quotation_no, customer_name, quotation_date, total_amount FROM quotation_headers WHERE id = ? AND company_id = ?",
      [id, companyId]
    );

    if (existing.length === 0) {
      return res.status(404).json({ message: "Quotation not found" });
    }

    if (existing[0].status === "Converted") {
      return res.status(400).json({
        message: "This Quotation has already been converted to an Invoice and can no longer be edited.",
      });
    }

    const {
      customerId,
      customerName,
      customerAddress,
      contactName,
      quotationDate,
      expirationDate,
      status,
      notes,
      totalAmount,
      lines,
    } = req.body;

    assertRequiredQuotationLines(lines);

    await conn.beginTransaction();

    // P1: the QUOTATION party must be a CUSTOMER of this company (server-enforced, Drafts included).
    await TransactionPartyService.resolveTransactionParty(conn, { module: "QUOTATION", companyId, partyId: customerId, existing: { table: "quotation_headers", column: "customer_id", id } });
    await TxBranch.enforceUpdate(conn, req.user, { table: "quotation_headers", id, companyId, body: req.body, partyIds: [customerId], status: req.body?.status }); // Phase C-1
    await conn.execute(
      `UPDATE quotation_headers SET
        customer_id = ?,
        customer_name = ?,
        customer_address = ?,
        contact_name = ?,
        quotation_date = ?,
        expiration_date = ?,
        status = ?,
        notes = ?,
        total_amount = ?
      WHERE id = ? AND company_id = ?`,
      [
        customerId || null,
        customerName || "",
        customerAddress || "",
        contactName || "",
        quotationDate || null,
        expirationDate || null,
        status || "Draft",
        notes || "",
        totalAmount || 0,
        id,
        companyId,
      ]
    );

    await conn.execute("DELETE FROM quotation_lines WHERE quotation_id = ?", [id]);

    let sortOrder = 0;
    for (const line of lines || []) {
      await conn.execute(
        `INSERT INTO quotation_lines (
          quotation_id,
          sort_order,
          line_type,
          description,
          notes,
          quantity,
          unit_label,
          unit_price,
          tax_rate,
          amount,
          account_id,
          account_code,
          account_title
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          sortOrder++,
          line.lineType === "section" ? "section" : "item",
          line.description || "",
          line.notes || "",
          Number(line.quantity) || 0,
          line.unitLabel || "Units",
          Number(line.unitPrice) || 0,
          Number(line.taxRate) || 0,
          Number(line.amount) || 0,
          line.accountId || null,
          line.accountCode || null,
          line.accountTitle || null,
        ]
      );
    }

    // Quotation has no currency/GL-posting concept (confirmed - never posts
    // to the ledger, same reasoning as its CREATE audit event), so afterData
    // has no currencyCode field. quotationNo cannot change via this route
    // (not in the UPDATE above), so before/after share the same value.
    await logAudit(conn, {
      module: "QUOTATION",
      entityType: "QUOTATION",
      entityId: Number(id),
      companyId,
      action: "EDIT",
      description: `Quotation ${existing[0].quotation_no} edited`,
      beforeData: {
        quotationNo: existing[0].quotation_no,
        customerName: existing[0].customer_name,
        quotationDate: existing[0].quotation_date,
        status: existing[0].status,
        totalAmount: existing[0].total_amount,
      },
      afterData: {
        quotationNo: existing[0].quotation_no,
        customerName,
        quotationDate: quotationDate || existing[0].quotation_date,
        status: status || "Draft",
        totalAmount,
      },
      user: req.user,
    });

    await conn.commit();

    res.json({
      success: true,
      message: "Quotation updated successfully",
    });
  } catch (err) {
    await conn.rollback();
    console.error("UPDATE QUOTATION ERROR:", err);
    if (handleVoucherDupError(err, res)) return;
    res.status(err.statusCode || 500).json({ message: err.statusCode ? err.message : "Failed to update Quotation", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  } finally {
    conn.release();
  }
});

app.delete("/api/quotations/:id", authenticateToken, authorizePermission("TRANSACTIONS.QUOTATION", "DELETE"), async (req, res) => {
  try {
    const { id } = req.params;
    // Phase 7H: a user cannot delete another company's quotation by id.
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId || req.body?.companyId);

    // Read the row first (this route previously deleted immediately with no
    // pre-read) so there is something authoritative to put in the audit
    // event's beforeData - the delete/404 semantics are unchanged, just
    // checked before the DELETE instead of via affectedRows after it.
    const [ownerRows] = await pool.execute(
      "SELECT quotation_no, customer_name, status, quotation_date FROM quotation_headers WHERE id = ? AND company_id = ?",
      [id, companyId]
    );
    if (!ownerRows.length) {
      return res.status(404).json({ message: "Quotation not found" });
    }

    await pool.execute(
      "DELETE FROM quotation_headers WHERE id = ? AND company_id = ?",
      [id, companyId]
    );

    await logAudit(pool, {
      module: "QUOTATION",
      entityType: "QUOTATION",
      entityId: Number(id),
      companyId,
      action: "DELETE",
      description: `Quotation ${ownerRows[0].quotation_no} deleted`,
      beforeData: {
        quotationNo: ownerRows[0].quotation_no,
        customerName: ownerRows[0].customer_name,
        status: ownerRows[0].status,
        quotationDate: ownerRows[0].quotation_date,
      },
      user: req.user,
    });

    res.json({
      success: true,
      message: "Quotation deleted successfully",
    });
  } catch (err) {
    console.error("DELETE QUOTATION ERROR:", err);
    if (err.statusCode) return res.status(err.statusCode).json({ message: err.message });
    res.status(500).json({ message: "Failed to delete Quotation" });
  }
});

app.post("/api/quotations/:id/convert-to-invoice", authenticateToken, authorizePermission("TRANSACTIONS.QUOTATION", "EDIT"), async (req, res) => {
  const conn = await pool.getConnection();

  try {
    const { id } = req.params;
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.body?.companyId);

    await conn.beginTransaction();

    // Phase 7H: the quotation must belong to the caller's authorized
    // company - a Company A user cannot convert Company B's quotation, and
    // the resulting invoice therefore stays within one company.
    const [headers] = await conn.execute(
      "SELECT * FROM quotation_headers WHERE id = ? AND company_id = ?",
      [id, companyId]
    );

    if (headers.length === 0) {
      await conn.rollback();
      return res.status(404).json({ message: "Quotation not found" });
    }

    const quotation = headers[0];

    if (quotation.status === "Converted") {
      await conn.rollback();
      return res.status(400).json({
        message: "This Quotation has already been converted to an Invoice.",
      });
    }

    // Period-lock enforcement: this route creates a real invoice_headers
    // row (transaction_date = CURDATE() at insert time below), exactly
    // like the normal POST /api/invoices route above - it must go through
    // the same AccountingPeriodService.assertPeriodOpen(...) gate that
    // route already uses. CURDATE() is read via the SAME connection/
    // transaction as the eventual insert (not a JS Date) so the checked
    // date and the inserted date can never diverge across a Node-vs-MySQL
    // timezone or midnight-boundary skew - the exact bug class
    // AccountingPeriodService.toDateOnly()'s own comment warns about.
    const [[{ today }]] = await conn.query("SELECT CURDATE() AS today");
    await AccountingPeriodService.assertPeriodOpen({
      companyId, transactionDate: AccountingPeriodService.toDateOnly(today), operation: "CREATE", user: req.user,
    }, conn);

    const [arAccounts] = await conn.execute(
      `SELECT id, code, title FROM chart_of_accounts WHERE LOWER(title) LIKE '%receivable%' LIMIT 1`
    );

    if (arAccounts.length === 0) {
      await conn.rollback();
      return res.status(400).json({
        message: "Could not find an Accounts Receivable account in the Chart of Accounts. Please add one first.",
      });
    }

    const ar = arAccounts[0];

    const [itemLines] = await conn.execute(
      `SELECT account_id AS accountId, account_code AS accountCode, account_title AS accountTitle,
              amount, tax_rate AS taxRate
       FROM quotation_lines
       WHERE quotation_id = ? AND line_type = 'item'`,
      [id]
    );

    // Phase 7I: a quotation with no item lines cannot become a valid
    // Invoice - fail and roll back (quotation stays un-converted).
    if (itemLines.length === 0) {
      throw new HttpError(400, "This Quotation has no line items to convert.", "TRANSACTION_LINES_REQUIRED");
    }

    // Lines without an account picked fall back to an auto-detected Sales/Revenue
    // account, same as the original behavior before per-line accounts existed.
    let fallbackAccount = null;
    if (itemLines.some((line) => !line.accountId)) {
      const [salesAccounts] = await conn.execute(
        `SELECT id, code, title FROM chart_of_accounts
         WHERE LOWER(title) LIKE '%sales%' OR LOWER(title) LIKE '%revenue%' LIMIT 1`
      );

      if (salesAccounts.length === 0) {
        await conn.rollback();
        return res.status(400).json({
          message:
            "Some line items have no account selected, and no Sales/Revenue account could be found as a fallback. Please pick an account for each line item.",
        });
      }

      fallbackAccount = salesAccounts[0];
    }

    // Group item lines by account, summing tax-exclusive amounts per account.
    const groups = new Map();
    let taxTotal = 0;

    for (const line of itemLines) {
      const lineAmount = Number(line.amount) || 0;
      const lineTax = lineAmount * ((Number(line.taxRate) || 0) / 100);
      taxTotal += lineTax;

      const account = line.accountId
        ? { id: line.accountId, code: line.accountCode, title: line.accountTitle }
        : fallbackAccount;

      const key = account.id;
      const existing = groups.get(key);
      if (existing) {
        existing.amount += lineAmount;
      } else {
        groups.set(key, { account, amount: lineAmount });
      }
    }

    let vatAccount = null;
    if (taxTotal > 0.004) {
      const [vatAccounts] = await conn.execute(
        `SELECT id, code, title FROM chart_of_accounts WHERE LOWER(title) LIKE '%output vat%' LIMIT 1`
      );
      if (vatAccounts.length > 0) vatAccount = vatAccounts[0];
    }

    const subtotal = Array.from(groups.values()).reduce((sum, g) => sum + g.amount, 0);
    const total = vatAccount ? subtotal + taxTotal : Number(quotation.total_amount) || subtotal + taxTotal;
    const voucherNo = `INV-${quotation.quotation_no}`;
    // Phase 7G: the generated invoice voucher is company-scoped-unique too.
    await assertVoucherNoUnique(conn, { module: "INV", companyId, voucherNo });

    const [result] = await conn.execute(
      `INSERT INTO invoice_headers (
        company_id,
        voucher_no,
        customer_id,
        customer_name,
        transaction_date,
        reference_no,
        description,
        total_debit,
        total_credit,
        balance_amount,
        payment_status,
        status,
        source_quotation_id
      ) VALUES (?, ?, ?, ?, CURDATE(), ?, ?, ?, ?, ?, 'Unpaid', 'Draft', ?)`,
      [
        companyId,
        voucherNo,
        quotation.customer_id || null,
        quotation.customer_name,
        quotation.quotation_no,
        `Converted from Quotation ${quotation.quotation_no}`,
        total,
        total,
        total,
        quotation.id,
      ]
    );

    const invoiceId = result.insertId;
    await TxBranch.assign(conn, "invoice_headers", invoiceId, await TxBranch.resolveCreateBranch(conn, req.user, { companyId, forcedBranchId: quotation.branch_id ?? undefined })); // Phase C-1: inherits the quotation's branch
    await PostingControl.recordCreated(conn, "INV", invoiceId, req.user); // Maker-Checker R1: the converter is the Draft's maker

    await conn.execute(
      `INSERT INTO invoice_lines (
        invoice_id, account_id, account_code, account_title, particulars, debit, credit, gen_ref, gen_name
      ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      [
        invoiceId,
        ar.id,
        ar.code,
        ar.title,
        "Accounts Receivable",
        total,
        quotation.customer_id ? String(quotation.customer_id) : "",
        quotation.customer_name,
      ]
    );

    for (const { account, amount } of groups.values()) {
      // If there's tax but no Output VAT account exists, fold it into the revenue
      // lines proportionally so the entry still balances to the quotation total.
      const creditAmount =
        !vatAccount && taxTotal > 0.004 ? amount + (amount / subtotal) * taxTotal : amount;

      await conn.execute(
        `INSERT INTO invoice_lines (
          invoice_id, account_id, account_code, account_title, particulars, debit, credit, gen_ref, gen_name
        ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`,
        [invoiceId, account.id, account.code, account.title, account.title, creditAmount, "", ""]
      );
    }

    if (vatAccount) {
      await conn.execute(
        `INSERT INTO invoice_lines (
          invoice_id, account_id, account_code, account_title, particulars, debit, credit, gen_ref, gen_name
        ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`,
        [invoiceId, vatAccount.id, vatAccount.code, vatAccount.title, "Output VAT", taxTotal, "", ""]
      );
    }

    await conn.execute(
      "UPDATE quotation_headers SET status = 'Converted', converted_invoice_id = ? WHERE id = ?",
      [invoiceId, id]
    );

    await conn.commit();

    res.json({
      success: true,
      message: "Quotation converted to Invoice successfully",
      invoiceId,
      voucherNo,
    });
  } catch (err) {
    await conn.rollback();
    console.error("CONVERT QUOTATION TO INVOICE ERROR:", err);

    if (handleVoucherDupError(err, res)) return;

    res.status(err.statusCode || 500).json({ message: err.statusCode ? err.message : "Failed to convert Quotation to Invoice", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  } finally {
    conn.release();
  }
});

// ===================== POSTING API =====================

app.get("/api/posting/pending", authenticateToken, authorizePermission("POSTING", "VIEW"), async (req, res) => {
  try {
    // Company-isolation fix: this route previously had no company_id
    // restriction at all, leaking every company's pending Draft documents
    // to any user with POSTING.VIEW. resolveCompanyIdForRead() is the
    // existing, purpose-built read-scope resolver (already used internally
    // by currencyService.js's own listCurrencies()) - consumed here
    // exactly as it already behaves, unmodified: SUPER_ADMIN with no
    // companyId -> null (no filter, sees every company, consistent with
    // the rest of this system); an explicit companyId -> validated against
    // the caller's own access, single id; a normal user with no companyId
    // -> the array of every company they're actually assigned to.
    const scope = await CurrencyService.resolveCompanyIdForRead(req.user, req.query.companyId);

    let companyFilter = "";
    let filterParams = [];
    if (Array.isArray(scope)) {
      if (scope.length === 0) return res.json([]);
      companyFilter = "AND company_id IN (?)";
      filterParams = [scope];
    } else if (scope !== null) {
      companyFilter = "AND company_id = ?";
      filterParams = [scope];
    }
    // else scope === null (SUPER_ADMIN, no companyId given) - no filter,
    // companyFilter stays "" and filterParams stays [], exactly like today.

    // Maker-Checker R1 / B1: a branch-restricted user only ever sees drafts of
    // the branches they are authorized for (company-level rows with no branch
    // stay visible, as everywhere else). SUPER_ADMIN / ADMIN act on every
    // branch of their companies already, so no extra filter applies to them.
    let branchFilter = "";
    let branchParams = [];
    const fullAuthority = req.user.roleCode === "SUPER_ADMIN" || req.user.roleCode === "ADMIN";
    const allowed = fullAuthority ? null : await BranchResolution.authorizedBranchIdsAnyCompany(req.user);
    if (!fullAuthority) {
      branchFilter = allowed.length ? "AND (h.branch_id IS NULL OR h.branch_id IN (?))" : "AND h.branch_id IS NULL";
      branchParams = allowed.length ? [allowed] : [];
    }
    // System-wide Active Branch: narrow to the active branch (never widen).
    // A branch the caller may not act on narrows to nothing; a branch of a
    // company outside this request's scope does not apply.
    const activeBranch = ActiveBranch.requestedBranchId();
    if (activeBranch) {
      const owner = await ActiveBranch.branchCompany(activeBranch);
      const inScope = owner !== null && (scope === null || (Array.isArray(scope) ? scope.map(Number).includes(owner) : Number(scope) === owner));
      if (inScope) {
        const authorized = fullAuthority || allowed.map(Number).includes(activeBranch);
        if (!authorized) {
          branchFilter += " AND 1 = 0";
        } else {
          const [[cnt]] = await pool.execute("SELECT COUNT(*) AS n FROM branches WHERE company_id = ?", [owner]);
          branchFilter += Number(cnt.n) === 1 ? " AND (h.branch_id = ? OR h.branch_id IS NULL)" : " AND h.branch_id = ?";
          branchParams = [...branchParams, activeBranch];
        }
      }
    }
    const scopeFilter = `${companyFilter.replace(/company_id/g, "h.company_id")} ${branchFilter}`;
    const scopeParams = [...filterParams, ...branchParams];

    // pool.query (not .execute) so the IN (?) array-expansion shorthand
    // works. The SAME scopeParams tuple is repeated once per UNION ALL
    // branch, in order (Invoice, OR, APV, CV, PO).
    const part = (type, table, party, amount) => `
      SELECT '${type}' AS sourceType, h.id, h.voucher_no AS voucherNo, h.${party} AS party,
        DATE_FORMAT(h.transaction_date, '%Y-%m-%d') AS transactionDate, h.${amount} AS amount, h.status,
        h.branch_id AS branchId, b.code AS branchCode, h.created_by AS createdBy, h.updated_by AS updatedBy,
        cu.username AS maker, COALESCE(uu.username, cu.username) AS lastEditor
      FROM ${table} h
      LEFT JOIN branches b ON b.id = h.branch_id
      LEFT JOIN users cu ON cu.id = h.created_by
      LEFT JOIN users uu ON uu.id = h.updated_by
      WHERE UPPER(h.status) = 'DRAFT' ${scopeFilter}`;
    const [rows] = await pool.query(
      `${part("INV", "invoice_headers", "customer_name", "total_debit")}
      UNION ALL ${part("OR", "or_headers", "customer_name", "total_debit")}
      UNION ALL ${part("APV", "apv_headers", "supplier_name", "total_credit")}
      UNION ALL ${part("CV", "cv_headers", "payee_name", "total_credit")}
      UNION ALL ${part("PO", "purchase_order_headers", "supplier_name", "total_credit")}
      ORDER BY transactionDate DESC`,
      [...scopeParams, ...scopeParams, ...scopeParams, ...scopeParams, ...scopeParams]
    );

    // Whether THIS user may post each row (separation of duties) - the bulk
    // and single posting routes enforce the same rules on their own.
    const canPostAtAll = await PermissionService.can(req.user.id, "POSTING", "POST");
    const enforced = PostingControl.sodEnforced();
    for (const r of rows) {
      const own = r.createdBy !== null && (Number(r.createdBy) === Number(req.user.id) || Number(r.updatedBy ?? r.createdBy) === Number(req.user.id));
      const reason = !canPostAtAll ? "NOT_AUTHORIZED" : enforced && r.createdBy === null ? "MAKER_UNKNOWN" : enforced && own ? "OWN_WORK" : null;
      r.canPost = reason === null;
      r.blockedReason = reason;
      delete r.createdBy;
      delete r.updatedBy;
    }

    res.json(rows);
  } catch (err) {
    console.error("GET PENDING POSTING ERROR:", err);
    res.status(err.statusCode || 500).json({ message: err.statusCode ? err.message : "Failed to load pending transactions", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  }
});

// ===================== MAKER-CHECKER R1: POSTING ELIGIBILITY / MAKER =====================
// Read-only: may THIS user post this Draft, and if not, why (for the toolbar and
// the Posting page). Company + branch access and the module's VIEW permission
// are checked first, so nothing is revealed about records the caller cannot see.
const POSTING_MODULE_PERMISSION = {
  INV: "TRANSACTIONS.INVOICE", OR: "TRANSACTIONS.OR", APV: "TRANSACTIONS.APV", CV: "TRANSACTIONS.CV",
  JV: "TRANSACTIONS.JV", MEMO: "TRANSACTIONS.DEBIT_CREDIT_MEMO", PCV: "TRANSACTIONS.PETTY_CASH", PO: "TRANSACTIONS.PURCHASE_ORDER",
};
async function loadPostingRecord(req, moduleKey, id) {
  const permission = POSTING_MODULE_PERMISSION[moduleKey];
  if (!permission || !Number.isInteger(Number(id)) || Number(id) <= 0) throw new HttpError(400, "Unknown transaction.", "BAD_REQUEST");
  if (!(await PermissionService.can(req.user.id, permission, "VIEW"))) throw new HttpError(403, "You do not have permission to perform this action");
  const { table } = PostingControl.MODULES[moduleKey];
  const [[row]] = await pool.query(`SELECT id, company_id, branch_id FROM ${table} WHERE id = ?`, [Number(id)]);
  if (!row) throw new HttpError(404, "Transaction not found.", "NOT_FOUND");
  await CurrencyService.resolveCompanyIdForRead(req.user, row.company_id); // 403 for another company
  try {
    await BranchResolution.assertRecordBranchAccess(req.user, row.company_id, row.branch_id);
  } catch (err) {
    throw new HttpError(404, "Transaction not found.", "NOT_FOUND"); // same answer as an unknown id
  }
  return row;
}

app.get("/api/posting/eligibility", authenticateToken, async (req, res) => {
  try {
    const moduleKey = String(req.query.module || "").toUpperCase();
    await loadPostingRecord(req, moduleKey, req.query.id);
    res.json(await PostingControl.eligibility(req.user, moduleKey, Number(req.query.id)));
  } catch (err) {
    sendRouteError(res, err, "POSTING ELIGIBILITY ERROR", "Failed to check posting eligibility");
  }
});

// SUPER_ADMIN only, audited, reason required: record the maker of a Draft whose
// maker is unknown (decision 4 - never inferred or silently backfilled).
app.post("/api/posting/maker", authenticateToken, requireSuperAdmin, async (req, res) => {
  try {
    const moduleKey = String(req.body?.module || "").toUpperCase();
    await loadPostingRecord(req, moduleKey, req.body?.id);
    res.json({ success: true, ...(await PostingControl.establishMaker({
      actingUser: req.user, module: moduleKey, id: Number(req.body.id), makerUserId: Number(req.body.makerUserId), reason: req.body.reason, meta: requestMeta(req),
    })) });
  } catch (err) {
    sendRouteError(res, err, "ESTABLISH MAKER ERROR", "Failed to record the maker");
  }
});

// transactionType is only set for modules wired to the currency snapshot
// table (Invoice, APV, OR, CV as of Checkpoint 3B) - bulk-posting a module
// without one is unaffected, exactly as before. isPaymentDoc marks OR/CV
// specifically, since only they can carry a rate-mismatched application
// (section 23/24) that must block this bulk path exactly like the
// per-transaction Save/Post path already does.
// module/entityType/auditLabel reuse each document's own existing audit
// convention verbatim (Phase 1-6) - never a new "POSTING" module, so a
// bulk-posted document's audit trail stays under the exact same
// module/entityType as its CREATE/EDIT/DELETE events.
const AR_POST_TARGETS = [
  { table: "invoice_headers", status: "Posted", transactionType: "INV", module: "INV", entityType: "INV", auditLabel: "Invoice posted" },
  { table: "or_headers", status: "Posted", transactionType: "OR", isPaymentDoc: true, module: "TRANSACTIONS.OR", entityType: "OR", auditLabel: "OR posted" },
];

const AP_POST_TARGETS = [
  { table: "apv_headers", status: "Posted", transactionType: "APV", module: "TRANSACTIONS", entityType: "APV", auditLabel: "APV posted" },
  { table: "cv_headers", status: "Posted", transactionType: "CV", isPaymentDoc: true, module: "TRANSACTIONS", entityType: "CV", auditLabel: "CV posted" },
  { table: "purchase_order_headers", status: "Open", module: "PO", entityType: "PO", auditLabel: "Purchase Order opened", auditAction: "OPEN" }, // Phase 4C: not a GL posting
];

app.post("/api/posting/post", authenticateToken, authorizePermission("POSTING", "POST"), async (req, res) => {
  const conn = await pool.getConnection();

  try {
    const { scope } = req.body;
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.body.companyId);

    const targets =
      scope === "ar"
        ? AR_POST_TARGETS
        : scope === "ap"
        ? AP_POST_TARGETS
        : [...AR_POST_TARGETS, ...AP_POST_TARGETS];

    await conn.beginTransaction();

    let postedCount = 0;
    let blockedCount = 0;
    let periodBlockedCount = 0;
    let paymentBlockedCount = 0;
    let settlementBlockedCount = 0; // Phase 4F.2B
    let sodSkippedCount = 0;

    for (const target of targets) {
      // Rate locking (section 10) needs to know WHICH rows are about to
      // transition, which a bare UPDATE...WHERE doesn't report - captured
      // before the update so exactly those transactions' snapshots (not
      // every unlocked snapshot of this type) get locked. Also carries
      // transaction_date now (Checkpoint 5 section 27) so closed-period
      // drafts can be excluded from the batch the same way FX-mismatched
      // rows already are below - bulk posting must never become a bypass
      // for the per-transaction period check.
      let draftRows = [];
      // Maker-Checker R1 / B1: locked (no concurrent double post), only the
      // caller's authorized branches (company-level rows with no branch stay
      // in scope), and - separation of duties - never a draft the caller made
      // or last edited, nor one whose maker is unknown.
      const bulkBranchIds = await BranchResolution.authorizedBranchIds(req.user, companyId, conn);
      // System-wide Active Branch: the batch is narrowed to the active branch
      // (never widened; an unauthorized one narrows to nothing).
      const bulkScope = await ActiveBranch.narrowScope(companyId, { branchIds: bulkBranchIds, includeUnassigned: true }, conn);
      const bulkBranchSql = BranchResolution.branchScopeSql("t", bulkScope).replace(/\bt\.branch_id\b/g, "branch_id");
      const [rawDraftRows] = await conn.query(
        `SELECT id, transaction_date AS transactionDate, created_by AS createdBy, updated_by AS updatedBy
           FROM ${target.table}
          WHERE UPPER(status) = 'DRAFT' AND company_id = ?
            AND ${bulkBranchSql}
          FOR UPDATE`,
        [companyId]
      );
      draftRows = rawDraftRows;
      if (PostingControl.sodEnforced()) {
        const eligible = draftRows.filter((r) => r.createdBy !== null && Number(r.createdBy) !== Number(req.user.id) && Number(r.updatedBy ?? r.createdBy) !== Number(req.user.id));
        sodSkippedCount += draftRows.length - eligible.length;
        draftRows = eligible;
      }
      let draftIds = draftRows.map((r) => r.id);

      const distinctDates = [...new Set(draftRows.map((r) => AccountingPeriodService.toDateOnly(r.transactionDate)))];
      const openDates = new Set();
      for (const dateStr of distinctDates) {
        try {
          await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate: dateStr, operation: "BULK_POST", user: req.user }, conn);
          openDates.add(dateStr);
        } catch (periodErr) {
          if (!(periodErr.statusCode === 409 && periodErr.code && periodErr.code.startsWith("ACCOUNTING_PERIOD"))) throw periodErr;
        }
      }
      const periodBlockedIds = draftRows
        .filter((r) => !openDates.has(AccountingPeriodService.toDateOnly(r.transactionDate)))
        .map((r) => r.id);
      periodBlockedCount += periodBlockedIds.length;
      draftIds = draftIds.filter((id) => !periodBlockedIds.includes(id));

      // Section 23/24: a Draft OR/CV may carry a payment application saved
      // at a different rate than its source document (allowed to save,
      // never allowed to post - the per-transaction Save/Post path already
      // enforces this; bulk posting must not become a bypass for it).
      // Those specific rows are excluded from this bulk transition and
      // reported back rather than silently posted unbalanced.
      let blockedIds = [];
      if (target.isPaymentDoc && draftIds.length) {
        const [mismatchRows] = await conn.query(
          `SELECT DISTINCT applied_id AS id FROM transaction_applications
           WHERE applied_type = ? AND applied_id IN (?) AND ABS(COALESCE(fx_difference, 0)) > 0.01`,
          [target.transactionType, draftIds]
        );
        blockedIds = mismatchRows.map((r) => r.id);
        draftIds = draftIds.filter((did) => !blockedIds.includes(did));
        blockedCount += blockedIds.length;
      }

      // R9: an OR / CV whose payment is incomplete for posting (a Check
      // without its bank account / check number / check date, a Bank
      // Transfer without its bank account / reference / date, or a bank
      // account that is no longer active) is skipped and reported - bulk
      // posting is never a way around the per-document rule.
      if (target.isPaymentDoc && draftIds.length) {
        const [payRows] = await conn.query(
          `SELECT id, payment_method AS paymentMethod, bank_account_id AS bankAccountId, check_no AS checkNo,
                  DATE_FORMAT(check_date, '%Y-%m-%d') AS checkDate, payment_reference AS paymentReference,
                  DATE_FORMAT(payment_date, '%Y-%m-%d') AS paymentDate,
                  (SELECT bc.status FROM bank_codes bc WHERE bc.id = ${target.table}.bank_account_id) AS bankStatus
           FROM ${target.table} WHERE id IN (?)`,
          [draftIds]
        );
        const incomplete = payRows.filter((r) => PaymentDetails.postingGaps(r).length).map((r) => r.id);
        draftIds = draftIds.filter((did) => !incomplete.includes(did));
        paymentBlockedCount += incomplete.length;
      }

      // P0 TC1-084: a Draft OR / CV whose AR / AP control-account amount is
      // not fully applied would post a GL movement no aging document
      // carries - skipped and reported, exactly like the per-document rule
      // (assertControlAmountFullyApplied) refuses it.
      if (target.isPaymentDoc && draftIds.length) {
        const [unappliedRows] = await conn.query(
          `SELECT h.id FROM ${target.table} h WHERE h.id IN (?) AND ${ControlAmountService.unappliedControlPaymentSql(target.transactionType, "h")}`,
          [draftIds]
        );
        const unapplied = unappliedRows.map((r) => r.id);
        draftIds = draftIds.filter((did) => !unapplied.includes(did));
        paymentBlockedCount += unapplied.length;
      }

      // Phase 4F.2B (Commit B): a Draft CV's applications are intended
      // allocations - they settle nothing until the CV is posted. Before this
      // transition, re-validate every allocation against what is ACTUALLY
      // still open (Posted CVs only), counting the allocations of the CVs
      // accepted earlier in this same batch, so two Drafts competing for one
      // payable can never both post (no overpayment). The settled documents
      // are locked in a fixed id order, like a single posting locks its APV.
      // A CV that no longer fits (over-allocated, the APV voided / reversed,
      // the beginning balance unposted) is skipped and reported.
      let cvAppRows = [];
      if (target.transactionType === "CV" && draftIds.length) {
        [cvAppRows] = await conn.query(
          `SELECT applied_id AS cvId, source_type AS sourceType, source_id AS sourceId, amount
             FROM transaction_applications WHERE applied_type = 'CV' AND applied_id IN (?) ORDER BY applied_id, id`,
          [draftIds]
        );
        const apvIds = [...new Set(cvAppRows.filter((a) => a.sourceType === "APV").map((a) => Number(a.sourceId)))].sort((x, y) => x - y);
        const bbIds = [...new Set(cvAppRows.filter((a) => a.sourceType === "AP_BEGINNING").map((a) => Number(a.sourceId)))].sort((x, y) => x - y);
        const apvById = new Map();
        if (apvIds.length) {
          const [apvRowsLocked] = await conn.query("SELECT id, company_id AS companyId, status, voucher_no AS voucherNo FROM apv_headers WHERE id IN (?) ORDER BY id FOR UPDATE", [apvIds]);
          for (const r of apvRowsLocked) apvById.set(Number(r.id), r);
        }
        const bbById = new Map();
        if (bbIds.length) {
          const [bbRowsLocked] = await conn.query(
            `SELECT l.id, COALESCE(l.balance_amount, l.credit, 0) AS balanceAmount, h.status AS headerStatus
               FROM arap_beginning_balance_lines l JOIN arap_beginning_balance_headers h ON h.id = l.header_id
              WHERE l.id IN (?) ORDER BY l.id FOR UPDATE`,
            [bbIds]
          );
          for (const r of bbRowsLocked) bbById.set(Number(r.id), r);
        }
        const open = new Map(); // "TYPE:id" -> amount still open after the CVs accepted so far
        const openOf = async (a) => {
          const key = `${a.sourceType}:${a.sourceId}`;
          if (open.has(key)) return open.get(key);
          let amount = -1; // not payable
          if (a.sourceType === "APV") {
            const row = apvById.get(Number(a.sourceId));
            const live = row ? await ControlAmountService.getDocumentBalance(conn, "APV", Number(a.sourceId)) : null;
            if (row && live) {
              try {
                await assertApvPayable(conn, Number(a.sourceId), { ...row, balanceAmount: live.balanceAmount });
                amount = live.balanceAmount;
              } catch (e) {
                if (!e || e.code !== "APV_NOT_PAYABLE") throw e;
              }
            }
          } else {
            const row = bbById.get(Number(a.sourceId));
            if (row && String(row.headerStatus || "").toUpperCase() === "POSTED") amount = Number(row.balanceAmount || 0);
          }
          open.set(key, amount);
          return amount;
        };
        const settlementBlockedIds = [];
        for (const cvId of [...draftIds].sort((x, y) => x - y)) {
          const trial = new Map();
          let fits = true;
          for (const a of cvAppRows.filter((x) => Number(x.cvId) === Number(cvId))) {
            const key = `${a.sourceType}:${a.sourceId}`;
            const available = trial.has(key) ? trial.get(key) : await openOf(a);
            const amount = Number(a.amount || 0);
            if (available < 0 || amount - available > 0.01) { fits = false; break; }
            trial.set(key, Math.round((available - amount) * 100) / 100);
          }
          if (fits) for (const [key, left] of trial) open.set(key, left);
          else settlementBlockedIds.push(Number(cvId));
        }
        draftIds = draftIds.filter((did) => !settlementBlockedIds.includes(Number(did)));
        settlementBlockedCount += settlementBlockedIds.length;
      }

      const [result] = draftIds.length
        ? await conn.query(`UPDATE ${target.table} SET status = ?, posted_by = ?, posted_at = NOW() WHERE id IN (?) AND company_id = ? AND UPPER(status) = 'DRAFT'`, [target.status, req.user.id, draftIds, companyId])
        : [{ affectedRows: 0 }];

      postedCount += result.affectedRows;

      // Phase 4F.2B (Commit B): the posted CVs' allocations now settle -
      // recompute each APV's stored paid / balance / status (Posted-only) and
      // settle each AP beginning balance.
      if (target.transactionType === "CV" && draftIds.length) {
        const postedApps = cvAppRows.filter((a) => draftIds.map(Number).includes(Number(a.cvId)));
        for (const apvId of [...new Set(postedApps.filter((a) => a.sourceType === "APV").map((a) => Number(a.sourceId)))]) {
          await updateApvPaymentStatus(conn, apvId);
        }
        for (const a of postedApps.filter((x) => x.sourceType === "AP_BEGINNING")) {
          await settleApBeginning(conn, Number(a.sourceId), Number(a.amount || 0));
        }
      }

      // Audit coverage: one event per document actually transitioned by the
      // UPDATE above - draftIds is exactly that set (already narrowed past
      // period-blocked and FX-blocked exclusions), never the broader
      // pre-exclusion draftRows. transactionDate is read from draftRows
      // (already fetched above for the period-lock check, no new query)
      // via a lookup by id, using the same toDateOnly() this route already
      // calls elsewhere. Written on the same conn, before commit, so it
      // rolls back automatically with the status/rate-lock changes.
      if (draftIds.length) {
        const transactionDateById = new Map(
          draftRows.map((r) => [r.id, AccountingPeriodService.toDateOnly(r.transactionDate)])
        );
        for (const docId of draftIds) {
          await logAudit(conn, {
            module: target.module,
            entityType: target.entityType,
            entityId: docId,
            companyId,
            action: target.auditAction || "POST",
            description: target.auditLabel,
            beforeData: { status: "Draft" },
            afterData: { status: target.status, transactionDate: transactionDateById.get(docId) },
            user: req.user,
          });
        }
      }

      if (target.transactionType && draftIds.length) {
        await conn.query(
          "UPDATE transaction_currency_snapshots SET rate_locked = 1 WHERE transaction_type = ? AND transaction_id IN (?)",
          [target.transactionType, draftIds]
        );
      }
    }

    await conn.commit();

    const notes = [];
    if (blockedCount) notes.push(`${blockedCount} were skipped because their payment rate differs from their source document's rate (realized FX gain/loss accounting is not yet implemented) - post those individually to see the details.`);
    if (periodBlockedCount) notes.push(`${periodBlockedCount} were skipped because their accounting period is closed.`);
    if (settlementBlockedCount) notes.push(`${settlementBlockedCount} CV(s) were skipped because their payment allocation no longer fits what is still open (already paid by another posted CV, or the APV / beginning balance is no longer payable) - review the allocation and post again.`);
    if (paymentBlockedCount) notes.push(`${paymentBlockedCount} were skipped because their payment details are incomplete (check number / check date, or transfer reference / date, and bank account) - complete them and post again.`);
    if (sodSkippedCount) notes.push(`${sodSkippedCount} were skipped because you prepared or last edited them, or their maker is not recorded - another authorized user must post them.`);

    res.json({
      success: true,
      message: notes.length
        ? `${postedCount} transaction(s) posted successfully. ${notes.join(" ")}`
        : `${postedCount} transaction(s) posted successfully`,
      postedCount,
      blockedCount,
      periodBlockedCount,
      paymentBlockedCount,
      settlementBlockedCount,
    });
  } catch (err) {
    await conn.rollback();
    console.error("BULK POSTING ERROR:", err);
    res.status(err.statusCode || 500).json({ message: err.statusCode ? err.message : "Failed to post transactions", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  } finally {
    conn.release();
  }
});

// ===================== PAYMENT APPLICATION API =====================

app.post("/api/apply-payment", authenticateToken, authorizePermission("POSTING", "POST"), async (req, res) => {
  const conn = await pool.getConnection();

  try {
    const {
      sourceType,
      sourceId,
      appliedType,
      appliedId,
      amount,
      applicationDate,
    } = req.body;

    if (!sourceType || !sourceId || !appliedType || !appliedId || !amount) {
      return res.status(400).json({
        message: "Missing payment application data",
      });
    }

    if (sourceType !== "APV") {
      return res.status(400).json({
        message: "Only APV payment application is available right now.",
      });
    }

    // Security fix: this route only ever represents an APV being settled
    // by a CV - an arbitrary appliedType would let a caller write a
    // transaction_applications row that no other part of the system
    // recognizes as a real settlement (previously any string was accepted
    // and written verbatim).
    if (appliedType !== "CV") {
      return res.status(400).json({
        message: "Only CV can apply a payment to an APV.",
      });
    }

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.body.companyId);

    await conn.beginTransaction();

    // Locked on the PAYMENT's date, not the source APV's - settling an
    // older closed-period APV from a currently-open period is normal
    // (Checkpoint 5 section 16/17).
    await AccountingPeriodService.assertPeriodOpen({
      companyId, transactionDate: applicationDate || new Date().toISOString().slice(0, 10),
      operation: "POST", user: req.user,
    }, conn);

    // Security fix: FOR UPDATE - the same row-lock pattern applyApvPayment()
    // uses, so two concurrent requests against the same APV serialize
    // instead of both reading the same stale balance and both passing the
    // over-application check below.
    const [apvRows] = await conn.execute(
      `SELECT
        id,
        total_credit AS totalAmount,
        COALESCE(paid_amount, 0) AS paidAmount,
        COALESCE(balance_amount, total_credit) AS balanceAmount,
        company_id AS companyId,
        voucher_no AS voucherNo,
        status
      FROM apv_headers
      WHERE id = ? AND company_id = ?
      FOR UPDATE`,
      [sourceId, companyId]
    );

    if (apvRows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ message: "APV not found." });
    }

    // Security fix: the applied-side CV must exist and belong to the SAME
    // company as the source APV - previously appliedId was written
    // verbatim with no existence or ownership check at all, which allowed
    // a transaction_applications row to reference another company's CV, or
    // no CV at all.
    const [cvRows] = await conn.execute(
      `SELECT company_id AS companyId FROM cv_headers WHERE id = ?`,
      [appliedId]
    );
    if (cvRows.length === 0 || cvRows[0].companyId !== companyId) {
      await conn.rollback();
      return res.status(404).json({ message: "CV not found." });
    }

    // Same eligibility as /api/apv/unpaid and the CV save path: Posted,
    // not reversed, with an outstanding balance (throws 400 APV_NOT_PAYABLE).
    await assertApvPayable(conn, sourceId, apvRows[0]);
    // Multi-Branch Foundation: the CV and the APV must be in the same branch.
    await assertSameBranchApplication(conn, { appliedType: "CV", appliedId, sourceType: "APV", sourceId });
    // Maker-Checker R1 (B5): and the CALLER must be authorized for that branch -
    // same-branch documents are not enough on their own.
    for (const [table, docId] of [["cv_headers", appliedId], ["apv_headers", sourceId]]) {
      const [[doc]] = await conn.query(`SELECT branch_id FROM ${table} WHERE id = ?`, [docId]);
      await BranchResolution.assertRecordBranchAccess(req.user, companyId, doc ? doc.branch_id : null, conn);
    }

    // Phase 4F.2B: the stored balance counts Posted CVs only - a Draft CV may
    // still never propose more than is open, including its own earlier rows.
    const ownPending = await ownPendingAllocation(conn, { sourceType: "APV", sourceId, appliedType: "CV", appliedId });
    const balanceAmount = Math.max(Math.round((Number(apvRows[0].balanceAmount || 0) - ownPending.base) * 100) / 100, 0);
    const paymentAmount = Number(amount || 0);

    if (paymentAmount <= 0) {
      await conn.rollback();
      return res.status(400).json({ message: "Payment amount must be greater than zero." });
    }

    if (paymentAmount > balanceAmount) {
      await conn.rollback();
      return res.status(400).json({
        message: `Payment amount cannot exceed APV balance of ${balanceAmount.toFixed(2)}.`,
      });
    }

    await conn.execute(
      `INSERT INTO transaction_applications
       (source_type, source_id, applied_type, applied_id, amount, application_date)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        "APV",
        sourceId,
        appliedType,
        appliedId,
        paymentAmount,
        applicationDate || new Date().toISOString().split("T")[0],
      ]
    );

    await updateApvPaymentStatus(conn, sourceId);

    await conn.commit();

    res.json({
      success: true,
      message: "Payment applied to APV successfully.",
    });
  } catch (err) {
    await conn.rollback();
    console.error("APPLY PAYMENT ERROR:", err);
    res.status(err.statusCode || 500).json({ message: err.statusCode ? err.message : "Failed to apply payment.", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  } finally {
    conn.release();
  }
});

// ===================== CV API =====================

app.get("/api/cv", authenticateToken, authorizePermission("TRANSACTIONS.CV", "VIEW"), async (req, res) => {
  try {
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);
    const [rows] = await pool.execute(`
      SELECT cv_headers.branch_id AS branchId,         cv_headers.id AS id,
        voucher_no AS voucherNo,
        payee_id AS payeeId,
        payee_name AS payeeName,
        DATE_FORMAT(transaction_date, '%Y-%m-%d') AS transactionDate,
        reference_no AS referenceNo,
        check_no AS checkNo,
        description,
        total_debit AS totalDebit,
        total_credit AS totalCredit,
        status,
        payment_method AS paymentMethod,
        bank_account_id AS bankAccountId,
        DATE_FORMAT(check_date, '%Y-%m-%d') AS checkDate,
        payment_reference AS paymentReference,
        DATE_FORMAT(payment_date, '%Y-%m-%d') AS paymentDate,
        cv_headers.currency_id AS currencyId,
        cur.currency_code AS currencyCode,
        cur.currency_symbol AS currencySymbol,
        snap.foreign_total AS foreignTotal
      FROM cv_headers
      LEFT JOIN currencies cur ON cur.id = cv_headers.currency_id
      LEFT JOIN transaction_currency_snapshots snap ON snap.transaction_type = 'CV' AND snap.transaction_id = cv_headers.id
      WHERE cv_headers.company_id = ? AND ${await TxBranch.visibleSql(req.user, companyId, "cv_headers")}
      ORDER BY cv_headers.id DESC
    `, [companyId]);

    res.json(rows);
  } catch (err) {
    console.error("GET CV ERROR:", err);
    res.status(500).json({ message: "Failed to load CV records" });
  }
});

app.post("/api/cv", authenticateToken, authorizePermission("TRANSACTIONS.CV", "CREATE"), async (req, res) => {
  const conn = await pool.getConnection();

  try {
    await conn.beginTransaction();

    const {
      voucherNo,
      payeeId,
      payeeName,
      transactionDate,
      referenceNo,
      checkNo,
      description,
      totalDebit,
      totalCredit,
      status,
      paymentMethod,
      bankAccountId,
      checkDate,
      lines: rawLines = [], // Phase 4F.2C: see stripRealizedFxLines below
      apvApplications = [],
      atcCode,
      taxWithheldAmount,
      payeeTin,
      currency,
    } = req.body;
    // Phase 4F.2C: realized-FX lines are system-generated from the allocations
    // (applyForeignSettlementToLines below) - a re-sent Draft's stored FX lines
    // are dropped here and regenerated, never taken from the client.
    const lines = stripRealizedFxLines(rawLines);

    const finalPayeeId = payeeId ?? req.body.supplierId ?? null;
    const finalPayeeName = payeeName || req.body.supplierName || "";
    const finalStatus = status || "Draft";
    PostingControl.assertDraftOnCreate("CV", finalStatus);
    assertWriteStatus(finalStatus); // Phase 7K
    const isPosting = String(finalStatus).toUpperCase() === "POSTED";

    const ewt = await resolveTaxWithholding(conn, {
      moduleLabel: "CV",
      atcCode,
      lines,
      totalCredit: Number(totalCredit) || 0,
      clientTaxWithheldAmount: taxWithheldAmount,
      vatKeyword: "input vat",
    });

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, currency?.companyId);
    await assertVoucherNoUnique(conn, { module: "CV", companyId, voucherNo });
    await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate, operation: "CREATE", user: req.user }, conn);
    assertRequiredTransactionLines(lines);
    // P0 TC1-084 (Option A): a posted CV that moves the AP control account must be
    // fully applied - there is no unapplied/advance-payment subledger.
    await ControlAmountService.assertControlAmountFullyApplied(conn, {
      type: "CV", lines, isPosting,
      appliedTotal: (apvApplications || []).reduce((sum, a) => sum + (Number(a.amount) || 0), 0),
    });
    const currencyResult = await TransactionCurrencyService.resolveTransactionCurrency({
      user: req.user, companyId, transactionType: "CV", transactionId: null, currencyPayload: currency,
      lines, grossAmount: Number(totalCredit) || 0, vatKeyword: "input vat", taxWithheldAmount: ewt.taxWithheldAmount,
      isPosting,
    });

    // R9: one validated set of payment fields (method, bank account, check
    // or transfer details) - see paymentDetailsService.
    const payment = await PaymentDetails.resolvePaymentDetails(conn, req.body, { isPosting });
    // P1: the CV party must be a SUPPLIER of this company (server-enforced, Drafts included).
    await TransactionPartyService.resolveTransactionParty(conn, { module: "CV", companyId, partyId: finalPayeeId });
    const txBranchId = await TxBranch.prepareCreate(conn, req.user, { companyId, body: req.body, partyIds: [finalPayeeId] }); // Phase C-1
    const [result] = await conn.execute(
      `INSERT INTO cv_headers(
        company_id,
        voucher_no,
        payee_id,
        payee_name,
        transaction_date,
        reference_no,
        check_no,
        description,
        total_debit,
        total_credit,
        status,
        payment_method,
        bank_account_id,
        check_date,
        payment_reference,
        payment_date,
        atc_code,
        tax_type,
        tax_rate,
        tax_withheld_amount,
        taxable_base,
        payee_tin,
        currency_id
      )
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        companyId,
        (normalizeVoucherNo(voucherNo) || ""),
        finalPayeeId,
        finalPayeeName,
        transactionDate || null,
        referenceNo || "",
        payment.checkNo,
        description || "",
        currencyResult.baseTotalDebit,
        currencyResult.baseTotalCredit,
        finalStatus,
        payment.paymentMethod,
        payment.bankAccountId,
        payment.checkDate,
        payment.paymentReference,
        payment.paymentDate,
        ewt.atcCode,
        ewt.taxType,
        ewt.taxRate,
        ewt.atcCode ? currencyResult.baseTotals.baseEwt : null,
        ewt.atcCode ? currencyResult.baseTotals.baseSubtotal : null,
        payeeTin || null,
        currencyResult.currencyId,
      ]
    );

    const cvId = result.insertId;
    await TxBranch.assign(conn, "cv_headers", cvId, txBranchId);

    for (const line of currencyResult.lines) {
      await conn.execute(
        `INSERT INTO cv_lines(
          cv_id,
          account_id,
          account_code,
          account_title,
          particulars,
          gen_ref,
          gen_name,
          debit,
          credit,
          foreign_debit,
          foreign_credit
        )
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        [
          cvId,
          line.accountId ?? null,
          line.accountCode || "",
          line.accountTitle || "",
          line.particulars || "",
          line.genRef || "",
          line.genName || "",
          line.baseDebit,
          line.baseCredit,
          line.foreignDebit,
          line.foreignCredit,
        ]
      );
    }

    const cvApplications = [];
    for (const appItem of apvApplications) {
      cvApplications.push(
        await applyApvPayment(conn, {
          appItem,
          appliedType: "CV",
          appliedId: cvId,
          paymentCurrencyCode: currencyResult.currencyCode,
          paymentExchangeRate: currencyResult.rateInfo.exchangeRate,
          baseCurrencyCode: currencyResult.baseCurrencyCode,
          fallbackDate: transactionDate,
          isPosting,
          companyId,
        })
      );
    }
    // Phase 4F.2C: realized FX is computed when the Draft is saved too, by the
    // same code, so the content the checker posts is the content the maker
    // prepared (and fingerprinted). Posting recomputes it from the same inputs:
    // unchanged -> identical; changed -> 409 POSTING_CONTENT_CHANGED. A Draft
    // whose FX account is not configured keeps its lines as entered; posting
    // it is refused with the clear 422 (applyApvPayment).
    const cvFxResult = await applyForeignSettlementToLines(conn, {
      headerTable: "cv_headers", lineTable: "cv_lines", lineIdCol: "cv_id",
      transactionId: cvId, applications: cvApplications, perspective: "PAYABLE",
      deferWhenAccountMissing: !isPosting,
    });
    await logFxSettlementAudit(conn, {
      req, moduleKey: "TRANSACTIONS.CV", appliedType: "CV", appliedId: cvId, companyId,
      applications: cvApplications, fxResult: isPosting ? cvFxResult : null, // Phase 4F.2C: a posting event only
    });

    await TransactionCurrencyService.saveSnapshot(conn, {
      companyId, transactionType: "CV", transactionId: cvId,
      currencyId: currencyResult.currencyId, currencyCode: currencyResult.currencyCode,
      baseCurrencyId: currencyResult.baseCurrencyId, baseCurrencyCode: currencyResult.baseCurrencyCode,
      rateInfo: currencyResult.rateInfo, foreignTotals: currencyResult.foreignTotals, baseTotals: currencyResult.baseTotals,
      userId: req.user.id, lockNow: isPosting,
    });

    // Phase 4: PAYMENT_APPLIED - curated, document-level summary of the
    // applications just created, mirroring OR CREATE's own PAYMENT_APPLIED
    // event and the existing logFxSettlementAudit summarization pattern.
    // cvApplications[i] pairs with apvApplications[i] at the same index
    // (possibly null when applyApvPayment skipped a raw entry).
    const cvAppliedPayments = apvApplications
      .map((appItem, i) => ({ appItem, result: cvApplications[i] }))
      .filter((p) => p.result)
      .map((p) => ({
        sourceType: p.appItem.sourceType === "AP_BEGINNING" ? "AP_BEGINNING" : "APV",
        sourceId: p.appItem.sourceId ?? p.appItem.apvId ?? null,
        amount: p.result.foreignAmountApplied,
        applicationDate: p.appItem.applicationDate || transactionDate,
      }));
    if (cvAppliedPayments.length > 0) {
      await logAudit(conn, {
        module: "TRANSACTIONS",
        entityType: "CV",
        entityId: cvId,
        companyId,
        action: "PAYMENT_APPLIED",
        description: `CV ${voucherNo} applied ${cvAppliedPayments.length} payment(s)`,
        afterData: { applications: cvAppliedPayments },
        user: req.user,
      });
    }

    // module/entityType: "TRANSACTIONS"/"CV" - matches CV's own existing
    // Cancel/Void/Reverse audit events, keeping CV's audit trail under one
    // consistent module value. CREATE only - APV application auditing is
    // described separately by PAYMENT_APPLIED above, not repeated here.
    await logAudit(conn, {
      module: "TRANSACTIONS",
      entityType: "CV",
      entityId: cvId,
      companyId,
      action: "CREATE",
      description: `CV ${voucherNo} created (${finalStatus})`,
      afterData: {
        voucherNo, payeeName: finalPayeeName, transactionDate, status: finalStatus,
        totalDebit: currencyResult.baseTotalDebit, totalCredit: currencyResult.baseTotalCredit,
        currencyCode: currencyResult.currencyCode,
      },
      user: req.user,
    });

    await PostingControl.recordCreated(conn, "CV", cvId, req.user);
    await conn.commit();

    res.json({
      success: true,
      id: cvId,
      message: "CV saved successfully",
    });
  } catch (err) {
    await conn.rollback();
    console.error("CREATE CV ERROR:", err);

    if (handleVoucherDupError(err, res)) return;
    res.status(err.statusCode || 500).json({
      message: err.message || "Failed to save CV",
      ...(err.statusCode && err.code ? { code: err.code } : {}),
    });
  } finally {
    conn.release();
  }
});

app.get("/api/cv/:id", authenticateToken, authorizePermission("TRANSACTIONS.CV", "VIEW"), async (req, res) => {
  try {
    const { id } = req.params;
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const [headers] = await pool.execute(
      `SELECT cv_headers.branch_id AS branchId,         id,
        voucher_no AS voucherNo,
        payee_id AS payeeId,
        payee_name AS payeeName,
        DATE_FORMAT(transaction_date, '%Y-%m-%d') AS transactionDate,
        reference_no AS referenceNo,
        check_no AS checkNo,
        description,
        remarks,
        total_debit AS totalDebit,
        total_credit AS totalCredit,
        status,
        payment_method AS paymentMethod,
        bank_account_id AS bankAccountId,
        DATE_FORMAT(check_date, '%Y-%m-%d') AS checkDate,
        payment_reference AS paymentReference,
        DATE_FORMAT(payment_date, '%Y-%m-%d') AS paymentDate,
        atc_code AS atcCode,
        tax_type AS taxType,
        tax_rate AS taxRate,
        tax_withheld_amount AS taxWithheldAmount,
        taxable_base AS taxableBase,
        payee_tin AS payeeTin,
        currency_id AS currencyId
      FROM cv_headers
      WHERE id = ? AND company_id = ?`,
      [id, companyId]
    );

    if (headers.length === 0) {
      return res.status(404).json({ message: "CV not found" });
    }

    const [lines] = await pool.execute(
      `SELECT
        id,
        cv_id AS cvId,
        account_id AS accountId,
        account_code AS accountCode,
        account_title AS accountTitle,
        particulars,
        debit,
        credit,
        gen_ref AS genRef,
        gen_name AS genName,
        foreign_debit AS foreignDebit,
        foreign_credit AS foreignCredit
      FROM cv_lines
      WHERE cv_id = ?
      ORDER BY id ASC`,
      [id]
    );

    const [applications] = await pool.execute(
      `SELECT
        id,
        source_type AS sourceType,
        source_id AS sourceId,
        applied_type AS appliedType,
        applied_id AS appliedId,
        amount,
        DATE_FORMAT(application_date, '%Y-%m-%d') AS applicationDate,
        source_currency_code AS sourceCurrencyCode,
        payment_currency_code AS paymentCurrencyCode,
        foreign_amount_applied AS foreignAmountApplied,
        source_exchange_rate AS sourceExchangeRate,
        payment_exchange_rate AS paymentExchangeRate,
        source_base_amount AS sourceBaseAmount,
        payment_base_amount AS paymentBaseAmount,
        fx_difference AS fxDifference,
        fx_direction AS fxDirection
      FROM transaction_applications
      WHERE applied_type = 'CV'
        AND applied_id = ?
      ORDER BY id DESC`,
      [id]
    );

    const currencySnapshot = await TransactionCurrencyService.getSnapshot("CV", id);
    // Phase 7K.1: derived reversed-state from the linked Posted reversing JV.
    const rev = await findPostedReversalJv(pool, { companyId, module: "CV", originalId: Number(id) });

    res.json({
      ...headers[0],
      lines,
      applications,
      currency: currencySnapshot,
      reversal: rev
        ? { reversed: true, reversedByVoucher: rev.voucherNo, reversalJvId: rev.id, reversalDate: rev.reversalDate }
        : { reversed: false },
    });
  } catch (err) {
    console.error("GET CV DETAILS ERROR:", err);
    res.status(500).json({ message: "Failed to load CV details" });
  }
});

app.put("/api/cv/:id", authenticateToken, authorizePermission("TRANSACTIONS.CV", "EDIT"), async (req, res) => {
  const conn = await pool.getConnection();

  try {
    const { id } = req.params;

    const {
      voucherNo,
      payeeId,
      payeeName,
      transactionDate,
      referenceNo,
      checkNo,
      description,
      totalDebit,
      totalCredit,
      status,
      paymentMethod,
      bankAccountId,
      checkDate,
      lines: rawLines = [], // Phase 4F.2C: see stripRealizedFxLines below
      apvApplications = [],
      atcCode,
      taxWithheldAmount,
      payeeTin,
      currency,
    } = req.body;
    // Phase 4F.2C: realized-FX lines are system-generated from the allocations
    // (applyForeignSettlementToLines below) - a re-sent Draft's stored FX lines
    // are dropped here and regenerated, never taken from the client.
    const lines = stripRealizedFxLines(rawLines);

    const finalPayeeId = payeeId ?? req.body.supplierId ?? null;
    const finalPayeeName = payeeName || req.body.supplierName || "";
    const finalStatus = status || "Draft";
    assertWriteStatus(finalStatus); // Phase 7K
    const isPosting = String(finalStatus).toUpperCase() === "POSTED";

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, currency?.companyId);
    await assertVoucherNoUnique(conn, { module: "CV", companyId, voucherNo, excludeId: id });

    await conn.beginTransaction();

    const [ownerRows] = await conn.execute("SELECT company_id, transaction_date, status, voucher_no, payee_name, total_debit, total_credit FROM cv_headers WHERE id = ?", [id]);
    if (!ownerRows.length || ownerRows[0].company_id !== companyId) {
      await conn.rollback();
      return res.status(404).json({ message: "CV not found" });
    }
    // Phase 7A.1: a Posted CV cannot be freely edited (see the matching OR
    // comment above - the settlement side-effect on a source APV is a
    // separate call path, unaffected by this guard).
    if (String(ownerRows[0].status).toUpperCase() === "POSTED") {
      await conn.rollback();
      return res.status(409).json({ message: "Posted transactions cannot be edited.", code: "TRANSACTION_ALREADY_POSTED" });
    }
    // Phase 7K: a Cancelled or Void CV is terminal - not generally editable.
    if (["CANCELLED", "VOID"].includes(String(ownerRows[0].status).toUpperCase())) {
      await conn.rollback();
      return res.status(409).json({ message: `This CV is ${ownerRows[0].status} and cannot be edited.`, code: "TRANSACTION_NOT_EDITABLE" });
    }
    const existingDateISO = AccountingPeriodService.toDateOnly(ownerRows[0].transaction_date);
    await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate: existingDateISO, operation: "EDIT", user: req.user }, conn);
    if (transactionDate && transactionDate !== existingDateISO) {
      await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate, operation: "EDIT", user: req.user }, conn);
    }

    // Reverse the payment effects of this CV's previous applications before
    // the edited ones are saved, mirroring the OR PUT handler's approach.
    const [oldApplications] = await conn.execute(
      `SELECT
         source_type AS sourceType,
         source_id AS sourceId,
         amount,
         DATE_FORMAT(application_date, '%Y-%m-%d') AS applicationDate
       FROM transaction_applications
       WHERE applied_type = 'CV'
         AND applied_id = ?`,
      [id]
    );

    // Phase 4: PAYMENT_UNAPPLIED - curated, document-level summary of the
    // applications about to be removed, using the oldApplications rows just
    // loaded (no extra query). Only fires when there actually were old
    // applications to remove. Mirrors OR EDIT's own PAYMENT_UNAPPLIED event.
    if (oldApplications.length > 0) {
      await logAudit(conn, {
        module: "TRANSACTIONS",
        entityType: "CV",
        entityId: Number(id),
        companyId,
        action: "PAYMENT_UNAPPLIED",
        description: `CV ${ownerRows[0].voucher_no} removed ${oldApplications.length} payment(s)`,
        beforeData: {
          applications: oldApplications.map((a) => ({
            sourceType: a.sourceType,
            sourceId: a.sourceId,
            amount: a.amount,
            applicationDate: a.applicationDate,
          })),
        },
        user: req.user,
      });
    }

    const postingGate = await PostingControl.beginEdit(conn, { module: "CV", id: req.params.id, user: req.user, finalStatus });
    await conn.execute(
      `DELETE FROM transaction_applications
       WHERE applied_type = 'CV'
         AND applied_id = ?`,
      [id]
    );

    // Phase 4F.2B (Commit B): only a POSTED CV settles a beginning balance, and
    // this route edits only a Draft (a Posted CV is refused above) - so its
    // old rows were intended allocations that never moved the stored paid
    // amount; nothing to give back. (Guarded on the stored status anyway.)
    if (String(ownerRows[0].status).toUpperCase() === "POSTED") {
      for (const oldItem of oldApplications) {
        if (oldItem.sourceType === "AP_BEGINNING") await unsettleApBeginning(conn, oldItem.sourceId, Number(oldItem.amount || 0));
      }
    }

    for (const oldItem of oldApplications) {
      if (oldItem.sourceType === "APV") {
        await updateApvPaymentStatus(conn, oldItem.sourceId);
      }
    }

    const ewt = await resolveTaxWithholding(conn, {
      moduleLabel: "CV",
      atcCode,
      lines,
      totalCredit: Number(totalCredit) || 0,
      clientTaxWithheldAmount: taxWithheldAmount,
      vatKeyword: "input vat",
    });

    assertRequiredTransactionLines(lines);
    // P0 TC1-084 (Option A): a posted CV that moves the AP control account must be
    // fully applied - there is no unapplied/advance-payment subledger.
    await ControlAmountService.assertControlAmountFullyApplied(conn, {
      type: "CV", lines, isPosting,
      appliedTotal: (apvApplications || []).reduce((sum, a) => sum + (Number(a.amount) || 0), 0),
    });
    const currencyResult = await TransactionCurrencyService.resolveTransactionCurrency({
      user: req.user, companyId, transactionType: "CV", transactionId: Number(id), currencyPayload: currency,
      lines, grossAmount: Number(totalCredit) || 0, vatKeyword: "input vat", taxWithheldAmount: ewt.taxWithheldAmount,
      isPosting,
    });

    // R9: one validated set of payment fields (method, bank account, check
    // or transfer details) - see paymentDetailsService.
    const payment = await PaymentDetails.resolvePaymentDetails(conn, req.body, { isPosting });
    const paymentBefore = await PaymentDetails.loadPaymentDetails(conn, "cv_headers", id);
    // P1: the CV party must be a SUPPLIER of this company (server-enforced, Drafts included).
    await TransactionPartyService.resolveTransactionParty(conn, { module: "CV", companyId, partyId: finalPayeeId, existing: { table: "cv_headers", column: "payee_id", id } });
    await TxBranch.enforceUpdate(conn, req.user, { table: "cv_headers", id, companyId, body: req.body, partyIds: [finalPayeeId], status: req.body?.status }); // Phase C-1
    await conn.execute(
      `UPDATE cv_headers SET
         voucher_no = ?,
         payee_id = ?,
         payee_name = ?,
         transaction_date = ?,
         reference_no = ?,
         check_no = ?,
         description = ?,
         total_debit = ?,
         total_credit = ?,
         status = ?,
         payment_method = ?,
         bank_account_id = ?,
         check_date = ?,
         payment_reference = ?,
         payment_date = ?,
         atc_code = ?,
         tax_type = ?,
         tax_rate = ?,
         tax_withheld_amount = ?,
         taxable_base = ?,
         payee_tin = ?,
         currency_id = ?
       WHERE id = ? AND company_id = ?`,
      [
        (normalizeVoucherNo(voucherNo) || ""),
        finalPayeeId,
        finalPayeeName,
        transactionDate || null,
        referenceNo || "",
        payment.checkNo,
        description || "",
        currencyResult.baseTotalDebit,
        currencyResult.baseTotalCredit,
        finalStatus,
        payment.paymentMethod,
        payment.bankAccountId,
        payment.checkDate,
        payment.paymentReference,
        payment.paymentDate,
        ewt.atcCode,
        ewt.taxType,
        ewt.taxRate,
        ewt.atcCode ? currencyResult.baseTotals.baseEwt : null,
        ewt.atcCode ? currencyResult.baseTotals.baseSubtotal : null,
        payeeTin || null,
        currencyResult.currencyId,
        id,
        companyId,
      ]
    );
    await PaymentDetails.auditPaymentChange(conn, {
      module: "TRANSACTIONS", entityType: "CV", entityId: Number(id), companyId,
      label: `CV ${normalizeVoucherNo(voucherNo) || ""}`, before: paymentBefore, after: payment, user: req.user,
    });

    await conn.execute("DELETE FROM cv_lines WHERE cv_id = ?", [id]);

    for (const line of currencyResult.lines) {
      await conn.execute(
        `INSERT INTO cv_lines(
          cv_id,
          account_id,
          account_code,
          account_title,
          particulars,
          gen_ref,
          gen_name,
          debit,
          credit,
          foreign_debit,
          foreign_credit
        )
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        [
          id,
          line.accountId ?? null,
          line.accountCode || "",
          line.accountTitle || "",
          line.particulars || "",
          line.genRef || "",
          line.genName || "",
          line.baseDebit,
          line.baseCredit,
          line.foreignDebit,
          line.foreignCredit,
        ]
      );
    }

    const cvApplications = [];
    for (const appItem of apvApplications) {
      cvApplications.push(
        await applyApvPayment(conn, {
          appItem,
          appliedType: "CV",
          appliedId: Number(id),
          paymentCurrencyCode: currencyResult.currencyCode,
          paymentExchangeRate: currencyResult.rateInfo.exchangeRate,
          baseCurrencyCode: currencyResult.baseCurrencyCode,
          fallbackDate: transactionDate,
          isPosting,
          companyId,
        })
      );
    }
    // Phase 4F.2C: realized FX is computed when the Draft is saved too, by the
    // same code, so the content the checker posts is the content the maker
    // prepared (and fingerprinted). Posting recomputes it from the same inputs:
    // unchanged -> identical; changed -> 409 POSTING_CONTENT_CHANGED. A Draft
    // whose FX account is not configured keeps its lines as entered; posting
    // it is refused with the clear 422 (applyApvPayment).
    const cvFxResult = await applyForeignSettlementToLines(conn, {
      headerTable: "cv_headers", lineTable: "cv_lines", lineIdCol: "cv_id",
      transactionId: Number(id), applications: cvApplications, perspective: "PAYABLE",
      deferWhenAccountMissing: !isPosting,
    });
    await logFxSettlementAudit(conn, {
      req, moduleKey: "TRANSACTIONS.CV", appliedType: "CV", appliedId: Number(id), companyId,
      applications: cvApplications, fxResult: isPosting ? cvFxResult : null, // Phase 4F.2C: a posting event only
    });

    await TransactionCurrencyService.saveSnapshot(conn, {
      companyId, transactionType: "CV", transactionId: Number(id),
      currencyId: currencyResult.currencyId, currencyCode: currencyResult.currencyCode,
      baseCurrencyId: currencyResult.baseCurrencyId, baseCurrencyCode: currencyResult.baseCurrencyCode,
      rateInfo: currencyResult.rateInfo, foreignTotals: currencyResult.foreignTotals, baseTotals: currencyResult.baseTotals,
      userId: req.user.id, lockNow: isPosting,
    });

    // Phase 4: PAYMENT_APPLIED - the reapply counterpart to the
    // PAYMENT_UNAPPLIED event above, describing the NEW application set.
    // cvApplications[i] pairs with apvApplications[i] at the same index
    // (possibly null when applyApvPayment skipped a raw entry).
    const cvEditAppliedPayments = apvApplications
      .map((appItem, i) => ({ appItem, result: cvApplications[i] }))
      .filter((p) => p.result)
      .map((p) => ({
        sourceType: p.appItem.sourceType === "AP_BEGINNING" ? "AP_BEGINNING" : "APV",
        sourceId: p.appItem.sourceId ?? p.appItem.apvId ?? null,
        amount: p.result.foreignAmountApplied,
        applicationDate: p.appItem.applicationDate || transactionDate || existingDateISO,
      }));
    if (cvEditAppliedPayments.length > 0) {
      await logAudit(conn, {
        module: "TRANSACTIONS",
        entityType: "CV",
        entityId: Number(id),
        companyId,
        action: "PAYMENT_APPLIED",
        description: `CV ${normalizeVoucherNo(voucherNo) || ""} applied ${cvEditAppliedPayments.length} payment(s)`,
        afterData: { applications: cvEditAppliedPayments },
        user: req.user,
      });
    }

    // Document-level EDIT audit only - the apvApplications
    // reversal/reapply above is described separately by the
    // PAYMENT_UNAPPLIED/PAYMENT_APPLIED events above, not repeated here.
    // module/entityType match CV's own existing Cancel/Void/Reverse/
    // Delete/Create audit events.
    await logAudit(conn, {
      module: "TRANSACTIONS",
      entityType: "CV",
      entityId: Number(id),
      companyId,
      // Phase 4C: the request that moves the Draft to Posted is recorded as
      // POST (one event - this one); every other save stays EDIT. Decided by
      // the posting gate under the row lock; if the post is then refused
      // (postingGate.finish) this row rolls back with the transaction.
      action: postingGate.isPosting ? "POST" : "EDIT",
      description: `CV ${normalizeVoucherNo(voucherNo) || ""} ${postingGate.isPosting ? "posted" : "edited"}`,
      beforeData: {
        voucherNo: ownerRows[0].voucher_no,
        payeeName: ownerRows[0].payee_name,
        transactionDate: existingDateISO,
        status: ownerRows[0].status,
        totalDebit: ownerRows[0].total_debit,
        totalCredit: ownerRows[0].total_credit,
      },
      afterData: {
        voucherNo: normalizeVoucherNo(voucherNo) || "",
        payeeName: finalPayeeName,
        transactionDate: transactionDate || existingDateISO,
        status: finalStatus,
        totalDebit: currencyResult.baseTotalDebit,
        totalCredit: currencyResult.baseTotalCredit,
        currencyCode: currencyResult.currencyCode,
      },
      user: req.user,
    });

    await postingGate.finish(conn);
    await conn.commit();

    res.json({
      success: true,
      message: "CV updated successfully",
    });
  } catch (err) {
    await conn.rollback();
    console.error("UPDATE CV ERROR:", err);

    if (handleVoucherDupError(err, res)) return;

    res.status(err.statusCode || 500).json({ message: err.message || "Failed to update CV", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  } finally {
    conn.release();
  }
});

// POST /api/cv/:id/cancel  - Draft CV -> Cancelled. Unwinds this CV's
// settlement (transaction_applications) and recomputes affected APV /
// AP_BEGINNING balances via the same logic PUT /api/cv/:id already uses.
// Retains header + lines + history. Period lock is not applied to a Draft
// cancel (no recognized ledger effect).
app.post("/api/cv/:id/cancel", authenticateToken, authorizePermission("TRANSACTIONS.CV", "DELETE"), async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const { id } = req.params;
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId || req.body?.companyId);
    const reason = assertReason(req.body?.reason);

    await conn.beginTransaction();
    const [rows] = await conn.execute(
      "SELECT company_id, status, voucher_no FROM cv_headers WHERE id = ? FOR UPDATE",
      [id]
    );
    if (!rows.length || rows[0].company_id !== companyId) {
      await conn.rollback();
      return res.status(404).json({ message: "CV not found" });
    }
    const prev = String(rows[0].status || "");
    const prevUp = prev.toUpperCase();
    if (prevUp === "CANCELLED") {
      await conn.rollback();
      return res.status(409).json({ message: "This CV is already cancelled.", code: "TRANSACTION_ALREADY_CANCELLED" });
    }
    if (prevUp === "VOID") {
      await conn.rollback();
      return res.status(409).json({ message: "A voided CV cannot be cancelled.", code: "TRANSACTION_NOT_EDITABLE" });
    }
    if (prevUp === "POSTED") {
      await conn.rollback();
      return res.status(409).json({ message: "A posted CV cannot be cancelled. Use Void instead.", code: "TRANSACTION_ALREADY_POSTED" });
    }

    const unwind = await unwindCvApplications(conn, Number(id));
    await conn.execute("UPDATE cv_headers SET status = ? WHERE id = ? AND company_id = ?", [CANCELLED, id, companyId]);
    await logAudit(conn, {
      module: "TRANSACTIONS", entityType: "CV", entityId: Number(id), companyId, action: "CANCEL",
      description: `Cancelled CV ${rows[0].voucher_no || id}. Reason: ${reason}`.slice(0, 500),
      beforeData: { status: prev }, afterData: { status: CANCELLED, reason, ...unwind },
      user: { ...req.user, ...requestMeta(req) },
    });
    await conn.commit();
    res.json({ success: true, id: Number(id), status: CANCELLED, ...unwind });
  } catch (err) {
    await conn.rollback();
    console.error("CANCEL CV ERROR:", err);
    res.status(err.statusCode || 500).json({ message: err.statusCode ? err.message : "Failed to cancel CV", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  } finally {
    conn.release();
  }
});

// POST /api/cv/:id/void  - Posted CV -> Void. Unwinds settlement (reopens
// the APV payables it paid), retains all history, ledger reports stop
// recognizing it (POSTED-only). CLOSED original period -> REVERSAL_REQUIRED.
app.post("/api/cv/:id/void", authenticateToken, authorizePermission("TRANSACTIONS.CV", "VOID"), async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const { id } = req.params;
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId || req.body?.companyId);
    const reason = assertReason(req.body?.reason);

    await conn.beginTransaction();
    // Phase 4D: claim the document without queueing (concurrent Void / Reverse -> 409 TRANSACTION_BUSY)
    const rows = await ReversalGuard.lockDocumentForChange(conn, "SELECT company_id, status, voucher_no, transaction_date FROM cv_headers WHERE id = ?", [id], "CV");
    if (!rows.length || rows[0].company_id !== companyId) {
      await conn.rollback();
      return res.status(404).json({ message: "CV not found" });
    }
    const prev = String(rows[0].status || "");
    const prevUp = prev.toUpperCase();
    if (prevUp === "VOID") {
      await conn.rollback();
      return res.status(409).json({ message: "This CV is already void.", code: "TRANSACTION_ALREADY_VOIDED" });
    }
    if (prevUp === "CANCELLED") {
      await conn.rollback();
      return res.status(409).json({ message: "A cancelled CV cannot be voided.", code: "TRANSACTION_NOT_EDITABLE" });
    }
    if (prevUp !== "POSTED") {
      await conn.rollback();
      return res.status(409).json({ message: "Only a Posted CV can be voided. Cancel the Draft instead.", code: "TRANSACTION_NOT_POSTED" });
    }
    await PostingControl.assertCanReverse(conn, { module: "CV", id, user: req.user }); // Maker-Checker R1
    // Phase 4D: a reversed CV stays Posted - voiding it too would remove its effect twice.
    await ReversalGuard.assertNotReversed(conn, { module: "CV", companyId, id });

    const dateISO = AccountingPeriodService.toDateOnly(rows[0].transaction_date);
    await assertVoidPeriodOrReversalRequired(conn, { companyId, transactionDate: dateISO, user: req.user });
    // Phase 4D: never change a deposit slip or a bank reconciliation that records this CV
    await ReversalGuard.assertBankReconciliationAllows(conn, { module: "CV", companyId, id: Number(id), operation: "VOID", effectiveDate: dateISO });

    const unwind = await unwindCvApplications(conn, Number(id));
    await conn.execute("UPDATE cv_headers SET status = ? WHERE id = ? AND company_id = ?", [VOID, id, companyId]);
    await logAudit(conn, {
      module: "TRANSACTIONS", entityType: "CV", entityId: Number(id), companyId, action: "VOID",
      description: `Voided CV ${rows[0].voucher_no || id}. Reason: ${reason}`.slice(0, 500),
      beforeData: { status: prev }, afterData: { status: VOID, reason, ...unwind },
      user: { ...req.user, ...requestMeta(req) },
    });
    await conn.commit();
    res.json({ success: true, id: Number(id), status: VOID, ...unwind });
  } catch (err) {
    await conn.rollback();
    console.error("VOID CV ERROR:", err);
    res.status(err.statusCode || 500).json({ message: err.statusCode ? err.message : "Failed to void CV", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  } finally {
    conn.release();
  }
});

// POST /api/cv/:id/reverse - closed-period Posted CV -> a Posted reversing
// JV dated today, PLUS the settlement is unwound (transaction_applications
// removed, AP_BEGINNING restored, APV payment status recomputed) in the
// SAME transaction. Original CV stays Posted. Requires TRANSACTIONS.CV/VOID.
app.post("/api/cv/:id/reverse", authenticateToken, authorizePermission("TRANSACTIONS.CV", "VOID"), async (req, res) => {
  const conn = await pool.getConnection();
  try {
    const { id } = req.params;
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId || req.body?.companyId);
    const reason = assertReason(req.body?.reason);

    await conn.beginTransaction();
    // Phase 4D: claim the document without queueing (concurrent Void / Reverse -> 409 TRANSACTION_BUSY)
    const rows = await ReversalGuard.lockDocumentForChange(conn, "SELECT id, company_id, status, voucher_no, transaction_date, payee_name AS party_name, currency_id, total_debit, total_credit FROM cv_headers WHERE id = ?", [id], "CV");
    if (!rows.length || rows[0].company_id !== companyId) {
      await conn.rollback();
      return res.status(404).json({ message: "CV not found" });
    }
    const original = rows[0];
    const prevUp = String(original.status || "").toUpperCase();
    if (prevUp === "VOID" || prevUp === "CANCELLED") {
      await conn.rollback();
      return res.status(409).json({ message: `A ${original.status} CV cannot be reversed.`, code: "TRANSACTION_NOT_EDITABLE" });
    }
    if (prevUp !== "POSTED") {
      await conn.rollback();
      return res.status(409).json({ message: "Only a Posted CV can be reversed.", code: "TRANSACTION_NOT_POSTED" });
    }
    await PostingControl.assertCanReverse(conn, { module: "CV", id, user: req.user }); // Maker-Checker R1
    const existing = await findPostedReversalJv(conn, { companyId, module: "CV", originalId: Number(id) });
    if (existing) {
      await conn.rollback();
      return res.status(409).json({
        message: `This CV was already reversed by ${existing.voucherNo}.`,
        code: "TRANSACTION_ALREADY_REVERSED", reversalJvId: existing.id, reversalVoucher: existing.voucherNo,
      });
    }

    const reversalDate = AccountingPeriodService.toDateOnly(new Date());
    await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate: reversalDate, operation: "REVERSE", user: req.user }, conn);
    // Phase 4D: never change a deposit slip or a bank reconciliation that records this CV
    await ReversalGuard.assertBankReconciliationAllows(conn, { module: "CV", companyId, id: Number(id), operation: "REVERSE", effectiveDate: reversalDate });

    const result = await performReversal(conn, { module: "CV", companyId, original, reason, user: req.user, reversalDate });

    // Phase 4F.2B (Commit A): unwind AFTER the reversing JV exists (same
    // transaction, the CV row still locked) so each removed application is
    // archived with the reversing JV and its effective (reversal) date.
    const unwind = await unwindCvApplications(conn, Number(id), {
      effectiveUntil: reversalDate, reversalJvId: result.reversalJvId, userId: req.user?.id ?? null,
    });

    await logAudit(conn, {
      module: "TRANSACTIONS", entityType: "CV", entityId: Number(id), companyId, action: "REVERSE",
      description: `Reversed CV ${original.voucher_no} via JV ${result.reversalVoucherNo} dated ${reversalDate}. Reason: ${reason}`.slice(0, 500),
      beforeData: { status: "Posted" },
      afterData: {
        status: "Posted", reversalJvId: result.reversalJvId, reversalVoucher: result.reversalVoucherNo,
        reversalDate, reason, ...unwind,
      },
      user: { ...req.user, ...requestMeta(req) },
    });
    await conn.commit();
    res.json({ success: true, id: Number(id), status: "Posted", reversalJvId: result.reversalJvId, reversalVoucher: result.reversalVoucherNo, reversalDate, ...unwind });
  } catch (err) {
    await conn.rollback();
    console.error("REVERSE CV ERROR:", err);
    if (handleVoucherDupError(err, res)) return;
    res.status(err.statusCode || 500).json({ message: err.statusCode ? err.message : "Failed to reverse CV", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  } finally {
    conn.release();
  }
});

// ===================== JV (JOURNAL VOUCHER) API =====================
// The frontend has no dedicated "post" action - Draft/Posted is embedded in the
// same create/update payload (handleSave(status) in TransactionFormLayout.jsx),
// so these routes follow that same shape rather than adding a separate endpoint.

app.get("/api/jv", authenticateToken, authorizePermission("TRANSACTIONS.JV", "VIEW"), async (req, res) => {
  try {
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);
    const [rows] = await pool.execute(`
      SELECT jv_headers.branch_id AS branchId,         jv_headers.id AS id,
        voucher_no AS voucherNo,
        DATE_FORMAT(transaction_date, '%Y-%m-%d') AS transactionDate,
        reference_no AS referenceNo,
        prepared_for AS preparedFor,
        description,
        total_debit AS totalDebit,
        total_credit AS totalCredit,
        status,
        jv_headers.currency_id AS currencyId,
        cur.currency_code AS currencyCode,
        cur.currency_symbol AS currencySymbol,
        snap.foreign_total AS foreignTotal
      FROM jv_headers
      LEFT JOIN currencies cur ON cur.id = jv_headers.currency_id
      LEFT JOIN transaction_currency_snapshots snap ON snap.transaction_type = 'JV' AND snap.transaction_id = jv_headers.id
      WHERE jv_headers.company_id = ? AND ${await TxBranch.visibleSql(req.user, companyId, "jv_headers")}
      ORDER BY jv_headers.id DESC
    `, [companyId]);

    res.json(rows);
  } catch (err) {
    console.error("GET JV ERROR:", err);
    res.status(500).json({ message: "Failed to load JV records" });
  }
});

app.post("/api/jv", authenticateToken, authorizePermission("TRANSACTIONS.JV", "CREATE"), async (req, res) => {
  const conn = await pool.getConnection();

  try {
    const {
      voucherNo,
      supplierName,
      customerName,
      transactionDate,
      referenceNo,
      description,
      remarks,
      status,
      lines = [],
      currency,
    } = req.body;

    const preparedFor = req.body.preparedFor || supplierName || customerName || "";
    const finalStatus = status || "Draft";
    PostingControl.assertDraftOnCreate("JV", finalStatus);
    const userId = req.user?.id || null;
    const isPosting = finalStatus === "Posted";

    // Backend authority (section 30/31): the gross total comes from summing
    // the submitted lines, never the client-computed totalDebit/totalCredit.
    assertRequiredTransactionLines(lines);
    const grossAmount = lines.reduce((sum, line) => sum + (Number(line.debit) || 0), 0);

    await conn.beginTransaction();

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, currency?.companyId);
    const txBranchId = await TxBranch.prepareCreate(conn, req.user, { companyId, body: req.body, partyIds: [] }); // Phase C-1
    await assertVoucherNoUnique(conn, { module: "JV", companyId, voucherNo });
    await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate, operation: "CREATE", user: req.user }, conn);
    const currencyResult = await TransactionCurrencyService.resolveTransactionCurrency({
      user: req.user, companyId, transactionType: "JV", transactionId: null, currencyPayload: currency,
      lines, grossAmount, vatKeyword: "vat", taxWithheldAmount: 0, isPosting,
    });

    const [result] = await conn.execute(
      `INSERT INTO jv_headers(
        company_id,
        voucher_no,
        transaction_date,
        reference_no,
        prepared_for,
        description,
        remarks,
        total_debit,
        total_credit,
        status,
        created_by,
        posted_by,
        posted_at,
        currency_id
      )
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        companyId,
        (normalizeVoucherNo(voucherNo) || ""),
        transactionDate || null,
        referenceNo || "",
        preparedFor,
        description || "",
        remarks || "",
        currencyResult.baseTotalDebit,
        currencyResult.baseTotalCredit,
        finalStatus,
        userId,
        isPosting ? userId : null,
        isPosting ? new Date() : null,
        currencyResult.currencyId,
      ]
    );

    const jvId = result.insertId;
    await TxBranch.assign(conn, "jv_headers", jvId, txBranchId);

    for (const line of currencyResult.lines) {
      await conn.execute(
        `INSERT INTO jv_lines(
          jv_id,
          account_id,
          account_code,
          account_title,
          particulars,
          gen_ref,
          gen_name,
          debit,
          credit,
          foreign_debit,
          foreign_credit
        )
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        [
          jvId,
          line.accountId ?? null,
          line.accountCode || "",
          line.accountTitle || "",
          line.particulars || "",
          line.genRef || "",
          line.genName || "",
          line.baseDebit,
          line.baseCredit,
          line.foreignDebit,
          line.foreignCredit,
        ]
      );
    }

    await TransactionCurrencyService.saveSnapshot(conn, {
      companyId, transactionType: "JV", transactionId: jvId,
      currencyId: currencyResult.currencyId, currencyCode: currencyResult.currencyCode,
      baseCurrencyId: currencyResult.baseCurrencyId, baseCurrencyCode: currencyResult.baseCurrencyCode,
      rateInfo: currencyResult.rateInfo, foreignTotals: currencyResult.foreignTotals, baseTotals: currencyResult.baseTotals,
      userId: req.user.id, lockNow: isPosting,
    });

    await logAudit(conn, {
      module: "JV",
      entityType: "JV",
      entityId: jvId,
      companyId,
      action: isPosting ? "POST" : "CREATE",
      description:
        isPosting
          ? `JV ${voucherNo} created and posted`
          : `JV ${voucherNo} created (${finalStatus})`,
      afterData: {
        voucherNo, preparedFor, transactionDate, status: finalStatus,
        totalDebit: currencyResult.baseTotalDebit, totalCredit: currencyResult.baseTotalCredit,
        currencyCode: currencyResult.currencyCode,
      },
      user: req.user,
    });

    await PostingControl.recordCreated(conn, "JV", jvId, req.user);
    await conn.commit();

    res.json({
      success: true,
      id: jvId,
      message: "JV saved successfully",
    });
  } catch (err) {
    await conn.rollback();
    console.error("CREATE JV ERROR:", err);

    if (handleVoucherDupError(err, res)) return;

    res.status(err.statusCode || 500).json({ message: err.message || "Failed to save JV", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  } finally {
    conn.release();
  }
});

app.get("/api/jv/:id", authenticateToken, authorizePermission("TRANSACTIONS.JV", "VIEW"), async (req, res) => {
  try {
    const { id } = req.params;
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const [headers] = await pool.execute(
      `SELECT jv_headers.branch_id AS branchId,         id,
        voucher_no AS voucherNo,
        DATE_FORMAT(transaction_date, '%Y-%m-%d') AS transactionDate,
        reference_no AS referenceNo,
        prepared_for AS preparedFor,
        description,
        remarks,
        total_debit AS totalDebit,
        total_credit AS totalCredit,
        status,
        currency_id AS currencyId,
        source_module AS sourceModule,
        source_reference_id AS sourceReferenceId
      FROM jv_headers
      WHERE id = ? AND company_id = ?`,
      [id, companyId]
    );

    if (headers.length === 0) {
      return res.status(404).json({ message: "JV not found" });
    }

    const [lines] = await pool.execute(
      `SELECT
        id,
        jv_id AS jvId,
        account_id AS accountId,
        account_code AS accountCode,
        account_title AS accountTitle,
        particulars,
        debit,
        credit,
        gen_ref AS genRef,
        gen_name AS genName,
        foreign_debit AS foreignDebit,
        foreign_credit AS foreignCredit
      FROM jv_lines
      WHERE jv_id = ?
      ORDER BY id ASC`,
      [id]
    );

    const currencySnapshot = await TransactionCurrencyService.getSnapshot("JV", id);
    const rev = await findPostedReversalJv(pool, { companyId, module: "JV", originalId: Number(id) }); // Phase 4E
    const reversal = rev
      ? { reversed: true, reversedByVoucher: rev.voucherNo, reversalJvId: rev.id, reversalDate: rev.reversalDate }
      : { reversed: false };

    res.json({
      ...headers[0],
      lines,
      currency: currencySnapshot,
      reversal,
    });
  } catch (err) {
    sendRouteError(res, err, "GET JV DETAILS ERROR", "Failed to load JV details"); // D1: a refusal keeps its 403/404
  }
});

app.put("/api/jv/:id", authenticateToken, authorizePermission("TRANSACTIONS.JV", "EDIT"), async (req, res) => {
  const conn = await pool.getConnection();

  try {
    const { id } = req.params;

    const {
      voucherNo,
      supplierName,
      customerName,
      transactionDate,
      referenceNo,
      description,
      remarks,
      status,
      lines = [],
      currency,
    } = req.body;

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, currency?.companyId);
    await TxBranch.enforceUpdate(conn, req.user, { table: "jv_headers", id, companyId, body: req.body, partyIds: [], status: req.body?.status }); // Phase C-1
    await assertVoucherNoUnique(conn, { module: "JV", companyId, voucherNo, excludeId: id });

    const [existing] = await conn.execute(
      "SELECT status, posted_by, posted_at, company_id AS companyId, transaction_date AS transactionDate FROM jv_headers WHERE id = ?",
      [id]
    );

    if (existing.length === 0 || existing[0].companyId !== companyId) {
      return res.status(404).json({ message: "JV not found" });
    }

    const preparedFor = req.body.preparedFor || supplierName || customerName || "";
    const finalStatus = status || "Draft";
    const userId = req.user?.id || null;
    const wasAlreadyPosted = existing[0].status === "Posted";
    // Phase 7A.1: Posted transactions cannot be freely edited - an
    // accounting-integrity rule based on the STORED status (wasAlreadyPosted
    // above), never the incoming payload's status, so a client cannot
    // "unpost" a transaction by submitting status:"Draft".
    if (wasAlreadyPosted) {
      return res.status(409).json({ message: "Posted transactions cannot be edited.", code: "TRANSACTION_ALREADY_POSTED" });
    }
    const isPosting = finalStatus === "Posted";

    // Preserve the original posted_by/posted_at if it was already Posted and stays
    // Posted through this edit - only set them fresh on the Draft->Posted transition.
    const nextPostedBy =
      isPosting ? (wasAlreadyPosted ? existing[0].posted_by : userId) : null;
    const nextPostedAt =
      isPosting ? (wasAlreadyPosted ? existing[0].posted_at : new Date()) : null;

    assertRequiredTransactionLines(lines);
    const grossAmount = lines.reduce((sum, line) => sum + (Number(line.debit) || 0), 0);

    await conn.beginTransaction();

    const existingDateISO = AccountingPeriodService.toDateOnly(existing[0].transactionDate);
    await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate: existingDateISO, operation: "EDIT", user: req.user }, conn);
    if (transactionDate && transactionDate !== existingDateISO) {
      await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate, operation: "EDIT", user: req.user }, conn);
    }

    const currencyResult = await TransactionCurrencyService.resolveTransactionCurrency({
      user: req.user, companyId, transactionType: "JV", transactionId: Number(id), currencyPayload: currency,
      lines, grossAmount, vatKeyword: "vat", taxWithheldAmount: 0, isPosting,
    });

    const postingGate = await PostingControl.beginEdit(conn, { module: "JV", id: req.params.id, user: req.user, finalStatus });
    await conn.execute(
      `UPDATE jv_headers SET
        voucher_no = ?,
        transaction_date = ?,
        reference_no = ?,
        prepared_for = ?,
        description = ?,
        remarks = ?,
        total_debit = ?,
        total_credit = ?,
        status = ?,
        posted_by = ?,
        posted_at = ?,
        currency_id = ?
      WHERE id = ? AND company_id = ?`,
      [
        (normalizeVoucherNo(voucherNo) || ""),
        transactionDate || null,
        referenceNo || "",
        preparedFor,
        description || "",
        remarks || "",
        currencyResult.baseTotalDebit,
        currencyResult.baseTotalCredit,
        finalStatus,
        nextPostedBy,
        nextPostedAt,
        currencyResult.currencyId,
        id,
        companyId,
      ]
    );

    await conn.execute("DELETE FROM jv_lines WHERE jv_id = ?", [id]);

    for (const line of currencyResult.lines) {
      await conn.execute(
        `INSERT INTO jv_lines(
          jv_id,
          account_id,
          account_code,
          account_title,
          particulars,
          gen_ref,
          gen_name,
          debit,
          credit,
          foreign_debit,
          foreign_credit
        )
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        [
          id,
          line.accountId ?? null,
          line.accountCode || "",
          line.accountTitle || "",
          line.particulars || "",
          line.genRef || "",
          line.genName || "",
          line.baseDebit,
          line.baseCredit,
          line.foreignDebit,
          line.foreignCredit,
        ]
      );
    }

    await TransactionCurrencyService.saveSnapshot(conn, {
      companyId, transactionType: "JV", transactionId: Number(id),
      currencyId: currencyResult.currencyId, currencyCode: currencyResult.currencyCode,
      baseCurrencyId: currencyResult.baseCurrencyId, baseCurrencyCode: currencyResult.baseCurrencyCode,
      rateInfo: currencyResult.rateInfo, foreignTotals: currencyResult.foreignTotals, baseTotals: currencyResult.baseTotals,
      userId: req.user.id, lockNow: isPosting,
    });

    const isPostingNow = isPosting && !wasAlreadyPosted;

    await logAudit(conn, {
      module: "JV",
      entityType: "JV",
      entityId: Number(id),
      companyId,
      action: isPostingNow ? "POST" : "UPDATE",
      description: isPostingNow
        ? `JV ${voucherNo} posted`
        : `JV ${voucherNo} updated (${finalStatus})`,
      beforeData: existing[0],
      afterData: {
        voucherNo, preparedFor, transactionDate, status: finalStatus,
        totalDebit: currencyResult.baseTotalDebit, totalCredit: currencyResult.baseTotalCredit,
        currencyCode: currencyResult.currencyCode,
      },
      user: req.user,
    });

    await postingGate.finish(conn);
    await conn.commit();

    res.json({
      success: true,
      message: "JV updated successfully",
    });
  } catch (err) {
    await conn.rollback();
    console.error("UPDATE JV ERROR:", err);

    if (handleVoucherDupError(err, res)) return;

    res.status(err.statusCode || 500).json({ message: err.message || "Failed to update JV", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  } finally {
    conn.release();
  }
});

app.delete("/api/jv/:id", authenticateToken, authorizePermission("TRANSACTIONS.JV", "DELETE"), async (req, res) => {
  const conn = await pool.getConnection();

  try {
    const { id } = req.params;
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId || req.body?.companyId);

    const [existing] = await conn.execute(
      "SELECT voucher_no, status, company_id AS companyId, transaction_date AS transactionDate FROM jv_headers WHERE id = ?",
      [id]
    );

    if (existing.length === 0 || existing[0].companyId !== companyId) {
      return res.status(404).json({ message: "JV not found" });
    }
    // Phase 7A.1: Posted transactions cannot be deleted.
    if (existing[0].status === "Posted") {
      return res.status(409).json({ message: "Posted transactions cannot be deleted.", code: "TRANSACTION_ALREADY_POSTED" });
    }

    await conn.beginTransaction();

    const delDateISO = AccountingPeriodService.toDateOnly(existing[0].transactionDate);
    await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate: delDateISO, operation: "DELETE", user: req.user }, conn);

    await conn.execute("DELETE FROM jv_headers WHERE id = ? AND company_id = ?", [id, companyId]);

    await logAudit(conn, {
      module: "JV",
      entityType: "JV",
      entityId: Number(id),
      companyId,
      action: "DELETE",
      description: `JV ${existing[0].voucher_no} deleted`,
      beforeData: existing[0],
      user: req.user,
    });

    await conn.commit();

    res.json({
      success: true,
      message: "JV deleted successfully",
    });
  } catch (err) {
    await conn.rollback();
    console.error("DELETE JV ERROR:", err);
    res.status(err.statusCode || 500).json({ message: err.statusCode ? err.message : "Failed to delete JV", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  } finally {
    conn.release();
  }
});

// ===================== PETTY CASH VOUCHER API =====================
// Checkpoint 6: previously fell through TransactionFormLayout's default
// endpoint and was silently saved into apv_headers/apv_lines - see the
// Checkpoint 6 completion report. Shaped like JV (immediate GL entry, no
// AP-aging concept) plus payee_id/payee_name matching CV's convention.
//
// Balance validation (Step 17: SUM(debit) = SUM(credit) before commit) is
// NOT re-implemented here - TransactionCurrencyService.resolveTransactionCurrency()
// (called below, same as every other module) already throws "Transaction
// lines are not balanced in the transaction currency." via its own
// finalizeWithRate(), unconditionally, for every save (Draft or Posted).
// An earlier version of this file added a second, redundant check here
// that assumed balance was only enforced at posting - discovered wrong
// during Checkpoint 6's own test-writing, removed in favor of relying on
// the one enforcement point that already existed.

app.get("/api/petty-cash", authenticateToken, authorizePermission("TRANSACTIONS.PETTY_CASH", "VIEW"), async (req, res) => {
  try {
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);
    const [rows] = await pool.execute(`
      SELECT petty_cash_headers.branch_id AS branchId,         petty_cash_headers.id AS id,
        voucher_no AS voucherNo,
        payee_id AS payeeId,
        payee_name AS payeeName,
        DATE_FORMAT(transaction_date, '%Y-%m-%d') AS transactionDate,
        reference_no AS referenceNo,
        description,
        total_debit AS totalDebit,
        total_credit AS totalCredit,
        status,
        petty_cash_headers.currency_id AS currencyId,
        cur.currency_code AS currencyCode,
        cur.currency_symbol AS currencySymbol,
        snap.foreign_total AS foreignTotal
      FROM petty_cash_headers
      LEFT JOIN currencies cur ON cur.id = petty_cash_headers.currency_id
      LEFT JOIN transaction_currency_snapshots snap ON snap.transaction_type = 'PETTY_CASH' AND snap.transaction_id = petty_cash_headers.id
      WHERE petty_cash_headers.company_id = ? AND ${await TxBranch.visibleSql(req.user, companyId, "petty_cash_headers")}
      ORDER BY petty_cash_headers.id DESC
    `, [companyId]);

    res.json(rows);
  } catch (err) {
    console.error("GET PETTY CASH ERROR:", err);
    res.status(500).json({ message: "Failed to load Petty Cash records" });
  }
});

app.post("/api/petty-cash", authenticateToken, authorizePermission("TRANSACTIONS.PETTY_CASH", "CREATE"), async (req, res) => {
  const conn = await pool.getConnection();

  try {
    const {
      voucherNo,
      payeeId,
      payeeName,
      transactionDate,
      referenceNo,
      description,
      remarks,
      status,
      lines = [],
      currency,
    } = req.body;

    const finalStatus = status || "Draft";
    PostingControl.assertDraftOnCreate("PCV", finalStatus);
    const userId = req.user?.id || null;
    const isPosting = finalStatus === "Posted";

    assertRequiredTransactionLines(lines);
    const grossAmount = lines.reduce((sum, line) => sum + (Number(line.debit) || 0), 0);

    await conn.beginTransaction();

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, currency?.companyId);
    const txBranchId = await TxBranch.prepareCreate(conn, req.user, { companyId, body: req.body, partyIds: [req.body?.payeeId] }); // Phase C-1
    await assertVoucherNoUnique(conn, { module: "PCV", companyId, voucherNo });
    await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate, operation: "CREATE", user: req.user }, conn);
    const currencyResult = await TransactionCurrencyService.resolveTransactionCurrency({
      user: req.user, companyId, transactionType: "PETTY_CASH", transactionId: null, currencyPayload: currency,
      lines, grossAmount, vatKeyword: "vat", taxWithheldAmount: 0, isPosting,
    });


    const [result] = await conn.execute(
      `INSERT INTO petty_cash_headers(
        company_id, voucher_no, payee_id, payee_name, transaction_date, reference_no,
        description, remarks, total_debit, total_credit, status, created_by, posted_by, posted_at, currency_id
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        companyId, (normalizeVoucherNo(voucherNo) || ""), payeeId ?? null, payeeName || "", transactionDate || null, referenceNo || "",
        description || "", remarks || "", currencyResult.baseTotalDebit, currencyResult.baseTotalCredit, finalStatus,
        userId, isPosting ? userId : null, isPosting ? new Date() : null, currencyResult.currencyId,
      ]
    );

    const pettyCashId = result.insertId;
    await TxBranch.assign(conn, "petty_cash_headers", pettyCashId, txBranchId);

    for (const line of currencyResult.lines) {
      await conn.execute(
        `INSERT INTO petty_cash_lines(
          petty_cash_id, account_id, account_code, account_title, particulars, gen_ref, gen_name,
          debit, credit, foreign_debit, foreign_credit
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        [
          pettyCashId, line.accountId ?? null, line.accountCode || "", line.accountTitle || "", line.particulars || "",
          line.genRef || "", line.genName || "", line.baseDebit, line.baseCredit, line.foreignDebit, line.foreignCredit,
        ]
      );
    }

    await TransactionCurrencyService.saveSnapshot(conn, {
      companyId, transactionType: "PETTY_CASH", transactionId: pettyCashId,
      currencyId: currencyResult.currencyId, currencyCode: currencyResult.currencyCode,
      baseCurrencyId: currencyResult.baseCurrencyId, baseCurrencyCode: currencyResult.baseCurrencyCode,
      rateInfo: currencyResult.rateInfo, foreignTotals: currencyResult.foreignTotals, baseTotals: currencyResult.baseTotals,
      userId: req.user.id, lockNow: isPosting,
    });

    await logAudit(conn, {
      module: "PETTY_CASH",
      entityType: "PETTY_CASH",
      entityId: pettyCashId,
      companyId,
      action: isPosting ? "POST" : "CREATE",
      description: isPosting ? `Petty Cash Voucher ${voucherNo} created and posted` : `Petty Cash Voucher ${voucherNo} created (${finalStatus})`,
      afterData: {
        voucherNo, payeeName, transactionDate, status: finalStatus,
        totalDebit: currencyResult.baseTotalDebit, totalCredit: currencyResult.baseTotalCredit,
        currencyCode: currencyResult.currencyCode,
      },
      user: req.user,
    });

    await PostingControl.recordCreated(conn, "PCV", pettyCashId, req.user);
    await conn.commit();

    res.json({ success: true, id: pettyCashId, message: "Petty Cash Voucher saved successfully" });
  } catch (err) {
    await conn.rollback();
    console.error("CREATE PETTY CASH ERROR:", err);

    if (handleVoucherDupError(err, res)) return;

    res.status(err.statusCode || 500).json({ message: err.message || "Failed to save Petty Cash Voucher", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  } finally {
    conn.release();
  }
});

app.get("/api/petty-cash/:id", authenticateToken, authorizePermission("TRANSACTIONS.PETTY_CASH", "VIEW"), async (req, res) => {
  try {
    const { id } = req.params;
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const [headers] = await pool.execute(
      `SELECT petty_cash_headers.branch_id AS branchId,         id, voucher_no AS voucherNo, payee_id AS payeeId, payee_name AS payeeName,
        DATE_FORMAT(transaction_date, '%Y-%m-%d') AS transactionDate,
        reference_no AS referenceNo, description, remarks,
        total_debit AS totalDebit, total_credit AS totalCredit, status, currency_id AS currencyId
      FROM petty_cash_headers
      WHERE id = ? AND company_id = ?`,
      [id, companyId]
    );

    if (headers.length === 0) {
      return res.status(404).json({ message: "Petty Cash Voucher not found" });
    }

    const [lines] = await pool.execute(
      `SELECT
        id, petty_cash_id AS pettyCashId, account_id AS accountId, account_code AS accountCode,
        account_title AS accountTitle, particulars, debit, credit, gen_ref AS genRef, gen_name AS genName,
        foreign_debit AS foreignDebit, foreign_credit AS foreignCredit
      FROM petty_cash_lines
      WHERE petty_cash_id = ?
      ORDER BY id ASC`,
      [id]
    );

    const currencySnapshot = await TransactionCurrencyService.getSnapshot("PETTY_CASH", id);
    const rev = await findPostedReversalJv(pool, { companyId, module: "PCV", originalId: Number(id) }); // Phase 4E
    const reversal = rev
      ? { reversed: true, reversedByVoucher: rev.voucherNo, reversalJvId: rev.id, reversalDate: rev.reversalDate }
      : { reversed: false };

    res.json({ ...headers[0], lines, currency: currencySnapshot, reversal });
  } catch (err) {
    console.error("GET PETTY CASH DETAILS ERROR:", err);
    res.status(500).json({ message: "Failed to load Petty Cash Voucher details" });
  }
});

app.put("/api/petty-cash/:id", authenticateToken, authorizePermission("TRANSACTIONS.PETTY_CASH", "EDIT"), async (req, res) => {
  const conn = await pool.getConnection();

  try {
    const { id } = req.params;
    const { voucherNo, payeeId, payeeName, transactionDate, referenceNo, description, remarks, status, lines = [], currency } = req.body;

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, currency?.companyId);
    await TxBranch.enforceUpdate(conn, req.user, { table: "petty_cash_headers", id, companyId, body: req.body, partyIds: [req.body?.payeeId], status: req.body?.status }); // Phase C-1
    await assertVoucherNoUnique(conn, { module: "PCV", companyId, voucherNo, excludeId: id });

    const [existing] = await conn.execute(
      "SELECT status, posted_by, posted_at, company_id AS companyId, transaction_date AS transactionDate FROM petty_cash_headers WHERE id = ?",
      [id]
    );

    if (existing.length === 0 || existing[0].companyId !== companyId) {
      return res.status(404).json({ message: "Petty Cash Voucher not found" });
    }

    const finalStatus = status || "Draft";
    const userId = req.user?.id || null;
    const wasAlreadyPosted = existing[0].status === "Posted";
    // Phase 7A.1: Posted transactions cannot be freely edited.
    if (wasAlreadyPosted) {
      return res.status(409).json({ message: "Posted transactions cannot be edited.", code: "TRANSACTION_ALREADY_POSTED" });
    }
    const isPosting = finalStatus === "Posted";
    const nextPostedBy = isPosting ? (wasAlreadyPosted ? existing[0].posted_by : userId) : null;
    const nextPostedAt = isPosting ? (wasAlreadyPosted ? existing[0].posted_at : new Date()) : null;

    assertRequiredTransactionLines(lines);
    const grossAmount = lines.reduce((sum, line) => sum + (Number(line.debit) || 0), 0);

    await conn.beginTransaction();

    const existingDateISO = AccountingPeriodService.toDateOnly(existing[0].transactionDate);
    await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate: existingDateISO, operation: "EDIT", user: req.user }, conn);
    if (transactionDate && transactionDate !== existingDateISO) {
      await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate, operation: "EDIT", user: req.user }, conn);
    }

    const currencyResult = await TransactionCurrencyService.resolveTransactionCurrency({
      user: req.user, companyId, transactionType: "PETTY_CASH", transactionId: Number(id), currencyPayload: currency,
      lines, grossAmount, vatKeyword: "vat", taxWithheldAmount: 0, isPosting,
    });


    const postingGate = await PostingControl.beginEdit(conn, { module: "PCV", id: req.params.id, user: req.user, finalStatus });
    await conn.execute(
      `UPDATE petty_cash_headers SET
        voucher_no = ?, payee_id = ?, payee_name = ?, transaction_date = ?, reference_no = ?,
        description = ?, remarks = ?, total_debit = ?, total_credit = ?, status = ?,
        posted_by = ?, posted_at = ?, currency_id = ?
      WHERE id = ? AND company_id = ?`,
      [
        (normalizeVoucherNo(voucherNo) || ""), payeeId ?? null, payeeName || "", transactionDate || null, referenceNo || "",
        description || "", remarks || "", currencyResult.baseTotalDebit, currencyResult.baseTotalCredit, finalStatus,
        nextPostedBy, nextPostedAt, currencyResult.currencyId, id, companyId,
      ]
    );

    await conn.execute("DELETE FROM petty_cash_lines WHERE petty_cash_id = ?", [id]);

    for (const line of currencyResult.lines) {
      await conn.execute(
        `INSERT INTO petty_cash_lines(
          petty_cash_id, account_id, account_code, account_title, particulars, gen_ref, gen_name,
          debit, credit, foreign_debit, foreign_credit
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        [
          id, line.accountId ?? null, line.accountCode || "", line.accountTitle || "", line.particulars || "",
          line.genRef || "", line.genName || "", line.baseDebit, line.baseCredit, line.foreignDebit, line.foreignCredit,
        ]
      );
    }

    await TransactionCurrencyService.saveSnapshot(conn, {
      companyId, transactionType: "PETTY_CASH", transactionId: Number(id),
      currencyId: currencyResult.currencyId, currencyCode: currencyResult.currencyCode,
      baseCurrencyId: currencyResult.baseCurrencyId, baseCurrencyCode: currencyResult.baseCurrencyCode,
      rateInfo: currencyResult.rateInfo, foreignTotals: currencyResult.foreignTotals, baseTotals: currencyResult.baseTotals,
      userId: req.user.id, lockNow: isPosting,
    });

    const isPostingNow = isPosting && !wasAlreadyPosted;

    await logAudit(conn, {
      module: "PETTY_CASH",
      entityType: "PETTY_CASH",
      entityId: Number(id),
      companyId,
      action: isPostingNow ? "POST" : "UPDATE",
      description: isPostingNow ? `Petty Cash Voucher ${voucherNo} posted` : `Petty Cash Voucher ${voucherNo} updated (${finalStatus})`,
      beforeData: existing[0],
      afterData: {
        voucherNo, payeeName, transactionDate, status: finalStatus,
        totalDebit: currencyResult.baseTotalDebit, totalCredit: currencyResult.baseTotalCredit,
        currencyCode: currencyResult.currencyCode,
      },
      user: req.user,
    });

    await postingGate.finish(conn);
    await conn.commit();

    res.json({ success: true, message: "Petty Cash Voucher updated successfully" });
  } catch (err) {
    await conn.rollback();
    console.error("UPDATE PETTY CASH ERROR:", err);

    if (handleVoucherDupError(err, res)) return;

    res.status(err.statusCode || 500).json({ message: err.message || "Failed to update Petty Cash Voucher", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  } finally {
    conn.release();
  }
});

app.delete("/api/petty-cash/:id", authenticateToken, authorizePermission("TRANSACTIONS.PETTY_CASH", "DELETE"), async (req, res) => {
  const conn = await pool.getConnection();

  try {
    const { id } = req.params;
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId || req.body?.companyId);

    const [existing] = await conn.execute(
      "SELECT voucher_no, status, company_id AS companyId, transaction_date AS transactionDate FROM petty_cash_headers WHERE id = ?",
      [id]
    );

    if (existing.length === 0 || existing[0].companyId !== companyId) {
      return res.status(404).json({ message: "Petty Cash Voucher not found" });
    }
    // Phase 7A.1: Posted transactions cannot be deleted.
    if (existing[0].status === "Posted") {
      return res.status(409).json({ message: "Posted transactions cannot be deleted.", code: "TRANSACTION_ALREADY_POSTED" });
    }

    await conn.beginTransaction();

    const delDateISO = AccountingPeriodService.toDateOnly(existing[0].transactionDate);
    await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate: delDateISO, operation: "DELETE", user: req.user }, conn);

    await conn.execute("DELETE FROM petty_cash_headers WHERE id = ? AND company_id = ?", [id, companyId]);

    await logAudit(conn, {
      module: "PETTY_CASH",
      entityType: "PETTY_CASH",
      entityId: Number(id),
      companyId,
      action: "DELETE",
      description: `Petty Cash Voucher ${existing[0].voucher_no} deleted`,
      beforeData: existing[0],
      user: req.user,
    });

    await conn.commit();

    res.json({ success: true, message: "Petty Cash Voucher deleted successfully" });
  } catch (err) {
    await conn.rollback();
    console.error("DELETE PETTY CASH ERROR:", err);
    res.status(err.statusCode || 500).json({ message: err.statusCode ? err.message : "Failed to delete Petty Cash Voucher", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  } finally {
    conn.release();
  }
});

// ===================== PHASE 4E: JV / PETTY CASH VOID + REVERSE =====================
// Same model as APV / CV (Phase 7K / 7K.1 / 4D):
//   Void    - Posted -> Void in place, only while the document's own
//             accounting period is open (closed -> 409 REVERSAL_REQUIRED).
//   Reverse - the original stays Posted; a separate Posted, balanced JV dated
//             today (current open period - never a user-chosen date) carries
//             the opposite entry, in the original's company and branch, linked
//             by source_module JV_REVERSAL / PCV_REVERSAL + source_reference_id.
// Both require the module's new VOID permission (ADMIN only - migration
// phase4e_jv_pcv_void_permissions_migration.sql) AND the checker authority
// (POSTING.POST, not the maker, not the last editor - enforced for
// SUPER_ADMIN too). A system-generated JV (any source_module: reversal,
// bank-reconciliation adjustment, FX revaluation) is never voided or reversed
// here. Every refusal rolls back before anything is written or audited.
const JOURNAL_CHANGE_DOCS = {
  JV: {
    title: "Journal Voucher", header: "jv_headers", auditModule: "JV", auditEntity: "JV",
    select: "SELECT id, company_id, status, voucher_no, transaction_date, prepared_for AS party_name, currency_id, total_debit, total_credit, source_module FROM jv_headers WHERE id = ?",
  },
  PCV: {
    title: "Petty Cash Voucher", header: "petty_cash_headers", auditModule: "PETTY_CASH", auditEntity: "PETTY_CASH",
    select: "SELECT id, company_id, status, voucher_no, transaction_date, payee_name AS party_name, currency_id, total_debit, total_credit, NULL AS source_module FROM petty_cash_headers WHERE id = ?",
  },
  // Phase 4F: Debit / Credit Memo - one shared memo_headers table, guarded as
  // posting module MEMO; memo_type is a server constant per route (a DM route
  // can never lock, void or reverse a CM row).
  DM: {
    module: "MEMO", title: "Debit Memo", header: "memo_headers", auditModule: "MEMO_DEBIT", auditEntity: "MEMO_DEBIT",
    docType: "MEMO_DEBIT", voucherModule: "DM", extraWhere: " AND memo_type = 'DEBIT'",
    select: "SELECT id, company_id, status, voucher_no, transaction_date, party_name, currency_id, total_debit, total_credit, NULL AS source_module FROM memo_headers WHERE id = ? AND memo_type = 'DEBIT'",
  },
  CM: {
    module: "MEMO", title: "Credit Memo", header: "memo_headers", auditModule: "MEMO_CREDIT", auditEntity: "MEMO_CREDIT",
    docType: "MEMO_CREDIT", voucherModule: "CM", extraWhere: " AND memo_type = 'CREDIT'",
    select: "SELECT id, company_id, status, voucher_no, transaction_date, party_name, currency_id, total_debit, total_credit, NULL AS source_module FROM memo_headers WHERE id = ? AND memo_type = 'CREDIT'",
  },
};

// Locks the header (NOWAIT -> 409 TRANSACTION_BUSY) and applies every rule
// common to Void and Reverse. Caller owns the transaction.
async function lockJournalForChange(conn, { module: key, id, companyId, user, operation }) {
  const d = JOURNAL_CHANGE_DOCS[key];
  const module = d.module || key; // posting / reversal-guard module (MEMO for DM / CM)
  const verb = operation === "REVERSE" ? "reversed" : "voided";
  const rows = await ReversalGuard.lockDocumentForChange(conn, d.select, [id], d.title);
  if (!rows.length || Number(rows[0].company_id) !== Number(companyId)) {
    throw new HttpError(404, `${d.title} not found`);
  }
  const original = rows[0];
  const statusUp = String(original.status || "").toUpperCase();
  if (statusUp === "VOID") {
    throw operation === "VOID"
      ? new HttpError(409, `This ${d.title} is already void.`, "TRANSACTION_ALREADY_VOIDED")
      : new HttpError(409, `A void ${d.title} cannot be reversed.`, "TRANSACTION_NOT_EDITABLE");
  }
  if (statusUp === "CANCELLED") throw new HttpError(409, `A cancelled ${d.title} cannot be ${verb}.`, "TRANSACTION_NOT_EDITABLE");
  if (statusUp !== "POSTED") {
    throw new HttpError(409, `Only a Posted ${d.title} can be ${verb}.${operation === "VOID" ? " Delete the Draft instead." : ""}`, "TRANSACTION_NOT_POSTED");
  }
  const sourceModule = original.source_module ? String(original.source_module) : "";
  if (sourceModule) {
    if (sourceModule.toUpperCase().endsWith("_REVERSAL")) {
      throw new HttpError(409, `This journal voucher is itself a reversal, so it cannot be ${verb}.`, "TRANSACTION_IS_REVERSAL");
    }
    throw new HttpError(409, `This journal voucher was generated by the system (${sourceModule}), so it cannot be ${verb} here. Use the module that created it.`, "SYSTEM_GENERATED_JOURNAL");
  }
  await PostingControl.assertCanReverse(conn, { module, id, user, forbidLastEditor: true }); // maker / last editor / POSTING.POST
  // Locking read: sees a reversal that committed after this snapshot began.
  const existing = await ReversalGuard.findPostedReversalLocked(conn, { module, companyId, id });
  if (existing) {
    throw Object.assign(
      new HttpError(409, operation === "VOID"
        ? `This ${d.title} was already reversed by ${existing.voucherNo}, so it cannot also be voided.`
        : `This ${d.title} was already reversed by ${existing.voucherNo}.`, "TRANSACTION_ALREADY_REVERSED"),
      { reversalJvId: existing.id, reversalVoucher: existing.voucherNo }
    );
  }
  return original;
}

function sendJournalChangeError(res, err, fallback) {
  if (handleVoucherDupError(err, res)) return;
  res.status(err.statusCode || 500).json({
    message: err.statusCode ? err.message : fallback,
    ...(err.statusCode && err.code ? { code: err.code } : {}),
    ...(err.reversalVoucher ? { reversalJvId: err.reversalJvId, reversalVoucher: err.reversalVoucher } : {}),
  });
}

function journalVoidHandler(key) {
  const d = JOURNAL_CHANGE_DOCS[key];
  const module = d.module || key;
  return async (req, res) => {
    const conn = await pool.getConnection();
    try {
      const id = Number(req.params.id);
      const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId || req.body?.companyId);
      const reason = assertReason(req.body?.reason);
      await conn.beginTransaction();
      const original = await lockJournalForChange(conn, { module: key, id, companyId, user: req.user, operation: "VOID" });
      const dateISO = AccountingPeriodService.toDateOnly(original.transaction_date);
      await assertVoidPeriodOrReversalRequired(conn, { companyId, transactionDate: dateISO, user: req.user });
      // Never change a bank reconciliation: a matched JV line, or a bank GL
      // line dated inside a finalized reconciliation period.
      await ReversalGuard.assertBankReconciliationAllows(conn, { module, companyId, id, operation: "VOID", effectiveDate: dateISO });

      const [upd] = await conn.execute(
        `UPDATE ${d.header} SET status = ? WHERE id = ? AND company_id = ? AND status = 'Posted'${d.extraWhere || ""}`,
        [VOID, id, companyId]
      );
      if (upd.affectedRows !== 1) throw new HttpError(409, `This ${d.title} changed while it was being voided. Refresh and try again.`, "TRANSACTION_BUSY");
      await logAudit(conn, {
        module: d.auditModule, entityType: d.auditEntity, entityId: id, companyId, action: "VOID",
        description: `Voided ${key} ${original.voucher_no || id}. Reason: ${reason}`.slice(0, 500),
        beforeData: { status: original.status }, afterData: { status: VOID, reason },
        user: { ...req.user, ...requestMeta(req) },
      });
      await conn.commit();
      res.json({ success: true, id, status: VOID });
    } catch (err) {
      await conn.rollback();
      if (!err.statusCode) console.error(`VOID ${key} ERROR:`, err);
      sendJournalChangeError(res, err, `Failed to void ${d.title}`);
    } finally {
      conn.release();
    }
  };
}

function journalReverseHandler(key) {
  const d = JOURNAL_CHANGE_DOCS[key];
  const module = d.module || key;
  return async (req, res) => {
    const conn = await pool.getConnection();
    try {
      const id = Number(req.params.id);
      const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId || req.body?.companyId);
      const reason = assertReason(req.body?.reason);
      await conn.beginTransaction();
      const original = await lockJournalForChange(conn, { module: key, id, companyId, user: req.user, operation: "REVERSE" });
      const reversalDate = AccountingPeriodService.toDateOnly(new Date());
      await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate: reversalDate, operation: "REVERSE", user: req.user }, conn);
      if (module === "PCV") {
        // The reconciliation book balance counts every Posted JV on a bank GL
        // account but never a PCV line - a reversing JV of a PCV bank line
        // would move a book balance the PCV itself never moved.
        const banks = await ReversalGuard.bankAccountsTouched(conn, "PCV", id);
        if (banks.length) {
          throw new HttpError(409, "This Petty Cash Voucher has a line on a bank account, so it cannot be reversed by a journal voucher. Void it while its period is open, or record a correcting entry.", "PCV_BANK_LINE_REVERSAL_UNSUPPORTED");
        }
      }
      await ReversalGuard.assertBankReconciliationAllows(conn, { module, companyId, id, operation: "REVERSE", effectiveDate: reversalDate });

      const result = await performReversal(conn, { module, companyId, original, reason, user: req.user, reversalDate, docType: d.docType || null, voucherModule: d.voucherModule || null });
      await logAudit(conn, {
        module: d.auditModule, entityType: d.auditEntity, entityId: id, companyId, action: "REVERSE",
        description: `Reversed ${key} ${original.voucher_no} via JV ${result.reversalVoucherNo} dated ${reversalDate}. Reason: ${reason}`.slice(0, 500),
        beforeData: { status: "Posted" },
        afterData: { status: "Posted", reversalJvId: result.reversalJvId, reversalVoucher: result.reversalVoucherNo, reversalDate, reason },
        user: { ...req.user, ...requestMeta(req) },
      });
      await conn.commit();
      res.json({ success: true, id, status: "Posted", reversalJvId: result.reversalJvId, reversalVoucher: result.reversalVoucherNo, reversalDate });
    } catch (err) {
      await conn.rollback();
      if (!err.statusCode) console.error(`REVERSE ${key} ERROR:`, err);
      sendJournalChangeError(res, err, `Failed to reverse ${d.title}`);
    } finally {
      conn.release();
    }
  };
}

app.post("/api/jv/:id/void", authenticateToken, authorizePermission("TRANSACTIONS.JV", "VOID"), journalVoidHandler("JV"));
app.post("/api/jv/:id/reverse", authenticateToken, authorizePermission("TRANSACTIONS.JV", "VOID"), journalReverseHandler("JV"));
app.post("/api/petty-cash/:id/void", authenticateToken, authorizePermission("TRANSACTIONS.PETTY_CASH", "VOID"), journalVoidHandler("PCV"));
app.post("/api/petty-cash/:id/reverse", authenticateToken, authorizePermission("TRANSACTIONS.PETTY_CASH", "VOID"), journalReverseHandler("PCV"));

// ===================== DEBIT MEMO / CREDIT MEMO API =====================
// Checkpoint 6: previously fell through TransactionFormLayout's default
// endpoint and was silently saved into apv_headers/apv_lines - see the
// Checkpoint 6 completion report. One shared memo_headers/memo_lines
// table pair (structurally identical, only accounting direction
// differs), registered as two separate URL namespaces so a Debit Memo
// request can never create or read a Credit Memo row or vice versa -
// memoType is a server-side constant per route, never client-controlled,
// and every query filters on it in addition to company_id.
//
// The actual GL entries stay fully user-driven (debit/credit lines
// entered directly), consistent with every other module here - only
// OR/CV's settlement wizard auto-posts, and that's out of scope for
// Memo per the approved Checkpoint 6 design. source_type/source_id is an
// optional, non-mutating reference to the Invoice/APV a memo relates to.

function registerMemoRoutes(memoType, urlPrefix, permissionModule, label) {
  app.get(`/api/${urlPrefix}`, authenticateToken, authorizePermission(permissionModule, "VIEW"), async (req, res) => {
    try {
      const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);
      const [rows] = await pool.execute(`
        SELECT memo_headers.branch_id AS branchId,           memo_headers.id AS id,
          voucher_no AS voucherNo,
          party_id AS partyId,
          party_name AS partyName,
          party_type AS partyType,
          DATE_FORMAT(transaction_date, '%Y-%m-%d') AS transactionDate,
          reference_no AS referenceNo,
          description,
          total_debit AS totalDebit,
          total_credit AS totalCredit,
          status,
          source_type AS sourceType,
          source_id AS sourceId,
          memo_headers.currency_id AS currencyId,
          cur.currency_code AS currencyCode,
          cur.currency_symbol AS currencySymbol,
          snap.foreign_total AS foreignTotal
        FROM memo_headers
        LEFT JOIN currencies cur ON cur.id = memo_headers.currency_id
        LEFT JOIN transaction_currency_snapshots snap ON snap.transaction_type = ? AND snap.transaction_id = memo_headers.id
        WHERE memo_headers.company_id = ? AND memo_headers.memo_type = ? AND ${await TxBranch.visibleSql(req.user, companyId, "memo_headers")}
        ORDER BY memo_headers.id DESC
      `, [`MEMO_${memoType}`, companyId, memoType]);

      res.json(rows);
    } catch (err) {
      console.error(`GET ${label} ERROR:`, err);
      res.status(500).json({ message: `Failed to load ${label} records` });
    }
  });

  app.post(`/api/${urlPrefix}`, authenticateToken, authorizePermission(permissionModule, "CREATE"), async (req, res) => {
    const conn = await pool.getConnection();

    try {
      const {
        voucherNo, partyId, partyName, partyType, transactionDate, referenceNo, description, remarks,
        status, lines = [], currency, sourceType, sourceId,
      } = req.body;

      const finalStatus = status || "Draft";
      PostingControl.assertDraftOnCreate("MEMO", finalStatus);
      const userId = req.user?.id || null;
      const isPosting = finalStatus === "Posted";
      const finalSourceType = sourceType === "INVOICE" || sourceType === "APV" ? sourceType : null;
      const finalSourceId = finalSourceType ? (Number(sourceId) || null) : null;

      assertRequiredTransactionLines(lines);
      const grossAmount = lines.reduce((sum, line) => sum + (Number(line.debit) || 0), 0);

      await conn.beginTransaction();

      const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, currency?.companyId);
      await assertVoucherNoUnique(conn, { module: memoType === "DEBIT" ? "DM" : "CM", companyId, voucherNo });
      await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate, operation: "CREATE", user: req.user }, conn);

      // A source Invoice/APV, if given, must belong to the same company -
      // this is a documentation-only reference (Step 8: never overwrites
      // the source document), but it must still respect company isolation.
      if (finalSourceType && finalSourceId) {
        const sourceTable = finalSourceType === "INVOICE" ? "invoice_headers" : "apv_headers";
        const [sourceRows] = await conn.execute(`SELECT company_id AS companyId FROM ${sourceTable} WHERE id = ?`, [finalSourceId]);
        if (!sourceRows.length || sourceRows[0].companyId !== companyId) {
          throw new HttpError(404, `Source ${finalSourceType.toLowerCase()} not found.`);
        }
      }

      const currencyResult = await TransactionCurrencyService.resolveTransactionCurrency({
        user: req.user, companyId, transactionType: `MEMO_${memoType}`, transactionId: null, currencyPayload: currency,
        lines, grossAmount, vatKeyword: "vat", taxWithheldAmount: 0, isPosting,
      });


      // P1: a memo's party must be a CUSTOMER or SUPPLIER of this company; its
      // party_type comes from the library row (never the client) because it
      // decides whether the memo is an AR or an AP entry.
      const memoParty = await TransactionPartyService.resolveTransactionParty(conn, { module: memoType === "DEBIT" ? "DM" : "CM", companyId, partyId });
      const txBranchId = await TxBranch.prepareCreate(conn, req.user, { companyId, body: req.body, partyIds: [req.body?.partyId] }); // Phase C-1
      const [result] = await conn.execute(
        `INSERT INTO memo_headers(
          company_id, voucher_no, memo_type, party_id, party_name, party_type, transaction_date, reference_no,
          description, remarks, total_debit, total_credit, status, source_type, source_id, created_by, posted_by, posted_at, currency_id
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [
          companyId, (normalizeVoucherNo(voucherNo) || ""), memoType, partyId ?? null, partyName || "", memoParty.type,
          transactionDate || null, referenceNo || "", description || "", remarks || "",
          currencyResult.baseTotalDebit, currencyResult.baseTotalCredit, finalStatus,
          finalSourceType, finalSourceId, userId, isPosting ? userId : null, isPosting ? new Date() : null, currencyResult.currencyId,
        ]
      );

      const memoId = result.insertId;
      await TxBranch.assign(conn, "memo_headers", memoId, txBranchId);

      for (const line of currencyResult.lines) {
        await conn.execute(
          `INSERT INTO memo_lines(
            memo_id, account_id, account_code, account_title, particulars, gen_ref, gen_name,
            debit, credit, foreign_debit, foreign_credit
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
          [
            memoId, line.accountId ?? null, line.accountCode || "", line.accountTitle || "", line.particulars || "",
            line.genRef || "", line.genName || "", line.baseDebit, line.baseCredit, line.foreignDebit, line.foreignCredit,
          ]
        );
      }

      await TransactionCurrencyService.saveSnapshot(conn, {
        companyId, transactionType: `MEMO_${memoType}`, transactionId: memoId,
        currencyId: currencyResult.currencyId, currencyCode: currencyResult.currencyCode,
        baseCurrencyId: currencyResult.baseCurrencyId, baseCurrencyCode: currencyResult.baseCurrencyCode,
        rateInfo: currencyResult.rateInfo, foreignTotals: currencyResult.foreignTotals, baseTotals: currencyResult.baseTotals,
        userId: req.user.id, lockNow: isPosting,
      });

      await logAudit(conn, {
        module: `MEMO_${memoType}`,
        entityType: `MEMO_${memoType}`,
        entityId: memoId,
        companyId,
        action: isPosting ? "POST" : "CREATE",
        description: isPosting ? `${label} ${voucherNo} created and posted` : `${label} ${voucherNo} created (${finalStatus})`,
        afterData: {
          voucherNo, partyName, transactionDate, status: finalStatus,
          totalDebit: currencyResult.baseTotalDebit, totalCredit: currencyResult.baseTotalCredit,
          currencyCode: currencyResult.currencyCode, sourceType: finalSourceType, sourceId: finalSourceId,
        },
        user: req.user,
      });

      await PostingControl.recordCreated(conn, "MEMO", memoId, req.user);
      await conn.commit();

      res.json({ success: true, id: memoId, message: `${label} saved successfully` });
    } catch (err) {
      await conn.rollback();
      console.error(`CREATE ${label} ERROR:`, err);

      if (handleVoucherDupError(err, res)) return;

      res.status(err.statusCode || 500).json({ message: err.message || `Failed to save ${label}`, ...(err.statusCode && err.code ? { code: err.code } : {}) });
    } finally {
      conn.release();
    }
  });

  app.get(`/api/${urlPrefix}/:id`, authenticateToken, authorizePermission(permissionModule, "VIEW"), async (req, res) => {
    try {
      const { id } = req.params;
      const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

      const [headers] = await pool.execute(
        `SELECT memo_headers.branch_id AS branchId,           id, voucher_no AS voucherNo, party_id AS partyId, party_name AS partyName, party_type AS partyType,
          DATE_FORMAT(transaction_date, '%Y-%m-%d') AS transactionDate,
          reference_no AS referenceNo, description, remarks,
          total_debit AS totalDebit, total_credit AS totalCredit, status,
          source_type AS sourceType, source_id AS sourceId, currency_id AS currencyId
        FROM memo_headers
        WHERE id = ? AND company_id = ? AND memo_type = ?`,
        [id, companyId, memoType]
      );

      if (headers.length === 0) {
        return res.status(404).json({ message: `${label} not found` });
      }

      const [lines] = await pool.execute(
        `SELECT
          id, memo_id AS memoId, account_id AS accountId, account_code AS accountCode,
          account_title AS accountTitle, particulars, debit, credit, gen_ref AS genRef, gen_name AS genName,
          foreign_debit AS foreignDebit, foreign_credit AS foreignCredit
        FROM memo_lines
        WHERE memo_id = ?
        ORDER BY id ASC`,
        [id]
      );

      const currencySnapshot = await TransactionCurrencyService.getSnapshot(`MEMO_${memoType}`, id);
      const rev = await findPostedReversalJv(pool, { companyId, module: "MEMO", originalId: Number(id) }); // Phase 4F
      const reversal = rev
        ? { reversed: true, reversedByVoucher: rev.voucherNo, reversalJvId: rev.id, reversalDate: rev.reversalDate }
        : { reversed: false };

      res.json({ ...headers[0], lines, currency: currencySnapshot, reversal });
    } catch (err) {
      console.error(`GET ${label} DETAILS ERROR:`, err);
      res.status(500).json({ message: `Failed to load ${label} details` });
    }
  });

  app.put(`/api/${urlPrefix}/:id`, authenticateToken, authorizePermission(permissionModule, "EDIT"), async (req, res) => {
    const conn = await pool.getConnection();

    try {
      const { id } = req.params;
      const {
        voucherNo, partyId, partyName, partyType, transactionDate, referenceNo, description, remarks,
        status, lines = [], currency, sourceType, sourceId,
      } = req.body;

      const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, currency?.companyId);
      await TxBranch.enforceUpdate(conn, req.user, { table: "memo_headers", id, companyId, body: req.body, partyIds: [req.body?.partyId], status: req.body?.status }); // Phase C-1
      await assertVoucherNoUnique(conn, { module: memoType === "DEBIT" ? "DM" : "CM", companyId, voucherNo, excludeId: id });

      const [existing] = await conn.execute(
        "SELECT status, posted_by, posted_at, company_id AS companyId, transaction_date AS transactionDate FROM memo_headers WHERE id = ? AND memo_type = ?",
        [id, memoType]
      );

      if (existing.length === 0 || existing[0].companyId !== companyId) {
        return res.status(404).json({ message: `${label} not found` });
      }

      const finalStatus = status || "Draft";
      const userId = req.user?.id || null;
      const wasAlreadyPosted = existing[0].status === "Posted";
      // Phase 7A.1: Posted transactions cannot be freely edited.
      if (wasAlreadyPosted) {
        return res.status(409).json({ message: "Posted transactions cannot be edited.", code: "TRANSACTION_ALREADY_POSTED" });
      }
      const isPosting = finalStatus === "Posted";
      const nextPostedBy = isPosting ? (wasAlreadyPosted ? existing[0].posted_by : userId) : null;
      const nextPostedAt = isPosting ? (wasAlreadyPosted ? existing[0].posted_at : new Date()) : null;
      const finalSourceType = sourceType === "INVOICE" || sourceType === "APV" ? sourceType : null;
      const finalSourceId = finalSourceType ? (Number(sourceId) || null) : null;

      assertRequiredTransactionLines(lines);
      const grossAmount = lines.reduce((sum, line) => sum + (Number(line.debit) || 0), 0);

      await conn.beginTransaction();

      const existingDateISO = AccountingPeriodService.toDateOnly(existing[0].transactionDate);
      await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate: existingDateISO, operation: "EDIT", user: req.user }, conn);
      if (transactionDate && transactionDate !== existingDateISO) {
        await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate, operation: "EDIT", user: req.user }, conn);
      }

      if (finalSourceType && finalSourceId) {
        const sourceTable = finalSourceType === "INVOICE" ? "invoice_headers" : "apv_headers";
        const [sourceRows] = await conn.execute(`SELECT company_id AS companyId FROM ${sourceTable} WHERE id = ?`, [finalSourceId]);
        if (!sourceRows.length || sourceRows[0].companyId !== companyId) {
          throw new HttpError(404, `Source ${finalSourceType.toLowerCase()} not found.`);
        }
      }

      const currencyResult = await TransactionCurrencyService.resolveTransactionCurrency({
        user: req.user, companyId, transactionType: `MEMO_${memoType}`, transactionId: Number(id), currencyPayload: currency,
        lines, grossAmount, vatKeyword: "vat", taxWithheldAmount: 0, isPosting,
      });


      // P1: a memo's party must be a CUSTOMER or SUPPLIER of this company; its
      // party_type comes from the library row (never the client) because it
      // decides whether the memo is an AR or an AP entry.
      const memoParty = await TransactionPartyService.resolveTransactionParty(conn, { module: memoType === "DEBIT" ? "DM" : "CM", companyId, partyId, existing: { table: "memo_headers", column: "party_id", id } });
      const postingGate = await PostingControl.beginEdit(conn, { module: "MEMO", id: req.params.id, user: req.user, finalStatus });
      await conn.execute(
        `UPDATE memo_headers SET
          voucher_no = ?, party_id = ?, party_name = ?, party_type = ?, transaction_date = ?, reference_no = ?,
          description = ?, remarks = ?, total_debit = ?, total_credit = ?, status = ?,
          source_type = ?, source_id = ?, posted_by = ?, posted_at = ?, currency_id = ?
        WHERE id = ? AND company_id = ? AND memo_type = ?`,
        [
          (normalizeVoucherNo(voucherNo) || ""), partyId ?? null, partyName || "", memoParty.type, transactionDate || null, referenceNo || "",
          description || "", remarks || "", currencyResult.baseTotalDebit, currencyResult.baseTotalCredit, finalStatus,
          finalSourceType, finalSourceId, nextPostedBy, nextPostedAt, currencyResult.currencyId, id, companyId, memoType,
        ]
      );

      await conn.execute("DELETE FROM memo_lines WHERE memo_id = ?", [id]);

      for (const line of currencyResult.lines) {
        await conn.execute(
          `INSERT INTO memo_lines(
            memo_id, account_id, account_code, account_title, particulars, gen_ref, gen_name,
            debit, credit, foreign_debit, foreign_credit
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
          [
            id, line.accountId ?? null, line.accountCode || "", line.accountTitle || "", line.particulars || "",
            line.genRef || "", line.genName || "", line.baseDebit, line.baseCredit, line.foreignDebit, line.foreignCredit,
          ]
        );
      }

      await TransactionCurrencyService.saveSnapshot(conn, {
        companyId, transactionType: `MEMO_${memoType}`, transactionId: Number(id),
        currencyId: currencyResult.currencyId, currencyCode: currencyResult.currencyCode,
        baseCurrencyId: currencyResult.baseCurrencyId, baseCurrencyCode: currencyResult.baseCurrencyCode,
        rateInfo: currencyResult.rateInfo, foreignTotals: currencyResult.foreignTotals, baseTotals: currencyResult.baseTotals,
        userId: req.user.id, lockNow: isPosting,
      });

      const isPostingNow = isPosting && !wasAlreadyPosted;

      await logAudit(conn, {
        module: `MEMO_${memoType}`,
        entityType: `MEMO_${memoType}`,
        entityId: Number(id),
        companyId,
        action: isPostingNow ? "POST" : "UPDATE",
        description: isPostingNow ? `${label} ${voucherNo} posted` : `${label} ${voucherNo} updated (${finalStatus})`,
        beforeData: existing[0],
        afterData: {
          voucherNo, partyName, transactionDate, status: finalStatus,
          totalDebit: currencyResult.baseTotalDebit, totalCredit: currencyResult.baseTotalCredit,
          currencyCode: currencyResult.currencyCode, sourceType: finalSourceType, sourceId: finalSourceId,
        },
        user: req.user,
      });

      await postingGate.finish(conn);
      await conn.commit();

      res.json({ success: true, message: `${label} updated successfully` });
    } catch (err) {
      await conn.rollback();
      console.error(`UPDATE ${label} ERROR:`, err);

      if (handleVoucherDupError(err, res)) return;

      res.status(err.statusCode || 500).json({ message: err.message || `Failed to update ${label}`, ...(err.statusCode && err.code ? { code: err.code } : {}) });
    } finally {
      conn.release();
    }
  });

  app.delete(`/api/${urlPrefix}/:id`, authenticateToken, authorizePermission(permissionModule, "DELETE"), async (req, res) => {
    const conn = await pool.getConnection();

    try {
      const { id } = req.params;
      const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId || req.body?.companyId);

      const [existing] = await conn.execute(
        "SELECT voucher_no, status, company_id AS companyId, transaction_date AS transactionDate FROM memo_headers WHERE id = ? AND memo_type = ?",
        [id, memoType]
      );

      if (existing.length === 0 || existing[0].companyId !== companyId) {
        return res.status(404).json({ message: `${label} not found` });
      }
      // Phase 7A.1: Posted transactions cannot be deleted.
      if (existing[0].status === "Posted") {
        return res.status(409).json({ message: "Posted transactions cannot be deleted.", code: "TRANSACTION_ALREADY_POSTED" });
      }

      await conn.beginTransaction();

      const delDateISO = AccountingPeriodService.toDateOnly(existing[0].transactionDate);
      await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate: delDateISO, operation: "DELETE", user: req.user }, conn);

      await conn.execute("DELETE FROM memo_headers WHERE id = ? AND company_id = ? AND memo_type = ?", [id, companyId, memoType]);

      await logAudit(conn, {
        module: `MEMO_${memoType}`,
        entityType: `MEMO_${memoType}`,
        entityId: Number(id),
        companyId,
        action: "DELETE",
        description: `${label} ${existing[0].voucher_no} deleted`,
        beforeData: existing[0],
        user: req.user,
      });

      await conn.commit();

      res.json({ success: true, message: `${label} deleted successfully` });
    } catch (err) {
      await conn.rollback();
      console.error(`DELETE ${label} ERROR:`, err);
      res.status(err.statusCode || 500).json({ message: err.statusCode ? err.message : `Failed to delete ${label}`, ...(err.statusCode && err.code ? { code: err.code } : {}) });
    } finally {
      conn.release();
    }
  });
}

registerMemoRoutes("DEBIT", "debit-memos", "TRANSACTIONS.DEBIT_CREDIT_MEMO", "Debit Memo");
registerMemoRoutes("CREDIT", "credit-memos", "TRANSACTIONS.DEBIT_CREDIT_MEMO", "Credit Memo");
// Phase 4F: Void / Reverse of a Posted Debit / Credit Memo - the same guarded
// workflow as JV / PCV (Phase 4E), new TRANSACTIONS.DEBIT_CREDIT_MEMO VOID
// permission (ADMIN only). The party ledgers recognise the reversal through
// services/memoReversalSql.js (as of its date), the GL through the JV.
app.post("/api/debit-memos/:id/void", authenticateToken, authorizePermission("TRANSACTIONS.DEBIT_CREDIT_MEMO", "VOID"), journalVoidHandler("DM"));
app.post("/api/debit-memos/:id/reverse", authenticateToken, authorizePermission("TRANSACTIONS.DEBIT_CREDIT_MEMO", "VOID"), journalReverseHandler("DM"));
app.post("/api/credit-memos/:id/void", authenticateToken, authorizePermission("TRANSACTIONS.DEBIT_CREDIT_MEMO", "VOID"), journalVoidHandler("CM"));
app.post("/api/credit-memos/:id/reverse", authenticateToken, authorizePermission("TRANSACTIONS.DEBIT_CREDIT_MEMO", "VOID"), journalReverseHandler("CM"));

// ===================== AUDIT LOG API =====================
// List / detail / CSV export with company scoping (company events: users of
// that company; company-less system events: Super Admin only) - see
// routes/auditLogs.routes.js and services/auditLogService.js.
app.use("/api/audit-logs", require("./routes/auditLogs.routes"));
// Dashboard: one read-only summary built from the report services (see
// routes/dashboard.routes.js and services/dashboardService.js).
// Multi-Branch: the dashboard is a view over the reports, so it gets the SAME
// branch scope (?branch=<id>|ALL, authorized by the Phase A resolver; a
// branch-restricted user without ?branch sees only their own branches).
app.use("/api/dashboard", require("./lib/reportBranchContext").middleware);
app.use("/api/dashboard", require("./routes/dashboard.routes"));

// ===================== BANK RECONCILIATION API =====================
// Extracted into services/controllers/routes (see backend/routes/bankRecon.routes.js).
app.use("/api/bank-recon", require("./routes/bankRecon.routes"));
app.use("/api/ai/bank-recon", require("./routes/aiRecon.routes"));
app.use("/api/beginning-balances", require("./routes/beginningBalanceImport.routes"));
// Phase 5A: Transaction Upload / Import (JV) - Draft only, TRANSACTIONS.IMPORT + module CREATE.
app.use("/api/transaction-import", require("./routes/transactionImport.routes"));
// Global report date standard: dateMode=range|asof is validated and translated
// here, ahead of every /api/reports route. See lib/reportPeriod.js.
app.use("/api/reports", reportPeriodMiddleware);
// Multi-Branch Phase C-2A: one branch / All Branches scope for every report.
app.use("/api/reports", require("./lib/reportBranchContext").middleware);

app.use("/api/reports/trial-balance-checker", require("./routes/trialBalanceChecker.routes"));
app.use("/api", require("./routes/roles.routes"));
app.use("/api/invitations", require("./routes/invitations.routes"));
app.use("/api/users", require("./routes/users.routes"));
// SUPER_ADMIN-only self-service credential management (change own password / username).
app.use("/api/account", require("./routes/account.routes"));
app.use("/api/access-restrictions", require("./routes/accessRestrictions.routes"));
app.use("/api/permission-templates", require("./routes/templates.routes"));
app.use("/api/print", require("./routes/transactionPrint.routes"));
app.use("/api/invoice-print", require("./routes/invoicePrint.routes"));
app.use("/api/verify", require("./routes/invoiceVerification.routes"));
app.use("/api/system-settings", require("./routes/systemSettings.routes"));
app.use("/api/print-templates", require("./routes/printTemplate.routes"));
app.use("/api/recurring-transactions", require("./routes/recurringTransactions.routes"));
app.use("/api/fx-revaluation", require("./routes/fxRevaluation.routes"));
app.use("/api/currencies", require("./routes/currency.routes"));
// Company Branch Management (master data; FILESETUP.BRANCHES).
app.use("/api/company-branches", require("./routes/companyBranches.routes"));
// Company Management (Super Admin company creation; FILESETUP.COMPANIES / CREATE).
app.use("/api/company-management", require("./routes/companyManagement.routes"));
// Session keepalive for the inactivity timeout (lib/sessionPolicy.js).
app.use("/api/auth", require("./routes/session.routes"));
// Multi-Branch Foundation (Phase A): branch-aware open items, consolidated report scope.
app.use("/api/branch-scope", require("./routes/branchScope.routes"));
app.use("/api/exchange-rates", require("./routes/exchangeRate.routes"));
app.use("/api/accounting-periods", require("./routes/accountingPeriods.routes"));
app.use("/api/rfp", require("./routes/rfp.routes"));
// The source RFP's supporting documents, read from its APV (APV VIEW).
app.use("/api/apv", require("./routes/apvAttachments.routes"));

// ===================== ACCOUNT GROUP CODES API =====================

// Reports Classification Foundation: account_group_codes now also carries
// report_section (VARCHAR(32) NULL) + display_order (INT NULL) - reporting
// metadata only, no accounting impact. GET returns them; POST/PUT accept +
// validate them (a section must be legal for the group's account_class -
// see groupCodeClassification.js); an old payload that omits them stays
// valid and PUT leaves an existing classification untouched.
app.get("/api/group-codes", authenticateToken, authorizePermission("FILESETUP.GROUP_CODES", "VIEW"), async (req, res) => {
  try {
    // Ordering fallback (documented): display_order ascending with NULLs
    // last, then group_code ascending. Member-account ordering within a
    // group (by account code, or a configured sequence) is a report-time
    // concern, not this list's.
    const [rows] = await pool.execute(`
      SELECT
        id,
        group_code AS groupCode,
        group_description AS groupDescription,
        account_class AS accountClass,
        report_section AS reportSection,
        display_order AS displayOrder,
        status
      FROM account_group_codes
      ORDER BY (display_order IS NULL), display_order ASC, group_code ASC
    `);

    res.json(rows);
  } catch (err) {
    console.error("GET GROUP CODES ERROR:", err);
    res.status(500).json({ message: "Failed to load group codes" });
  }
});

// Read-only classification readiness over ACTIVE group codes. Group codes
// are a shared catalog in the current architecture, so there is no
// per-company scoping and no balances are read here - only the group
// code / class / section metadata.
app.get("/api/group-codes/classification-readiness", authenticateToken, authorizePermission("FILESETUP.GROUP_CODES", "VIEW"), async (req, res) => {
  try {
    const [rows] = await pool.execute(
      `SELECT group_code, group_description, account_class, report_section
       FROM account_group_codes
       WHERE status = 'ACTIVE'`
    );
    res.json(GroupCodeClassification.getClassificationReadiness(rows));
  } catch (err) {
    console.error("GROUP CODE CLASSIFICATION READINESS ERROR:", err);
    res.status(500).json({ message: "Failed to compute group code classification readiness" });
  }
});

// ----- Group Codes Generate Template + Import (insert-only) -----
// Same preview -> confirm architecture as /api/coa/import: preview parses +
// validates with ZERO writes; confirm resubmits the SAME file, which is
// re-parsed and re-validated against the database's current state (the
// preview is never trusted), then every ready row is inserted in ONE
// transaction. Existing group codes are skipped, never updated. Group codes
// are global (no company_id), so no company scoping applies.
app.get("/api/group-codes/template", authenticateToken, authorizePermission("FILESETUP.GROUP_CODES", "VIEW"), async (req, res) => {
  try {
    const buffer = await GroupCodeImportService.buildTemplate();
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", 'attachment; filename="Group_Codes_Template.xlsx"');
    res.send(Buffer.from(buffer));
  } catch (err) {
    console.error("GROUP CODE TEMPLATE ERROR:", err);
    res.status(500).json({ message: "Failed to generate template" });
  }
});

// Shared by preview + import: returns the parse result, or sends the 400
// for an empty file / missing required columns and returns null.
async function parseGroupCodeImportFile(req, res) {
  if (!req.file) {
    res.status(400).json({ message: "No file uploaded" });
    return null;
  }
  const parsed = await GroupCodeImportService.parseAndValidateRows(req.file.buffer, req.file.originalname);
  if (parsed.headers.length === 0) {
    res.status(400).json({ message: "The file appears to be empty" });
    return null;
  }
  if (parsed.missingRequiredColumns) {
    res.status(400).json({
      message: `Could not find the required column(s): ${parsed.missingRequiredColumns.join(", ")}`,
      missingColumns: parsed.missingRequiredColumns,
      headers: parsed.headers,
    });
    return null;
  }
  return parsed;
}

app.post(
  "/api/group-codes/import/preview",
  authenticateToken,
  authorizePermission("FILESETUP.GROUP_CODES", "CONFIGURE"),
  handleUpload(coaImportUpload.single("file")),
  async (req, res) => {
    try {
      const parsed = await parseGroupCodeImportFile(req, res);
      if (!parsed) return;
      const { ready, skipped, warnings } = parsed;
      res.json({
        success: true,
        totalRows: ready.length + skipped.length,
        readyCount: ready.length,
        ready: ready.map((r) => ({
          row: r.rowNum,
          groupCode: r.groupCode,
          groupDescription: r.groupDescription,
          accountClass: r.accountClass,
          reportSection: r.reportSection,
          displayOrder: r.displayOrder,
          status: r.status,
        })),
        skipped,
        warnings,
      });
    } catch (err) {
      console.error("GROUP CODE IMPORT PREVIEW ERROR:", err);
      res.status(500).json({ message: "Failed to read the file. Please check its format and try again." });
    }
  }
);

app.post(
  "/api/group-codes/import",
  authenticateToken,
  authorizePermission("FILESETUP.GROUP_CODES", "CONFIGURE"),
  handleUpload(coaImportUpload.single("file")),
  async (req, res) => {
    try {
      const parsed = await parseGroupCodeImportFile(req, res);
      if (!parsed) return;
      const { ready, skipped, warnings } = parsed;

      let imported;
      try {
        imported = await GroupCodeImportService.insertGroupCodeRows(ready);
      } catch (insertErr) {
        // insertGroupCodeRows already rolled back - zero rows from this
        // request were committed. A duplicate here means another user
        // created one of these codes after this request validated the file.
        console.error("GROUP CODE IMPORT - BATCH INSERT FAILED, ROLLED BACK:", insertErr);
        const concurrent = insertErr && insertErr.code === "ER_DUP_ENTRY";
        return res.status(concurrent ? 409 : 500).json({
          success: false,
          message: concurrent
            ? "Another user created one of these Group Codes while the import was running. The import was rolled back and no Group Codes were imported. Please try again."
            : "Import failed and was rolled back. No Group Codes were imported from this file. Please try again.",
          skipped,
          warnings,
        });
      }

      res.json({ success: true, imported, skippedCount: skipped.length, skipped, warnings });
    } catch (err) {
      console.error("GROUP CODE IMPORT ERROR:", err);
      res.status(500).json({ message: "Failed to import group codes. Please check the file and try again." });
    }
  }
);

app.post("/api/group-codes", authenticateToken, authorizePermission("FILESETUP.GROUP_CODES", "CONFIGURE"), async (req, res) => {
  try {
    const { groupCode, groupDescription, accountClass, status, reportSection, displayOrder } = req.body;

    // Phase M.1: report_section validity is now checked against the
    // report_sections master table (DB-backed), so this call is awaited.
    const check = await GroupCodeClassification.validateGroupCodeClassification({ accountClass, reportSection, displayOrder });
    if (!check.ok) return res.status(400).json({ message: check.error });

    const [result] = await pool.execute(
      `INSERT INTO account_group_codes
       (group_code, group_description, account_class, report_section, display_order, status)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        groupCode,
        groupDescription,
        accountClass || "",
        check.value.reportSection,
        check.value.displayOrder,
        status || "ACTIVE",
      ]
    );

    res.json({
      success: true,
      message: "Group code created successfully",
      id: result.insertId,
    });
  } catch (err) {
    console.error("CREATE GROUP CODE ERROR:", err);

    if (err.code === "ER_DUP_ENTRY") {
      return res.status(400).json({ message: "Group code already exists" });
    }

    res.status(500).json({ message: "Failed to create group code" });
  }
});

app.put("/api/group-codes/:id", authenticateToken, authorizePermission("FILESETUP.GROUP_CODES", "CONFIGURE"), async (req, res) => {
  try {
    const { id } = req.params;
    const { groupCode, groupDescription, accountClass, status, reportSection, displayOrder } = req.body;

    // Backward compatible: a payload that omits reportSection AND
    // displayOrder does not touch those columns at all - an existing
    // classification survives an old client's edit. Only when the user
    // explicitly sends one of them do we validate + update it.
    const touchesClassification =
      Object.prototype.hasOwnProperty.call(req.body, "reportSection") ||
      Object.prototype.hasOwnProperty.call(req.body, "displayOrder");

    const setCols = ["group_code = ?", "group_description = ?", "account_class = ?", "status = ?"];
    const params = [groupCode, groupDescription, accountClass || "", status || "ACTIVE"];

    if (touchesClassification) {
      const check = await GroupCodeClassification.validateGroupCodeClassification({ accountClass, reportSection, displayOrder });
      if (!check.ok) return res.status(400).json({ message: check.error });
      setCols.push("report_section = ?", "display_order = ?");
      params.push(check.value.reportSection, check.value.displayOrder);
    }

    params.push(id);

    await pool.execute(
      `UPDATE account_group_codes SET ${setCols.join(", ")} WHERE id = ?`,
      params
    );

    res.json({
      success: true,
      message: "Group code updated successfully",
    });
  } catch (err) {
    console.error("UPDATE GROUP CODE ERROR:", err);
    res.status(500).json({ message: "Failed to update group code" });
  }
});

app.delete("/api/group-codes/:id", authenticateToken, authorizePermission("FILESETUP.GROUP_CODES", "CONFIGURE"), async (req, res) => {
  try {
    const { id } = req.params;

    // Phase H.1 integrity safeguard: a Group Code that is still assigned to
    // Chart of Accounts rows must not be deleted, or those COA rows would be
    // orphaned on the financial statements. coa_groups links to
    // account_group_codes by the group_code STRING (there is no DB foreign
    // key), so this is an explicit application-level reference check. No
    // cascade, no reassignment, no NULLing - the user detaches the accounts
    // first (or sets the Group Code Inactive). If the id does not exist the
    // pre-existing lenient behaviour is preserved (DELETE hits 0 rows, still
    // reports success).
    const [ownerRows] = await pool.execute(
      "SELECT group_code AS groupCode FROM account_group_codes WHERE id = ?",
      [id]
    );
    if (ownerRows.length) {
      const [usageRows] = await pool.execute(
        "SELECT COUNT(*) AS refCount FROM coa_groups WHERE group_code = ?",
        [ownerRows[0].groupCode]
      );
      const refCount = Number(usageRows[0].refCount) || 0;
      if (refCount > 0) {
        return res.status(409).json({
          message:
            "This Group Code cannot be deleted because it is assigned to one or more Chart of Accounts records.",
          code: "GROUP_CODE_IN_USE",
          error: "GROUP_CODE_IN_USE",
          references: { coaGroups: refCount },
        });
      }
    }

    await pool.execute("DELETE FROM account_group_codes WHERE id = ?", [id]);

    res.json({
      success: true,
      message: "Group code deleted successfully",
    });
  } catch (err) {
    console.error("DELETE GROUP CODE ERROR:", err);
    res.status(500).json({ message: "Failed to delete group code" });
  }
});

// ===================== REPORT SECTIONS API (Phase M.1) =====================
// Dynamic master data for the Report Section catalog Group Code's
// report_section column validates against - replaces what used to be a
// hard-coded array (see reportSectionService.js's header comment for the
// full architecture note). Purely metadata, read-only with respect to
// every transaction module, COA, tax/EWT/VAT, and currency logic - nothing
// here touches account_group_codes' group_code/group_description/
// account_class/status columns, coa_groups, or any ledger table except a
// read-only usage COUNT(*) on account_group_codes for the delete guard.
app.get("/api/report-sections", authenticateToken, authorizePermission("FILESETUP.REPORT_SECTIONS", "VIEW"), async (req, res) => {
  try {
    const { accountClass, status } = req.query;
    const rows = await ReportSectionService.listReportSections({ accountClass, status });
    res.json(rows);
  } catch (err) {
    console.error("GET REPORT SECTIONS ERROR:", err);
    res.status(500).json({ message: "Failed to load report sections" });
  }
});

app.post("/api/report-sections", authenticateToken, authorizePermission("FILESETUP.REPORT_SECTIONS", "CONFIGURE"), async (req, res) => {
  try {
    const { code, name, accountClass, displayOrder, status } = req.body;
    const result = await ReportSectionService.createReportSection({ code, name, accountClass, displayOrder, status });
    res.json({ success: true, message: "Report section created successfully", id: result.id });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ message: err.message, ...(err.code ? { code: err.code } : {}) });
    }
    console.error("CREATE REPORT SECTION ERROR:", err);
    res.status(500).json({ message: "Failed to create report section" });
  }
});

app.put("/api/report-sections/:id", authenticateToken, authorizePermission("FILESETUP.REPORT_SECTIONS", "CONFIGURE"), async (req, res) => {
  try {
    const { id } = req.params;
    const { code, name, accountClass, displayOrder, status } = req.body;
    await ReportSectionService.updateReportSection(id, { code, name, accountClass, displayOrder, status });
    res.json({ success: true, message: "Report section updated successfully" });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ message: err.message, ...(err.code ? { code: err.code } : {}) });
    }
    console.error("UPDATE REPORT SECTION ERROR:", err);
    res.status(500).json({ message: "Failed to update report section" });
  }
});

app.delete("/api/report-sections/:id", authenticateToken, authorizePermission("FILESETUP.REPORT_SECTIONS", "CONFIGURE"), async (req, res) => {
  try {
    const { id } = req.params;
    await ReportSectionService.deleteReportSection(id);
    res.json({ success: true, message: "Report section deleted successfully" });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({
        message: err.message,
        ...(err.code ? { code: err.code } : {}),
        ...(err.references ? { references: err.references } : {}),
      });
    }
    console.error("DELETE REPORT SECTION ERROR:", err);
    res.status(500).json({ message: "Failed to delete report section" });
  }
});

app.get("/api/arap-beginning-balances/:type", authenticateToken, authorizePermission("FILESETUP.BEGINNING_BALANCES", "VIEW"), async (req, res) => {
  try {
    const { type } = req.params;
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);
    // Multi-Branch Phase C-3: only headers of the user's authorized branches.
    const bbVisibleSql = await BeginningBalanceBranchService.visibleSql(req.user, companyId, "h");

    const [rows] = await pool.execute(
      `
      SELECT
        l.id,
        h.branch_id AS branchId,
        br.name AS branchName,
        h.balance_type AS balanceType,
        DATE_FORMAT(h.balance_date, '%Y-%m-%d') AS balanceDate,
        h.currency_code AS currencyCode,
        h.currency_name AS currencyName,
        l.party_id AS partyId,
        l.party_code AS partyCode,
        l.party_name AS partyName,
        l.account_id AS accountId,
        l.account_code AS accountCode,
        l.account_title AS accountTitle,
        l.reference_no AS referenceNo,
        DATE_FORMAT(l.due_date, '%Y-%m-%d') AS dueDate,
        l.debit,
        l.credit,
        l.balance_amount AS balanceAmount,
        l.paid_amount AS paidAmount,
        l.status,
        l.currency_id AS currencyId,
        l.foreign_original_amount AS foreignOriginalAmount,
        l.foreign_paid_amount AS foreignPaidAmount,
        l.foreign_balance_amount AS foreignBalanceAmount,
        DATE_FORMAT(s.schedule_date, '%Y-%m-%d') AS scheduleDate
      FROM arap_beginning_balance_lines l
      JOIN arap_beginning_balance_headers h ON h.id = l.header_id
      LEFT JOIN branches br ON br.id = h.branch_id
      LEFT JOIN arap_payment_schedules s ON s.beginning_balance_line_id = l.id
      WHERE h.balance_type = ? AND h.company_id = ? AND ${bbVisibleSql}
      ORDER BY l.id DESC
      `,
      [type, companyId]
    );

    const linesWithCurrency = rows.filter((r) => r.currencyId);
    const snapshotsByLineId = new Map();
    if (linesWithCurrency.length) {
      const txnType = type === "AR" ? "AR_BEGINNING" : "AP_BEGINNING";
      for (const row of linesWithCurrency) {
        const snap = await TransactionCurrencyService.getSnapshot(txnType, row.id);
        if (snap) snapshotsByLineId.set(row.id, snap);
      }
    }

    res.json(
      rows.map((r) => ({
        ...r,
        currency: snapshotsByLineId.get(r.id) || null,
      }))
    );
  } catch (err) {
    console.error("GET ARAP BB ERROR:", err);
    res.status(500).json({ message: "Failed to load AR/AP beginning balances" });
  }
});

app.post("/api/arap-beginning-balances", authenticateToken, authorizePermission("FILESETUP.BEGINNING_BALANCES", "CREATE"), async (req, res) => {
  const conn = await pool.getConnection();
  let bbLockCompanyId = null;

  try {
    const {
      balanceType,
      balanceDate,
      currencyCode,
      currencyName,
      remarks,
      line,
      companyId: requestedCompanyId,
    } = req.body;

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, requestedCompanyId);
    const txnType = balanceType === "AP" ? "AP_BEGINNING" : "AR_BEGINNING";

    await conn.beginTransaction();

    // Beginning Balances always insert as immediately-effective ('Posted')
    // - Checkpoint 5 section 21 blocks create/edit/delete/import once the
    // relevant opening period is closed.
    await AccountingPeriodService.assertPeriodOpen({ companyId, transactionDate: balanceDate, operation: "CREATE", user: req.user }, conn);

    // Multi-Branch Phase C-3: the branch is resolved server-side (never
    // trusted from the request); the party and account must be shared or the
    // branch's own.
    const bbBranchId = await BeginningBalanceBranchService.resolveBeginningBalanceBranch(conn, req.user, { companyId, requestedBranchId: req.body.branchId });
    await BeginningBalanceBranchService.validateBeginningBalanceReferences(conn, {
      companyId, branchId: bbBranchId, partyIds: [line.partyId], accountIds: [line.accountId],
    });

    const currencyResult = await BeginningBalanceCurrencyService.resolveLineCurrency({
      user: req.user,
      companyId,
      transactionType: txnType,
      transactionId: null,
      currencyPayload: line.currencyId
        ? { currencyId: line.currencyId, isManualRate: line.isManualRate, exchangeRate: line.exchangeRate, rateDate: line.rateDate, overrideReason: line.overrideReason }
        : null,
      rateDate: line.rateDate || balanceDate,
    });

    const converted = BeginningBalanceCurrencyService.convertLineAmount({
      debit: line.debit,
      credit: line.credit,
      exchangeRate: currencyResult.rateInfo.exchangeRate,
    });
    const foreignOriginal = converted.foreignDebit || converted.foreignCredit;

    // Phase C-3: one header per Company + Branch + type + date (+ header
    // currency) - a second line for the same key joins the existing header
    // instead of creating a duplicate one (previously one header per line).
    await BeginningBalanceBranchService.acquireHeaderLock(conn, "arap", companyId);
    bbLockCompanyId = companyId;
    const headerId = await BeginningBalanceBranchService.findOrCreateARAPHeader(conn, {
      companyId,
      branchId: bbBranchId,
      balanceType,
      balanceDate,
      currencyCode: currencyCode || "PHP",
      currencyName: currencyName || "PHILIPPINE PESO",
      remarks: remarks || "",
      status: "Posted",
    });

    const [lineResult] = await conn.execute(
      `
      INSERT INTO arap_beginning_balance_lines
      (
        header_id,
        party_id,
        party_code,
        party_name,
        account_id,
        account_code,
        account_title,
        reference_no,
        due_date,
        debit,
        credit,
        balance_amount,
        paid_amount,
        status,
        currency_id,
        foreign_original_amount,
        foreign_paid_amount,
        foreign_balance_amount
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `,
      [
        headerId,
        line.partyId || null,
        line.partyCode || "",
        line.partyName || "",
        line.accountId || null,
        line.accountCode || "",
        line.accountTitle || "",
        line.referenceNo || "",
        line.dueDate || null,
        converted.baseDebit,
        converted.baseCredit,
        TransactionCurrencyService.roundMoney(converted.baseDebit || converted.baseCredit),
        0,
        "Unpaid",
        currencyResult.currencyId,
        foreignOriginal,
        0,
        foreignOriginal,
      ]
    );

    const lineId = lineResult.insertId;

    await TransactionCurrencyService.saveSnapshot(conn, {
      companyId,
      transactionType: txnType,
      transactionId: lineId,
      currencyId: currencyResult.currencyId,
      currencyCode: currencyResult.currencyCode,
      baseCurrencyId: currencyResult.baseCurrency.id,
      baseCurrencyCode: currencyResult.baseCurrency.currencyCode,
      rateInfo: currencyResult.rateInfo,
      foreignTotals: { foreignSubtotal: 0, foreignTax: 0, foreignEwt: 0, foreignTotal: foreignOriginal },
      baseTotals: { baseSubtotal: 0, baseTax: 0, baseEwt: 0, baseTotal: TransactionCurrencyService.roundMoney(converted.baseDebit || converted.baseCredit) },
      userId: req.user.id,
      lockNow: true,
    });

    await conn.execute(
      `
      INSERT INTO arap_payment_schedules
      (
        beginning_balance_line_id,
        schedule_date,
        amount,
        paid_amount,
        balance_amount,
        status
      )
      VALUES (?, ?, ?, ?, ?, ?)
      `,
      [
        lineId,
        line.scheduleDate || line.dueDate || balanceDate,
        Number(line.scheduleAmount || line.balanceAmount) || 0,
        0,
        Number(line.scheduleAmount || line.balanceAmount) || 0,
        "Unpaid",
      ]
    );

    // module/entityType picked from txnType (already computed above from
    // the request's own balanceType, "AP_BEGINNING" or "AR_BEGINNING") -
    // the exact same principle the DELETE audit phase already established
    // for this shared route, never hardcoded to one side.
    await logAudit(conn, {
      module: txnType,
      entityType: txnType,
      entityId: lineId,
      companyId,
      action: "CREATE",
      description: `${txnType === "AP_BEGINNING" ? "AP" : "AR"} Beginning Balance line for ${line.partyName || "unknown party"} created`,
      afterData: {
        partyName: line.partyName, referenceNo: line.referenceNo,
        debit: converted.baseDebit, credit: converted.baseCredit,
        balanceDate, branchId: bbBranchId,
      },
      user: req.user,
    });

    await conn.commit();

    res.json({ success: true, message: "Beginning balance saved successfully", headerId, branchId: bbBranchId });
  } catch (err) {
    await conn.rollback();
    console.error("SAVE ARAP BB ERROR:", err);
    res.status(err.statusCode || 500).json({ message: err.message || "Failed to save AR/AP beginning balance", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  } finally {
    if (bbLockCompanyId) await BeginningBalanceBranchService.releaseHeaderLock(conn, "arap", bbLockCompanyId);
    conn.release();
  }
});

app.put("/api/arap-beginning-balances", authenticateToken, authorizePermission("FILESETUP.BEGINNING_BALANCES", "EDIT"), async (req, res) => {
  const conn = await pool.getConnection();

  try {
    const { line, companyId: requestedCompanyId } = req.body;

    // LEFT JOIN arap_payment_schedules on this exact line's own id - purely
    // to read its current schedule_date as the EDIT-omission fallback
    // below; does not affect the company/ownership check, which still runs
    // entirely off h.company_id exactly as before.
    const [existingRows] = await conn.execute(
      `SELECT l.id, l.foreign_paid_amount AS foreignPaidAmount, l.party_name AS partyName, l.reference_no AS referenceNo,
              l.debit AS debit, l.credit AS credit, h.balance_type AS balanceType, h.balance_date AS balanceDate, h.company_id AS companyId,
              h.branch_id AS branchId, s.schedule_date AS existingScheduleDate
       FROM arap_beginning_balance_lines l JOIN arap_beginning_balance_headers h ON h.id = l.header_id
       LEFT JOIN arap_payment_schedules s ON s.beginning_balance_line_id = l.id
       WHERE l.id = ?`,
      [line.id]
    );
    if (!existingRows.length) {
      return res.status(404).json({ message: "Beginning balance line not found" });
    }
    const existing = existingRows[0];
    const txnType = existing.balanceType === "AP" ? "AP_BEGINNING" : "AR_BEGINNING";
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, requestedCompanyId);
    // Phase C-3: another branch's line answers exactly like a missing one.
    if (existing.companyId !== companyId || !(await BeginningBalanceBranchService.canSeeHeader(req.user, companyId, existing.branchId))) {
      return res.status(404).json({ message: "Beginning balance line not found" });
    }
    // The line keeps its header's branch; the edited party / account must be
    // usable there.
    await BeginningBalanceBranchService.validateBeginningBalanceReferences(conn, {
      companyId, branchId: existing.branchId, partyIds: [line.partyId], accountIds: [line.accountId],
    });

    await conn.beginTransaction();

    // Integrity fix: FOR UPDATE - the same row-lock pattern applyInvoicePayment()/
    // applyApvPayment() already take on this exact row before writing a
    // payment application, so a concurrent payment application and this
    // edit genuinely serialize instead of the edit's later UPDATE
    // silently overwriting a payment that landed in between. paid_amount/
    // foreign_paid_amount are re-read HERE, under the lock, rather than
    // trusting the pre-transaction existingRows snapshot above (which a
    // concurrent payment could have already advanced).
    const [[lockedLine]] = await conn.execute(
      "SELECT paid_amount AS paidAmount, foreign_paid_amount AS foreignPaidAmount FROM arap_beginning_balance_lines WHERE id = ? FOR UPDATE",
      [line.id]
    );
    const paidAmount = Number(lockedLine.paidAmount) || 0;

    await AccountingPeriodService.assertPeriodOpen({
      companyId, transactionDate: AccountingPeriodService.toDateOnly(existing.balanceDate),
      operation: "EDIT", user: req.user,
    }, conn);

    const currencyResult = await BeginningBalanceCurrencyService.resolveLineCurrency({
      user: req.user,
      companyId,
      transactionType: txnType,
      transactionId: line.id,
      currencyPayload: line.currencyId
        ? { currencyId: line.currencyId, isManualRate: line.isManualRate, exchangeRate: line.exchangeRate, rateDate: line.rateDate, overrideReason: line.overrideReason }
        : null,
      rateDate: line.rateDate || (existing.balanceDate instanceof Date ? existing.balanceDate.toISOString().slice(0, 10) : existing.balanceDate),
    });

    const converted = BeginningBalanceCurrencyService.convertLineAmount({
      debit: line.debit,
      credit: line.credit,
      exchangeRate: currencyResult.rateInfo.exchangeRate,
    });
    const foreignOriginal = converted.foreignDebit || converted.foreignCredit;
    const existingForeignPaid = Number(lockedLine.foreignPaidAmount) || 0;
    const foreignBalance = TransactionCurrencyService.roundMoney(Math.max(foreignOriginal - existingForeignPaid, 0));

    // Integrity fix: balance_amount is recomputed server-side from this
    // line's own authoritative original amount and its already-applied
    // paid_amount (read under the FOR UPDATE lock above) - never trusted
    // from the client's line.balanceAmount. Matches the exact formula
    // applyInvoicePayment()/applyApvPayment() already use to advance this
    // same column (GREATEST(<debit for AR | credit for AP> - paid, 0)) and
    // the formula this route's own CREATE uses when paid_amount is 0.
    const originalAmount = txnType === "AP_BEGINNING" ? converted.baseCredit : converted.baseDebit;
    const computedBalance = TransactionCurrencyService.roundMoney(Math.max(originalAmount - paidAmount, 0));

    await conn.execute(
      `
      UPDATE arap_beginning_balance_lines SET
        party_id = ?,
        party_code = ?,
        party_name = ?,
        account_id = ?,
        account_code = ?,
        account_title = ?,
        reference_no = ?,
        due_date = ?,
        debit = ?,
        credit = ?,
        balance_amount = ?,
        currency_id = ?,
        foreign_original_amount = ?,
        foreign_balance_amount = ?
      WHERE id = ?
      `,
      [
        line.partyId || null,
        line.partyCode || "",
        line.partyName || "",
        line.accountId || null,
        line.accountCode || "",
        line.accountTitle || "",
        line.referenceNo || "",
        line.dueDate || null,
        converted.baseDebit,
        converted.baseCredit,
        computedBalance,
        currencyResult.currencyId,
        foreignOriginal,
        foreignBalance,
        line.id,
      ]
    );

    await TransactionCurrencyService.saveSnapshot(conn, {
      companyId,
      transactionType: txnType,
      transactionId: line.id,
      currencyId: currencyResult.currencyId,
      currencyCode: currencyResult.currencyCode,
      baseCurrencyId: currencyResult.baseCurrency.id,
      baseCurrencyCode: currencyResult.baseCurrency.currencyCode,
      rateInfo: currencyResult.rateInfo,
      foreignTotals: { foreignSubtotal: 0, foreignTax: 0, foreignEwt: 0, foreignTotal: foreignOriginal },
      baseTotals: { baseSubtotal: 0, baseTax: 0, baseEwt: 0, baseTotal: TransactionCurrencyService.roundMoney(converted.baseDebit || converted.baseCredit) },
      userId: req.user.id,
      lockNow: true,
    });

    // Integrity fix: when the request supplies neither scheduleDate nor
    // dueDate, preserve the schedule row's own existing schedule_date
    // (read via the LEFT JOIN above) rather than falling back to NULL
    // (which violates the NOT NULL column - see the schedule_date
    // investigation) or to balanceDate (which would silently overwrite a
    // schedule date the user never touched with the beginning balance's
    // original opening date). Only used when both request fields are
    // omitted; existing.existingScheduleDate is null only in the
    // structurally-unexpected case where no schedule row exists at all.
    const existingScheduleDateISO = existing.existingScheduleDate
      ? AccountingPeriodService.toDateOnly(existing.existingScheduleDate)
      : null;

    await conn.execute(
      `
      UPDATE arap_payment_schedules SET
        schedule_date = ?,
        amount = ?,
        balance_amount = ?
      WHERE beginning_balance_line_id = ?
      `,
      [
        line.scheduleDate || line.dueDate || existingScheduleDateISO,
        Number(line.scheduleAmount || line.balanceAmount) || 0,
        Number(line.scheduleAmount || line.balanceAmount) || 0,
        line.id,
      ]
    );

    // module/entityType picked from txnType (already resolved above from the
    // row's own balance_type) - the same dynamic AR/AP selection principle
    // already established in this route's CREATE/DELETE auditing, never
    // hardcoded to one side.
    await logAudit(conn, {
      module: txnType,
      entityType: txnType,
      entityId: line.id,
      companyId,
      action: "EDIT",
      description: `${txnType === "AP_BEGINNING" ? "AP" : "AR"} Beginning Balance line for ${line.partyName || existing.partyName || "unknown party"} edited`,
      beforeData: {
        partyName: existing.partyName,
        referenceNo: existing.referenceNo,
        debit: existing.debit,
        credit: existing.credit,
        balanceDate: existing.balanceDate,
      },
      afterData: {
        partyName: line.partyName,
        referenceNo: line.referenceNo,
        debit: converted.baseDebit,
        credit: converted.baseCredit,
        balanceDate: existing.balanceDate,
      },
      user: req.user,
    });

    await conn.commit();

    res.json({ success: true, message: "Beginning balance updated successfully" });
  } catch (err) {
    await conn.rollback();
    console.error("UPDATE ARAP BB ERROR:", err);
    res.status(err.statusCode || 500).json({ message: err.message || "Failed to update AR/AP beginning balance", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  } finally {
    conn.release();
  }
});

app.delete("/api/arap-beginning-balances/:id", authenticateToken, authorizePermission("FILESETUP.BEGINNING_BALANCES", "DELETE"), async (req, res) => {
  try {
    const { id } = req.params;
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId || req.body?.companyId);

    const [ownerRows] = await pool.execute(
      `SELECT h.company_id AS companyId, h.balance_date AS balanceDate, h.balance_type AS balanceType, h.branch_id AS branchId,
              l.party_name AS partyName, l.reference_no AS referenceNo, l.debit AS debit, l.credit AS credit
       FROM arap_beginning_balance_lines l JOIN arap_beginning_balance_headers h ON h.id = l.header_id WHERE l.id = ?`,
      [id]
    );
    if (!ownerRows.length || ownerRows[0].companyId !== companyId
        || !(await BeginningBalanceBranchService.canSeeHeader(req.user, companyId, ownerRows[0].branchId))) {
      return res.status(404).json({ message: "Beginning balance line not found" });
    }
    const delDateISO = AccountingPeriodService.toDateOnly(ownerRows[0].balanceDate);
    await AccountingPeriodService.assertPeriodOpen({
      companyId, transactionDate: delDateISO,
      operation: "DELETE", user: req.user,
    });

    await pool.execute(
      `DELETE FROM arap_beginning_balance_lines WHERE id = ?`,
      [id]
    );

    // This deletes exactly ONE beginning-balance LINE (one party's opening
    // balance), never the whole header/batch - the audit event is scoped to
    // match, not described as a bulk/document deletion. module/entityType
    // reuse the same AR_BEGINNING/AP_BEGINNING constant this codebase
    // already uses everywhere else for this exact concept (paymentApplicationService.js,
    // TransactionCurrencyService calls in the create/edit routes above),
    // picked from the row's own balance_type - never guessed.
    const bbModule = ownerRows[0].balanceType === "AP" ? "AP_BEGINNING" : "AR_BEGINNING";
    await logAudit(pool, {
      module: bbModule,
      entityType: bbModule,
      entityId: Number(id),
      companyId,
      action: "DELETE",
      description: `${bbModule === "AP_BEGINNING" ? "AP" : "AR"} Beginning Balance line for ${ownerRows[0].partyName || "unknown party"} deleted`,
      beforeData: {
        partyName: ownerRows[0].partyName,
        referenceNo: ownerRows[0].referenceNo,
        debit: ownerRows[0].debit,
        credit: ownerRows[0].credit,
        balanceDate: delDateISO,
      },
      user: req.user,
    });

    res.json({ success: true, message: "Beginning balance removed successfully" });
  } catch (err) {
    console.error("DELETE ARAP BB ERROR:", err);
    res.status(err.statusCode || 500).json({ message: err.statusCode ? err.message : "Failed to remove beginning balance", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  }
});

// GL beginning balances previously had no backend at all - the manual
// entry page only console.logged. These make it real, and are also what
// the GL import commit path (services/beginningBalanceImportService.js)
// calls into via GLBeginningBalanceService directly.
app.get("/api/gl-beginning-balances", authenticateToken, authorizePermission("FILESETUP.BEGINNING_BALANCES", "VIEW"), async (req, res) => {
  try {
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);
    const data = await GLBeginningBalanceService.listGLBeginningBalances(companyId, {
      visibilitySql: await BeginningBalanceBranchService.visibleSql(req.user, companyId, "h"),
    });
    res.json(data);
  } catch (err) {
    console.error("LIST GL BB ERROR:", err);
    res.status(500).json({ message: "Failed to load GL beginning balances" });
  }
});

app.post("/api/gl-beginning-balances", authenticateToken, authorizePermission("FILESETUP.BEGINNING_BALANCES", "CREATE"), async (req, res) => {
  try {
    const { header, rows } = req.body;

    if (!header || !header.date) {
      return res.status(400).json({ message: "Beginning balance date is required" });
    }
    if (!Array.isArray(rows) || rows.length === 0) {
      return res.status(400).json({ message: "At least one line is required" });
    }

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, header.companyId);
    const { headerId, branchId } = await GLBeginningBalanceService.createGLBeginningBalance({ header, rows, user: req.user, companyId });
    res.json({ success: true, message: "GL beginning balance saved successfully", headerId, branchId });
  } catch (err) {
    console.error("SAVE GL BB ERROR:", err);
    res.status(err.statusCode || 500).json({ message: err.message || "Failed to save GL beginning balance", ...(err.statusCode && err.code ? { code: err.code } : {}) });
  }
});


// ====================== TRIAL BALANCE REPORT =================

app.get("/api/reports/trial-balance", authenticateToken, authorizePermission("REPORTS.FINANCIAL", "VIEW"), async (req, res) => {
  try {
    const { from, to } = req.query;
    // Same explicit, validated company as the Trial Balance status and
    // checker - a Super Admin or multi-company user must choose; there is
    // no lowest/first-company default here.
    const companyId = await TrialBalanceCheckerService.resolveSelectedCompany(req.user, req.query.companyId);
    const rows = await TrialBalanceDifferenceService.getTrialBalanceRows({ from, to, companyId });
    res.json(rows);
  } catch (err) {
    console.error("TRIAL BALANCE REPORT ERROR:", err.message);
    if (err.statusCode) return res.status(err.statusCode).json({ message: err.message });
    res.status(500).json({
      message: "Failed to generate trial balance",
      error: err.message,
    });
  }
});

// ====================== ACCOUNT ANALYSIS REPORT =================

app.get("/api/reports/account-analysis", authenticateToken, authorizePermission("REPORTS.FINANCIAL", "VIEW"), async (req, res) => {
  try {
    const { from, to, accountCode } = req.query;

    if (!accountCode) {
      return res.status(400).json({ message: "Account code is required" });
    }
    if (!from || !to) {
      return res.status(400).json({ message: "from and to dates are required" });
    }

    // Same explicit, validated company as the Trial Balance report it is
    // opened from (resolveSelectedCompany): only a single-company user may
    // omit companyId; a Super Admin or multi-company user must send one -
    // no lowest/first-company default.
    const companyId = await TrialBalanceCheckerService.resolveSelectedCompany(req.user, req.query.companyId);

    // Reports Batch 1: previously a hand-rolled 6-source UNION (APV/CV/
    // AR-AP-Beginning/JV/Petty-Cash/Memo) missing Invoice, OR, and GL
    // Beginning Balance, and with no true opening balance before `from`
    // (running_balance started at 0 for the range instead of continuing
    // from history). Now backed by financialStatementService.js, which
    // reuses LedgerReportService's canonical 9-source union (the same one
    // General Ledger/Trial Balance/Cash Flow Statement use) plus
    // LedgerReportService.getBeginningBalances for a real opening balance -
    // same engine, same posted-only/company-scope guarantees, no new
    // recognition model invented. Response shape (a flat array of
    // {transaction_date, source_type, reference_no, transaction_id,
    // account_code, account_title, particulars, debit, credit,
    // running_balance}) is unchanged - the frontend is untouched - with
    // `beginning_balance` newly added per row (mirrors General Ledger's
    // existing per-row beginning_balance convention).
    const rows = await FinancialStatementService.getAccountAnalysisRows({ companyId, accountCode, from, to });

    res.json(rows);
  } catch (err) {
    console.error("ACCOUNT ANALYSIS REPORT ERROR:", err.message);
    if (err.statusCode) return res.status(err.statusCode).json({ message: err.message });
    res.status(500).json({
      message: "Failed to generate account analysis",
      error: err.message,
    });
  }
});

// ====================== GENERAL LEDGER REPORT ======================
// Same engine the Cash Flow Statement below reuses (LedgerReportService),
// just without the account filter - every account with activity in range.

app.get("/api/reports/general-ledger", authenticateToken, authorizePermission("REPORTS.FINANCIAL", "VIEW"), async (req, res) => {
  try {
    const { from, to, accountCode } = req.query;

    if (!from || !to) {
      return res.status(400).json({ message: "from and to dates are required" });
    }

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);
    const accountCodes = accountCode ? [accountCode] : null;

    const [rows, beginningBalances] = await Promise.all([
      LedgerReportService.getLedgerRows({ from, to, accountCodes, companyId }),
      LedgerReportService.getBeginningBalances({ before: from, accountCodes, companyId }),
    ]);

    res.json(
      rows.map((row) => ({
        ...row,
        beginning_balance: beginningBalances[row.account_code] || 0,
      }))
    );
  } catch (err) {
    sendRouteError(res, err, "GENERAL LEDGER REPORT ERROR", "Failed to generate general ledger"); // D1: refusals keep 403; no internal detail on a 500
  }
});

// ====================== CASH FLOW STATEMENT (Cash Receipts & Disbursements) ==
// Reuses LedgerReportService, scoped to accounts flagged BANK / CASH via
// bank_codes (the same table Bank Reconciliation relies on, kept in sync
// with COA's "BANK / CASH" validation by syncBankCodeForAccount).

app.get("/api/reports/cash-flow-statement", authenticateToken, authorizePermission("REPORTS.FINANCIAL", "VIEW"), async (req, res) => {
  try {
    const { from, to } = req.query;

    if (!from || !to) {
      return res.status(400).json({ message: "from and to dates are required" });
    }

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const [bankAccounts] = await pool.execute(
      `SELECT coa_code, account_name, bank_name FROM bank_codes WHERE status = 'ACTIVE' AND coa_code IS NOT NULL AND coa_code != ''`
    );

    const accountCodes = bankAccounts.map((b) => b.coa_code);

    if (accountCodes.length === 0) {
      return res.json({ accounts: [], totalBeginningBalance: 0, totalEndingBalance: 0 });
    }

    const [rows, beginningBalances] = await Promise.all([
      LedgerReportService.getLedgerRows({ from, to, accountCodes, companyId }),
      LedgerReportService.getBeginningBalances({ before: from, accountCodes, companyId }),
    ]);

    const byAccount = new Map();
    for (const code of accountCodes) {
      const label = bankAccounts.find((b) => b.coa_code === code);
      byAccount.set(code, {
        accountCode: code,
        accountTitle: (label && (label.account_name || label.bank_name)) || code,
        beginningBalance: beginningBalances[code] || 0,
        rows: [],
        endingBalance: beginningBalances[code] || 0,
      });
    }

    for (const row of rows) {
      const acct = byAccount.get(row.account_code);
      if (!acct) continue;
      acct.rows.push(row);
      acct.endingBalance = acct.beginningBalance + Number(row.running_balance || 0);
    }

    const accounts = Array.from(byAccount.values());
    const totalBeginningBalance = accounts.reduce((sum, a) => sum + a.beginningBalance, 0);
    const totalEndingBalance = accounts.reduce((sum, a) => sum + a.endingBalance, 0);

    res.json({ accounts, totalBeginningBalance, totalEndingBalance });
  } catch (err) {
    console.error("CASH FLOW STATEMENT REPORT ERROR:", err.message);
    res.status(500).json({
      message: "Failed to generate cash flow statement",
      error: err.message,
    });
  }
});

// ====================== DAILY CASH POSITION REPORT ======================
// Third of the 9 previously-"Coming Soon" reports identified in the
// technical documentation audit. Same architecture and same bank_codes
// account universe as Cash Flow Statement immediately above - not a new
// recognition query: reuses the identical getBeginningBalances/getLedgerRows
// calls, just scoped to a single reporting date (from = to = date) instead
// of a range, with each account's debit/credit split into explicit Cash
// Receipts/Cash Disbursements totals rather than exposing full row detail.
// endingBalance = beginningBalance + (receipts - disbursements), the same
// arithmetic Cash Flow Statement's own endingBalance = beginningBalance +
// running_balance already performs. Internal transfers between two cash/
// bank accounts are NOT netted - Cash Flow Statement doesn't net them
// either, and no transfer-detection mechanism exists anywhere in this
// codebase to reuse. No AR/AP/tax logic touched; read-only.
app.get("/api/reports/daily-cash-position", authenticateToken, authorizePermission("REPORTS.FINANCIAL", "VIEW"), async (req, res) => {
  try {
    const { date } = req.query;
    const periodFrom = req.query.from || date;
    const periodTo = req.query.to || date;

    if (!periodFrom || !periodTo) {
      return res.status(400).json({ message: "date is required" });
    }

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const [bankAccounts] = await pool.execute(
      `SELECT coa_code, account_name, bank_name FROM bank_codes WHERE status = 'ACTIVE' AND coa_code IS NOT NULL AND coa_code != ''`
    );

    const accountCodes = bankAccounts.map((b) => b.coa_code);

    if (accountCodes.length === 0) {
      return res.json({
        asOfDate: periodTo,
        accounts: [],
        totalBeginningBalance: 0,
        totalCashReceipts: 0,
        totalCashDisbursements: 0,
        totalNetMovement: 0,
        totalEndingBalance: 0,
      });
    }

    const [rows, beginningBalances] = await Promise.all([
      LedgerReportService.getLedgerRows({ from: periodFrom, to: periodTo, accountCodes, companyId }),
      LedgerReportService.getBeginningBalances({ before: periodFrom, accountCodes, companyId }),
    ]);

    const byAccount = new Map();
    for (const code of accountCodes) {
      const label = bankAccounts.find((b) => b.coa_code === code);
      byAccount.set(code, {
        accountCode: code,
        accountTitle: (label && (label.account_name || label.bank_name)) || code,
        beginningBalance: beginningBalances[code] || 0,
        cashReceipts: 0,
        cashDisbursements: 0,
      });
    }

    for (const row of rows) {
      const acct = byAccount.get(row.account_code);
      if (!acct) continue;
      acct.cashReceipts += Number(row.debit || 0);
      acct.cashDisbursements += Number(row.credit || 0);
    }

    const accounts = Array.from(byAccount.values()).map((a) => {
      const netMovement = a.cashReceipts - a.cashDisbursements;
      return { ...a, netMovement, endingBalance: a.beginningBalance + netMovement };
    });

    const totalBeginningBalance = accounts.reduce((sum, a) => sum + a.beginningBalance, 0);
    const totalCashReceipts = accounts.reduce((sum, a) => sum + a.cashReceipts, 0);
    const totalCashDisbursements = accounts.reduce((sum, a) => sum + a.cashDisbursements, 0);
    const totalNetMovement = accounts.reduce((sum, a) => sum + a.netMovement, 0);
    const totalEndingBalance = accounts.reduce((sum, a) => sum + a.endingBalance, 0);

    res.json({
      asOfDate: periodTo,
      accounts,
      totalBeginningBalance,
      totalCashReceipts,
      totalCashDisbursements,
      totalNetMovement,
      totalEndingBalance,
    });
  } catch (err) {
    console.error("DAILY CASH POSITION REPORT ERROR:", err.message);
    res.status(500).json({
      message: "Failed to generate Daily Cash Position report",
      error: err.message,
    });
  }
});

// ====================== BOOKS OF ACCOUNTS - JOURNAL BOOK ======================
// Reports Phase L.1: the first of the seven "Books of Accounts" menu items
// (see reportsMenuConfig.js) - the other six stay path:null/"Coming Soon".
// Reuses LedgerReportService.getJournalBookRows, itself a thin filter
// (source_type = 'JV') over the same canonical buildTransactionUnionSql
// every other ledger/financial report is built on - Posted-only and company
// isolation are inherited unchanged, no new recognition logic. Reuses the
// existing REPORTS.FINANCIAL permission (same as Trial Balance / General
// Ledger / Cash Flow) rather than introducing a new Books-of-Accounts
// permission module for this single low-risk book.
app.get("/api/reports/books/journal", authenticateToken, authorizePermission("REPORTS.FINANCIAL", "VIEW"), async (req, res) => {
  try {
    const { from, to } = req.query;

    if (!from || !to) {
      return res.status(400).json({ message: "from and to dates are required" });
    }

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const rows = await LedgerReportService.getJournalBookRows({ from, to, companyId });
    res.json(rows);
  } catch (err) {
    sendRouteError(res, err, "JOURNAL BOOK REPORT ERROR", "Failed to generate Journal Book"); // D1: refusals keep 403; no internal detail on a 500
  }
});

// ====================== BOOKS OF ACCOUNTS - INCOME BOOK ======================
// Reports Phase L.2: second Books of Accounts item. Same architecture as
// Journal Book (Phase L.1) - source_type = 'INV' only, via the shared
// LedgerReportService.getBookRows engine. No invoice creation/posting/
// approval/tax logic touched; read-only.
app.get("/api/reports/books/income", authenticateToken, authorizePermission("REPORTS.FINANCIAL", "VIEW"), async (req, res) => {
  try {
    const { from, to } = req.query;

    if (!from || !to) {
      return res.status(400).json({ message: "from and to dates are required" });
    }

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const rows = await LedgerReportService.getIncomeBookRows({ from, to, companyId });
    res.json(rows);
  } catch (err) {
    console.error("INCOME BOOK REPORT ERROR:", err.message);
    res.status(500).json({
      message: "Failed to generate Income Book",
      error: err.message,
    });
  }
});

// ====================== BOOKS OF ACCOUNTS - CASH RECEIPT BOOK ======================
// Reports Phase L.3: third Books of Accounts item. Same architecture as
// Journal Book (Phase L.1) / Income Book (Phase L.2) - source_type = 'OR'
// only, via the shared LedgerReportService.getBookRows engine. No Official
// Receipt creation/settlement/application/tax logic touched; read-only.
app.get("/api/reports/books/cash-receipt", authenticateToken, authorizePermission("REPORTS.FINANCIAL", "VIEW"), async (req, res) => {
  try {
    const { from, to } = req.query;

    if (!from || !to) {
      return res.status(400).json({ message: "from and to dates are required" });
    }

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const rows = await LedgerReportService.getCashReceiptBookRows({ from, to, companyId });
    res.json(rows);
  } catch (err) {
    console.error("CASH RECEIPT BOOK REPORT ERROR:", err.message);
    res.status(500).json({
      message: "Failed to generate Cash Receipt Book",
      error: err.message,
    });
  }
});

// ====================== BOOKS OF ACCOUNTS - CASH DISBURSEMENT BOOK ======================
// Reports Phase L.4: fourth Books of Accounts item. Same architecture as
// Journal Book (L.1) / Income Book (L.2) / Cash Receipt Book (L.3) -
// source_type = 'CV' only, via the shared LedgerReportService.getBookRows
// engine. No Check Voucher creation/posting/void/cancel/reversal/APV-
// settlement/tax logic touched; read-only.
app.get("/api/reports/books/cash-disbursement", authenticateToken, authorizePermission("REPORTS.FINANCIAL", "VIEW"), async (req, res) => {
  try {
    const { from, to } = req.query;

    if (!from || !to) {
      return res.status(400).json({ message: "from and to dates are required" });
    }

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const rows = await LedgerReportService.getCashDisbursementBookRows({ from, to, companyId });
    res.json(rows);
  } catch (err) {
    console.error("CASH DISBURSEMENT BOOK REPORT ERROR:", err.message);
    res.status(500).json({
      message: "Failed to generate Cash Disbursement Book",
      error: err.message,
    });
  }
});

// ====================== BOOKS OF ACCOUNTS - ACCOUNTS PAYABLE BOOK ======================
// Reports Phase L.5: fifth Books of Accounts item. Same architecture as
// Journal (L.1) / Income (L.2) / Cash Receipt (L.3) / Cash Disbursement
// (L.4) Books - source_type = 'APV' only, via the shared
// LedgerReportService.getBookRows engine. No Accounts Payable Voucher
// creation/posting/void/cancel/reversal/CV-settlement/AP-aging/tax logic
// touched; read-only. This is an accounting book (the Posted APV entries
// exactly as recognized by the canonical ledger), not an outstanding-
// payables or AP-aging report - later CV settlement never changes what it
// shows (settlement only updates apv_headers.payment_status/balance_amount,
// columns this report never reads).
app.get("/api/reports/books/accounts-payable", authenticateToken, authorizePermission("REPORTS.FINANCIAL", "VIEW"), async (req, res) => {
  try {
    const { from, to } = req.query;

    if (!from || !to) {
      return res.status(400).json({ message: "from and to dates are required" });
    }

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const rows = await LedgerReportService.getAccountsPayableBookRows({ from, to, companyId });
    res.json(rows);
  } catch (err) {
    console.error("ACCOUNTS PAYABLE BOOK REPORT ERROR:", err.message);
    res.status(500).json({
      message: "Failed to generate Accounts Payable Book",
      error: err.message,
    });
  }
});

// Reports Phase L.6: sixth Book of Accounts - source_type = 'PETTY CASH'
// from the canonical LedgerReportService union (buildTransactionUnionSql).
// No PCV creation/editing/posting/currency/reversal logic anywhere here -
// read-only, and no PCV-specific lifecycle handling is needed either: the
// repository has no /void, /cancel, or /reverse route for petty-cash at all
// (only Draft and Posted, both enforced by the shared postedOnlySql filter
// already used everywhere else), so a Posted PCV shows here exactly once,
// exactly as recognized by the canonical ledger.
app.get("/api/reports/books/petty-cash", authenticateToken, authorizePermission("REPORTS.FINANCIAL", "VIEW"), async (req, res) => {
  try {
    const { from, to } = req.query;

    if (!from || !to) {
      return res.status(400).json({ message: "from and to dates are required" });
    }

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const rows = await LedgerReportService.getPettyCashBookRows({ from, to, companyId });
    res.json(rows);
  } catch (err) {
    console.error("PETTY CASH BOOK REPORT ERROR:", err.message);
    res.status(500).json({
      message: "Failed to generate Petty Cash Book",
      error: err.message,
    });
  }
});

// Reports Phase L.7: seventh and final individual Book of Accounts - a
// single combined Book over TWO source types confirmed by reading
// buildTransactionUnionSql directly: 'DEBIT MEMO' and 'CREDIT MEMO'
// (CONCAT(h.memo_type, ' MEMO') from the shared memo_headers/memo_lines
// pair's memo_type ENUM). No memo creation/editing/posting/currency/
// reversal logic anywhere here - read-only, and no memo-specific lifecycle
// handling is needed either: like Petty Cash, the repository has no
// /void, /cancel, or /reverse route for either Debit or Credit Memo (only
// Draft and Posted, both enforced by the shared postedOnlySql filter
// already used everywhere else), so a Posted Debit or Credit Memo shows
// here exactly once, exactly as recognized by the canonical ledger.
app.get("/api/reports/books/debit-credit-memo", authenticateToken, authorizePermission("REPORTS.FINANCIAL", "VIEW"), async (req, res) => {
  try {
    const { from, to } = req.query;

    if (!from || !to) {
      return res.status(400).json({ message: "from and to dates are required" });
    }

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const rows = await LedgerReportService.getDebitCreditMemoBookRows({ from, to, companyId });
    res.json(rows);
  } catch (err) {
    console.error("DEBIT/CREDIT MEMO BOOK REPORT ERROR:", err.message);
    res.status(500).json({
      message: "Failed to generate Debit/Credit Memo Book",
      error: err.message,
    });
  }
});

// ====================== BOOKS OF ACCOUNTS - SUMMARY OF BOOKS BY TOTALS ======================
// First of the 9 previously-"Coming Soon" reports identified in the
// technical documentation audit. Same architecture as the 7 individual
// Books above - Posted-only, company-scoped, transaction_date-ranged, via
// the shared LedgerReportService engine. Not a new recognition query: it
// re-runs the exact same 7 getXBookRows() calls each individual Book page
// already uses and reduces each to its own {totalDebit, totalCredit}, then
// adds a grand total across all 7 - mathematically identical to opening
// each of the 7 Book pages and reading their own TOTAL row. No AP/AR/tax
// logic touched; read-only.
app.get("/api/reports/books/summary-totals", authenticateToken, authorizePermission("REPORTS.FINANCIAL", "VIEW"), async (req, res) => {
  try {
    const { from, to } = req.query;

    if (!from || !to) {
      return res.status(400).json({ message: "from and to dates are required" });
    }

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const summary = await LedgerReportService.getBooksSummaryTotals({ from, to, companyId });
    res.json(summary);
  } catch (err) {
    console.error("SUMMARY OF BOOKS BY TOTALS REPORT ERROR:", err.message);
    res.status(500).json({
      message: "Failed to generate Summary of Books by Totals",
      error: err.message,
    });
  }
});

// ====================== BOOKS OF ACCOUNTS - NET SUMMARY OF BOOKS ======================
// Second of the 9 previously-"Coming Soon" reports identified in the
// technical documentation audit. Same architecture as Summary of Books by
// Totals immediately above - Posted-only, company-scoped, transaction_date-
// ranged. Not a new recognition query and not a new aggregation: it calls
// LedgerReportService.getNetSummaryOfBooks(), which itself calls the
// unchanged getBooksSummaryTotals() and only adds a derived `net` field
// (totalDebit - totalCredit) per Book. No AR/AP/tax logic touched;
// read-only.
app.get("/api/reports/books/net-summary", authenticateToken, authorizePermission("REPORTS.FINANCIAL", "VIEW"), async (req, res) => {
  try {
    const { from, to } = req.query;

    if (!from || !to) {
      return res.status(400).json({ message: "from and to dates are required" });
    }

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const summary = await LedgerReportService.getNetSummaryOfBooks({ from, to, companyId });
    res.json(summary);
  } catch (err) {
    console.error("NET SUMMARY OF BOOKS REPORT ERROR:", err.message);
    res.status(500).json({
      message: "Failed to generate Net Summary of Books",
      error: err.message,
    });
  }
});

// ====================== OUTPUT VAT REPORT =================

app.get("/api/reports/output-vat", authenticateToken, authorizePermission("REPORTS.BIR_COMPLIANCE", "VIEW"), async (req, res) => {
  try {
    const { from, to, accountCode } = req.query;
    if (!from || !to) {
      return res.status(400).json({ message: "from and to dates are required" });
    }

    // Phase 7F: structured-first (transaction_tax_entries OUTPUT_VAT rows,
    // classified by the Phase 7E vat_treatment snapshot) with a GL fallback
    // for historical Invoices and every OR (which never write structured
    // entries) - see outputVatReportService.js. Posted-only + company-scoped
    // are enforced inside the service the same way every other report is.
    // accountCode is still used, but only for the GL fallback path (the
    // structured path identifies Output VAT by entry_type, not by account).
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const report = await OutputVatReportService.getOutputVatReport({ companyId, from, to, accountCode });
    res.json(report);
  } catch (err) {
    console.error("OUTPUT VAT REPORT ERROR:", err.message);
    res.status(500).json({
      message: "Failed to generate output VAT report",
      error: err.message,
    });
  }
});

// ====================== INCOME STATEMENT REPORT ======================

// Reports Phase B: additive, opt-in structured view. `?view=structured`
// delegates to the canonical financialStatementStructureService model
// (Condensed/Detailed, current / previous-month / YTD columns, readiness +
// unclassified diagnostics, optional strict gate). ANY request WITHOUT
// view=structured falls through to the byte-identical legacy flat response
// below - shape, status codes and callers unchanged.
async function handleStructuredIncomeStatement(req, res) {
  const parsed = StructuredStatementRequest.parseIncomeStatementParams(req.query);
  if (!parsed.ok) return res.status(parsed.status).json(parsed.body);

  const { mode, strict, periods } = parsed.value;
  // Same backend-authoritative company scope as the legacy branch:
  // resolveCompanyIdForWrite validates any requested companyId against the
  // authenticated user's companies (or falls back to their own).
  const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

  const model = await FinancialStatementStructureService.buildIncomeStatement({
    companyId,
    mode,
    periods: periods.map((p) => ({ key: p.key, label: p.bandLabel, from: p.from, to: p.to })),
  });

  if (strict) {
    const gate = StructuredStatementRequest.evaluateStrict(model);
    if (gate.blocked) return res.status(gate.status).json(gate.body);
  }

  const columns = periods.map((p) => ({
    key: p.key,
    label: p.bandLabel,
    periodLabel: p.periodLabel,
    from: p.from,
    to: p.to,
  }));
  return res.json({
    ...model,
    view: "structured",
    columns,
    meta: { ...model.meta, view: "structured", periods: columns },
  });
}

app.get("/api/reports/income-statement", authenticateToken, authorizePermission("REPORTS.FINANCIAL", "VIEW"), async (req, res) => {
  try {
    if (req.query.view === "structured") {
      return await handleStructuredIncomeStatement(req, res);
    }

    const { from, to } = req.query;
    // Checkpoint 6A fixed company scoping here (company_id = ? on every
    // branch). chart_of_accounts/coa_groups/account_group_codes remain
    // intentionally NOT company-filtered - single shared catalog across
    // companies (checkpoint4h_company_isolation_migration.sql), same as
    // every other report in this file.
    //
    // Reports Batch 1: Checkpoint 6A's fix only covered company scope - the
    // 6-branch UNION itself (APV/CV/GL-Beginning/AR-AP-Beginning/Petty-Cash/
    // Memo) was a real, confirmed completeness gap: Invoice and OR revenue,
    // and any JV to a Revenue/Expense account, never reached this report.
    // Now backed by financialStatementService.js, which reuses
    // LedgerReportService's canonical 9-source union - the exact set
    // General Ledger/Trial Balance/Cash Flow Statement already use - so
    // Invoice/OR/JV are included and this can't independently fall behind
    // again. GL Beginning Balance and AR/AP Beginning Balance remain
    // included exactly as they already were (not newly added, not
    // removed) - only the missing sources were added. Classification
    // (Revenue/Expense via account_group_codes/account_class), the
    // credit-minus-debit sign convention, grouping, and ordering are
    // byte-identical to the prior query.
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const rows = await FinancialStatementService.getIncomeStatementRows({ companyId, from, to });

    res.json(rows);
  } catch (err) {
    sendRouteError(res, err, "INCOME STATEMENT ERROR", "Failed to generate income statement"); // D1: refusals keep 403; no internal detail on a 500
  }
});


// ====================== BALANCE SHEET REPORT ======================

// Reports Phase C: additive, opt-in structured view. `?view=structured`
// delegates to the canonical financialStatementStructureService model
// (Condensed/Detailed; current + optional comparative as-of + DIFFERENCE;
// canonical Phase A.1 Current Year Earnings; balanceCheck; readiness +
// unclassified diagnostics; optional strict gate). ANY request WITHOUT
// view=structured falls through to the byte-identical legacy flat response
// below - shape, CYE behaviour, status codes and callers unchanged.
async function handleStructuredBalanceSheet(req, res) {
  const parsed = StructuredStatementRequest.parseBalanceSheetParams(req.query);
  if (!parsed.ok) return res.status(parsed.status).json(parsed.body);

  const { mode, strict, withDifference, columns } = parsed.value;
  // Same backend-authoritative company scope as the legacy branch.
  const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

  const model = await FinancialStatementStructureService.buildBalanceSheet({
    companyId,
    mode,
    columns: columns.map((c) => ({ key: c.key, label: c.bandLabel, date: c.date })),
    withDifference,
  });

  if (strict) {
    const gate = StructuredStatementRequest.evaluateBalanceSheetStrict(model);
    if (gate.blocked) return res.status(gate.status).json(gate.body);
  }

  // Enrich the model's slim {key,label} columns with periodLabel + date.
  // The builder-produced DIFFERENCE column (if any) has no date and passes
  // through with its label.
  const byKey = new Map(columns.map((c) => [c.key, c]));
  const enriched = model.columns.map((mc) => {
    const src = byKey.get(mc.key);
    return src
      ? { key: mc.key, label: src.bandLabel, periodLabel: src.periodLabel, date: src.date }
      : { key: mc.key, label: mc.label };
  });
  return res.json({
    ...model,
    view: "structured",
    columns: enriched,
    meta: { ...model.meta, view: "structured", asOf: enriched.filter((c) => c.date) },
  });
}

app.get("/api/reports/balance-sheet", authenticateToken, authorizePermission("REPORTS.FINANCIAL", "VIEW"), async (req, res) => {
  try {
    if (req.query.view === "structured") {
      return await handleStructuredBalanceSheet(req, res);
    }

    const { to } = req.query;
    // Checkpoint 6A: company_id = ? on every branch (chart_of_accounts/
    // coa_groups/account_group_codes remain unfiltered by design).
    //
    // Reports Batch 1: same completeness gap as Income Statement - the
    // 6-branch UNION excluded Invoice, OR, and JV, so e.g. AR built up by
    // Invoices, or any JV to an Asset/Liability/Equity account, never
    // reached this report. Now backed by financialStatementService.js
    // (LedgerReportService's canonical 9-source union, as-of "<= ?" date
    // filter). GL/AR-AP Beginning Balance remain included exactly as
    // before - only the missing sources were added.
    //
    // financialStatementService also appends a computed "Current Year
    // Earnings" equity row (calendar-year-to-`to`, since no fiscal-year
    // configuration exists in this codebase) so Assets = Liabilities +
    // Equity can hold without requiring the user to manually close every
    // Revenue/Expense account first. This is reporting-only: nothing is
    // written to the ledger, no JV is created, no account is mutated -
    // the frontend already sums any row whose group_name/account_class
    // matches "EQUITY"/"CAPITAL" into Total Capital, so no frontend change
    // is needed for it to appear correctly.
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const rows = await FinancialStatementService.getBalanceSheetRows({ companyId, to });

    res.json(rows);
  } catch (err) {
    sendRouteError(res, err, "BALANCE SHEET ERROR", "Failed to generate balance sheet"); // D1: refusals keep 403; no internal detail on a 500
  }
});

// ====================== AGING REPORT ======================
// DEPRECATED (Reports Module Audit / Reports Batch 2): superseded by
// /api/reports/ap-aging and /api/reports/ar-aging (agingReportService.js),
// which add Phase 7K Void/Cancelled + Phase 7K.1 reversal exclusion this
// inline query never received. No frontend page calls this route and no
// test exercises it. Left in place, unmodified and un-removed per Reports
// Batch 2's explicit scope (no route removal in that batch) - a candidate
// for deletion once confirmed nothing external depends on it.
app.get("/api/reports/aging", authenticateToken, authorizePermission("REPORTS.FINANCIAL", "VIEW"), async (req, res) => {
  try {
    const { type = "AP", asOf } = req.query;
    const reportType = String(type).toUpperCase();
    const reportDate = asOf || new Date().toISOString().split("T")[0];
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    if (!["AP", "AR"].includes(reportType)) {
      return res.status(400).json({ message: "Invalid aging type. Use AP or AR." });
    }

    let rows = [];

    if (reportType === "AP") {
      const [apvRows] = await pool.execute(
        `
        SELECT
          'APV' AS sourceType,
          id,
          voucher_no AS referenceNo,
          supplier_id AS partyId,
          supplier_name AS partyName,
          DATE_FORMAT(transaction_date, '%Y-%m-%d') AS transactionDate,
          DATE_FORMAT(due_date, '%Y-%m-%d') AS dueDate,
          total_credit AS totalAmount,
          COALESCE(paid_amount, 0) AS paidAmount,
          COALESCE(balance_amount, total_credit, 0) AS balanceAmount,
          GREATEST(DATEDIFF(?, COALESCE(due_date, transaction_date)), 0) AS daysPastDue
        FROM apv_headers
        WHERE COALESCE(balance_amount, total_credit, 0) > 0
          AND COALESCE(payment_status, 'Unpaid') != 'Paid'
          AND company_id = ?
        `,
        [reportDate, companyId]
      );

      rows = rows.concat(apvRows);
    }

    const [bbRows] = await pool.execute(
      `
      SELECT
        h.balance_type AS sourceType,
        l.id,
        l.reference_no AS referenceNo,
        l.party_id AS partyId,
        l.party_name AS partyName,
        DATE_FORMAT(h.balance_date, '%Y-%m-%d') AS transactionDate,
        DATE_FORMAT(l.due_date, '%Y-%m-%d') AS dueDate,
        CASE WHEN h.balance_type = 'AR' THEN l.debit ELSE l.credit END AS totalAmount,
        COALESCE(l.paid_amount, 0) AS paidAmount,
        COALESCE(
          l.balance_amount,
          CASE WHEN h.balance_type = 'AR' THEN l.debit ELSE l.credit END,
          0
        ) AS balanceAmount,
        GREATEST(DATEDIFF(?, COALESCE(l.due_date, h.balance_date)), 0) AS daysPastDue
      FROM arap_beginning_balance_lines l
      JOIN arap_beginning_balance_headers h ON h.id = l.header_id
      WHERE h.balance_type = ?
        AND h.company_id = ?
        AND COALESCE(
          l.balance_amount,
          CASE WHEN h.balance_type = 'AR' THEN l.debit ELSE l.credit END,
          0
        ) > 0
        AND COALESCE(l.status, 'Unpaid') != 'Paid'
      `,
      [reportDate, reportType, companyId]
    );

    rows = rows.concat(bbRows);

    const mappedRows = rows.map((row) => {
      const balance = Number(row.balanceAmount || 0);
      const days = Number(row.daysPastDue || 0);

      return {
        ...row,
        current: days === 0 ? balance : 0,
        days1To30: days >= 1 && days <= 30 ? balance : 0,
        days31To60: days >= 31 && days <= 60 ? balance : 0,
        days61To90: days >= 61 && days <= 90 ? balance : 0,
        over90: days > 90 ? balance : 0,
      };
    });

    res.json(mappedRows);
  } catch (err) {
    console.error("AGING REPORT ERROR:", err.message);
    res.status(500).json({
      message: "Failed to generate aging report",
      error: err.message,
    });
  }
});

// ====================== AP AGING REPORT ======================
app.get("/api/reports/ap-aging", authenticateToken, authorizePermission("REPORTS.AP", "VIEW"), async (req, res) => {
  try {
    const { asOf, currency, partyId, status, documentFrom, documentTo } = req.query;
    const reportDate = asOf || new Date().toISOString().slice(0, 10);
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const rows = await AgingReportService.getAgingRows("AP", {
      companyId,
      asOfDate: reportDate,
      currencyCode: currency,
      partyId,
      status,
      documentFrom,
      documentTo,
    });
    const bucketTotals = AgingReportService.getBucketTotals(rows);

    res.json({ asOfDate: reportDate, rows, bucketTotals });
  } catch (err) {
    // An access refusal from the company check (e.g. another company's
    // companyId -> 403) keeps its own status instead of becoming a 500.
    if (err.statusCode && err.statusCode < 500) return res.status(err.statusCode).json({ message: err.message });
    console.error("AP AGING REPORT ERROR:", err.message);
    res.status(500).json({
      message: "Failed to generate AP aging report",
      error: err.message,
    });
  }
});

app.get("/api/reports/ap-aging-summary", authenticateToken, authorizePermission("REPORTS.AP", "VIEW"), async (req, res) => {
  try {
    const { asOf, currency, partyId, status, documentFrom, documentTo } = req.query;
    const reportDate = asOf || new Date().toISOString().slice(0, 10);
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const rows = await AgingReportService.getAgingRows("AP", {
      companyId,
      asOfDate: reportDate,
      currencyCode: currency,
      partyId,
      status,
      documentFrom,
      documentTo,
    });
    const parties = AgingReportService.getSummaryByParty(rows);

    res.json({ asOfDate: reportDate, parties });
  } catch (err) {
    // An access refusal from the company check (e.g. another company's
    // companyId -> 403) keeps its own status instead of becoming a 500.
    if (err.statusCode && err.statusCode < 500) return res.status(err.statusCode).json({ message: err.message });
    console.error("AP AGING SUMMARY REPORT ERROR:", err.message);
    res.status(500).json({
      message: "Failed to generate AP aging summary report",
      error: err.message,
    });
  }
});

// ====================== AP LIST OF PAYABLES AND PAYMENTS ======================
// Seventh of the 9 previously-"Coming Soon" reports identified in the
// technical documentation audit. A period, multi-supplier summary - the
// AP structural mirror of AR Billings & Collections, NOT a copy of it:
// Payments here are reconstructed from transaction_applications (not a
// flat cv_headers total), because unlike Invoice/OR, APV/CV DO have a
// void/cancel/reverse lifecycle, and only the transaction_applications
// reconstruction self-corrects for it. Payables use the EXACT VOID/
// CANCELLED + reversal-JV exclusion agingReportService.js's own AP branch
// already established (mirrored, not imported - see
// ApListOfPayablesPaymentsService.js). agingReportService.js itself is
// NOT modified. No AR/tax logic touched; read-only.
app.get("/api/reports/ap-payables-and-payments", authenticateToken, authorizePermission("REPORTS.AP", "VIEW"), async (req, res) => {
  try {
    const { partyId, from, to } = req.query;

    if (!from || !to) {
      return res.status(400).json({ message: "from and to dates are required" });
    }

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    if (partyId) {
      const [partyRows] = await pool.execute("SELECT company_id FROM general_libraries WHERE id = ?", [partyId]);
      if (!partyRows.length || partyRows[0].company_id !== companyId) {
        return res.status(404).json({ message: "Party not found" });
      }
    }

    const report = await ApListOfPayablesPaymentsService.getApPayablesAndPayments({ from, to, companyId, partyId });

    res.json({ from, to, ...report });
  } catch (err) {
    console.error("AP LIST OF PAYABLES AND PAYMENTS REPORT ERROR:", err.message);
    res.status(500).json({
      message: "Failed to generate AP List of Payables and Payments report",
      error: err.message,
    });
  }
});

// ====================== AP LIST OF OVERDUE ACCOUNTS ======================
// Eighth of the 9 previously-"Coming Soon" reports identified in the
// technical documentation audit. Built directly on the existing,
// UNCHANGED AgingReportService - the same engine AP Aging and AP Aging
// Summary immediately above already use, and the exact AP mirror of AR
// List of Overdue Accounts. Not a new recognition query, not a new
// balance calculation: calls the unchanged getAgingRows("AP", ...) and
// drops the "current" (not-yet-due) bucket. See
// ApOverdueAccountsService.js for the full rationale, including two
// documented, inherited (not invented) characteristics: Draft APVs ARE
// included (only VOID/CANCELLED plus reversed APVs are excluded by
// Aging's own AP branch), and Debit/Credit Memos never appear (Aging's
// row source never joins memo_headers). No AR/tax logic touched;
// read-only.
app.get("/api/reports/ap-overdue-accounts", authenticateToken, authorizePermission("REPORTS.AP", "VIEW"), async (req, res) => {
  try {
    const { asOf, currency, partyId, status, documentFrom, documentTo } = req.query;
    const reportDate = asOf || new Date().toISOString().slice(0, 10);
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const { rows, bucketTotals, parties } = await ApOverdueAccountsService.getOverdueAccounts({
      companyId,
      asOfDate: reportDate,
      currencyCode: currency,
      partyId,
      status,
      documentFrom,
      documentTo,
    });

    res.json({ asOfDate: reportDate, rows, bucketTotals, parties });
  } catch (err) {
    console.error("AP LIST OF OVERDUE ACCOUNTS REPORT ERROR:", err.message);
    res.status(500).json({
      message: "Failed to generate AP List of Overdue Accounts report",
      error: err.message,
    });
  }
});

// ====================== AR AGING REPORT ======================
app.get("/api/reports/ar-aging", authenticateToken, authorizePermission("REPORTS.AR", "VIEW"), async (req, res) => {
  try {
    const { asOf, currency, partyId, status, documentFrom, documentTo } = req.query;
    const reportDate = asOf || new Date().toISOString().slice(0, 10);
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const rows = await AgingReportService.getAgingRows("AR", {
      companyId,
      asOfDate: reportDate,
      currencyCode: currency,
      partyId,
      status,
      documentFrom,
      documentTo,
    });
    const bucketTotals = AgingReportService.getBucketTotals(rows);

    res.json({ asOfDate: reportDate, rows, bucketTotals });
  } catch (err) {
    // An access refusal from the company check (e.g. another company's
    // companyId -> 403) keeps its own status instead of becoming a 500.
    if (err.statusCode && err.statusCode < 500) return res.status(err.statusCode).json({ message: err.message });
    console.error("AR AGING REPORT ERROR:", err.message);
    res.status(500).json({
      message: "Failed to generate AR aging report",
      error: err.message,
    });
  }
});

app.get("/api/reports/ar-aging-summary", authenticateToken, authorizePermission("REPORTS.AR", "VIEW"), async (req, res) => {
  try {
    const { asOf, currency, partyId, status, documentFrom, documentTo } = req.query;
    const reportDate = asOf || new Date().toISOString().slice(0, 10);
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const rows = await AgingReportService.getAgingRows("AR", {
      companyId,
      asOfDate: reportDate,
      currencyCode: currency,
      partyId,
      status,
      documentFrom,
      documentTo,
    });
    const parties = AgingReportService.getSummaryByParty(rows);

    res.json({ asOfDate: reportDate, parties });
  } catch (err) {
    // An access refusal from the company check (e.g. another company's
    // companyId -> 403) keeps its own status instead of becoming a 500.
    if (err.statusCode && err.statusCode < 500) return res.status(err.statusCode).json({ message: err.message });
    console.error("AR AGING SUMMARY REPORT ERROR:", err.message);
    res.status(500).json({
      message: "Failed to generate AR aging summary report",
      error: err.message,
    });
  }
});

// ====================== AR LIST OF OVERDUE ACCOUNTS ======================
// Sixth of the 9 previously-"Coming Soon" reports identified in the
// technical documentation audit. Built directly on the existing,
// UNCHANGED AgingReportService - the same engine AR Aging and AR Aging
// Summary immediately above already use. Not a new recognition query, not
// a new balance calculation: calls the unchanged getAgingRows("AR", ...)
// and drops the "current" (not-yet-due) bucket, since this report is
// specifically the overdue subset of Aging's inclusive row set. See
// ArOverdueAccountsService.js for the full rationale, including two
// documented, inherited (not invented) characteristics: Draft invoices
// are included (Aging's AR branch has no status filter), and Debit/Credit
// Memos never appear (Aging's row source never joins memo_headers). No
// AP/tax logic touched; read-only.
app.get("/api/reports/ar-overdue-accounts", authenticateToken, authorizePermission("REPORTS.AR", "VIEW"), async (req, res) => {
  try {
    const { asOf, currency, partyId, status, documentFrom, documentTo } = req.query;
    const reportDate = asOf || new Date().toISOString().slice(0, 10);
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const { rows, bucketTotals, parties } = await ArOverdueAccountsService.getOverdueAccounts({
      companyId,
      asOfDate: reportDate,
      currencyCode: currency,
      partyId,
      status,
      documentFrom,
      documentTo,
    });

    res.json({ asOfDate: reportDate, rows, bucketTotals, parties });
  } catch (err) {
    console.error("AR LIST OF OVERDUE ACCOUNTS REPORT ERROR:", err.message);
    res.status(500).json({
      message: "Failed to generate AR List of Overdue Accounts report",
      error: err.message,
    });
  }
});

// ====================== SUBSIDIARY LEDGER REPORT ======================

app.get("/api/reports/subsidiary-ledger", authenticateToken, authorizePermission("LEDGER.SUBSIDIARY_LEDGER", "VIEW"), async (req, res) => {
  try {
    const { type, partyId, from, to } = req.query;

    if (!type || !["AR", "AP"].includes(type)) {
      return res.status(400).json({ message: "type must be AR or AP" });
    }

    if (!partyId) {
      return res.status(400).json({ message: "partyId is required" });
    }

    // Checkpoint 6A: this query previously had NO company_id filter at all -
    // any authenticated user could pass another company's partyId and read
    // that company's real invoice/OR/CV/APV/beginning-balance data. Fixed
    // the same way every other report in this file resolves and enforces
    // company scope, plus an explicit party-ownership check (same pattern
    // used elsewhere for general_libraries records) so a cross-company
    // partyId is rejected outright rather than just returning an empty set.
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const [partyRows] = await pool.execute("SELECT company_id FROM general_libraries WHERE id = ?", [partyId]);
    if (!partyRows.length || partyRows[0].company_id !== companyId) {
      return res.status(404).json({ message: "Party not found" });
    }

    const query =
      type === "AR"
        ? `
      SELECT
        transaction_date, source_type, reference_no, transaction_id, particulars, debit, credit,
        SUM(debit - credit) OVER (ORDER BY transaction_date, sort_order, id) AS running_balance
      FROM (
        SELECT
          id, DATE_FORMAT(transaction_date, '%Y-%m-%d') AS transaction_date,
          'INV' AS source_type, voucher_no AS reference_no, id AS transaction_id,
          COALESCE(description, '') AS particulars,
          -- P0 TC1-062 mirror: the invoice's AR control amount, not total_debit.
          ${INV_ORIGINAL_SQL} AS debit, 0 AS credit, 1 AS sort_order
        FROM invoice_headers
        LEFT JOIN ${ControlAmountService.aggregateSql("INV")} ca ON ca.doc_id = invoice_headers.id
        WHERE customer_id = ? AND transaction_date BETWEEN ? AND ? AND company_id = ? AND ${postedOnlySql("invoice_headers")}

        UNION ALL

        SELECT
          id, DATE_FORMAT(transaction_date, '%Y-%m-%d') AS transaction_date,
          'OR' AS source_type, voucher_no AS reference_no, id AS transaction_id,
          COALESCE(description, '') AS particulars,
          -- P0: what the OR actually settled on the AR control account.
          0 AS debit, ${ControlAmountService.paymentSettledExpr("OR", "or_headers.total_debit", "ca")} AS credit, 2 AS sort_order
        FROM or_headers
        LEFT JOIN ${ControlAmountService.aggregateSql("OR")} ca ON ca.doc_id = or_headers.id
        WHERE customer_id = ? AND transaction_date BETWEEN ? AND ? AND company_id = ? AND ${postedOnlySql("or_headers")}

        UNION ALL

        SELECT
          l.id, DATE_FORMAT(h.balance_date, '%Y-%m-%d') AS transaction_date,
          'AR BEGINNING' AS source_type, l.reference_no, NULL AS transaction_id,
          COALESCE(l.party_name, '') AS particulars,
          COALESCE(l.debit, 0) AS debit, 0 AS credit, 0 AS sort_order
        FROM arap_beginning_balance_lines l
        JOIN arap_beginning_balance_headers h ON h.id = l.header_id
        WHERE h.balance_type = ? AND l.party_id = ? AND h.balance_date BETWEEN ? AND ? AND h.company_id = ? AND ${postedOnlySql("h")}

        UNION ALL

        SELECT
          id, DATE_FORMAT(transaction_date, '%Y-%m-%d') AS transaction_date,
          CONCAT(memo_type, ' MEMO') AS source_type, voucher_no AS reference_no, id AS transaction_id,
          COALESCE(description, '') AS particulars,
          -- P0 TC1-092b: the memo's AR control-line amount (DM +, CM -).
          GREATEST(${ControlAmountService.memoSignedBaseExpr("AR", "memo_headers", "ma")}, 0) AS debit,
          GREATEST(-${ControlAmountService.memoSignedBaseExpr("AR", "memo_headers", "ma")}, 0) AS credit,
          3 AS sort_order
        FROM memo_headers
        LEFT JOIN ${ControlAmountService.memoAggregateSql("AR")} ma ON ma.doc_id = memo_headers.id
        WHERE party_id = ? AND party_type = ? AND transaction_date BETWEEN ? AND ? AND company_id = ? AND ${postedOnlySql("memo_headers")}

        UNION ALL

        -- Phase 4F: a reversed memo's reversal on the reversal date (memoReversalSql.js).
        SELECT
          mrj.id, DATE_FORMAT(mrj.transaction_date, '%Y-%m-%d') AS transaction_date,
          CONCAT(memo.memo_type, ' MEMO REVERSAL') AS source_type, mrj.voucher_no AS reference_no, mrj.id AS transaction_id,
          CONCAT('Reversal of ', memo.voucher_no) AS particulars,
          GREATEST(-${MemoReversal.memoSignedSql("AR")}, 0) AS debit,
          GREATEST(${MemoReversal.memoSignedSql("AR")}, 0) AS credit,
          3 AS sort_order
        ${MemoReversal.reversalFromWhereSql("AR", { dateSql: "BETWEEN ? AND ?", partyTypeSql: "'CUSTOMER'" })}
      ) sl
      ORDER BY transaction_date, sort_order, id
      `
        : `
      SELECT
        transaction_date, source_type, reference_no, transaction_id, particulars, debit, credit,
        SUM(credit - debit) OVER (ORDER BY transaction_date, sort_order, id) AS running_balance
      FROM (
        SELECT
          id, DATE_FORMAT(transaction_date, '%Y-%m-%d') AS transaction_date,
          'CV' AS source_type, voucher_no AS reference_no, id AS transaction_id,
          COALESCE(description, '') AS particulars,
          -- P0: what the CV actually settled on the AP control account.
          ${ControlAmountService.paymentSettledExpr("CV", "cv_headers.total_credit", "ca")} AS debit, 0 AS credit, 2 AS sort_order
        FROM cv_headers
        LEFT JOIN ${ControlAmountService.aggregateSql("CV")} ca ON ca.doc_id = cv_headers.id
        WHERE payee_id = ? AND transaction_date BETWEEN ? AND ? AND company_id = ? AND ${postedOnlySql("cv_headers")}

        UNION ALL

        SELECT
          id, DATE_FORMAT(transaction_date, '%Y-%m-%d') AS transaction_date,
          'APV' AS source_type, voucher_no AS reference_no, id AS transaction_id,
          COALESCE(description, '') AS particulars,
          -- P0 TC1-062: the APV's AP control amount (Gross - EWT), not total_credit.
          0 AS debit, ${APV_ORIGINAL_SQL} AS credit, 1 AS sort_order
        FROM apv_headers
        LEFT JOIN ${ControlAmountService.aggregateSql("APV")} ca ON ca.doc_id = apv_headers.id
        WHERE supplier_id = ? AND transaction_date BETWEEN ? AND ? AND company_id = ? AND ${postedOnlySql("apv_headers")}

        UNION ALL

        SELECT
          l.id, DATE_FORMAT(h.balance_date, '%Y-%m-%d') AS transaction_date,
          'AP BEGINNING' AS source_type, l.reference_no, NULL AS transaction_id,
          COALESCE(l.party_name, '') AS particulars,
          0 AS debit, COALESCE(l.credit, 0) AS credit, 0 AS sort_order
        FROM arap_beginning_balance_lines l
        JOIN arap_beginning_balance_headers h ON h.id = l.header_id
        WHERE h.balance_type = ? AND l.party_id = ? AND h.balance_date BETWEEN ? AND ? AND h.company_id = ? AND ${postedOnlySql("h")}

        UNION ALL

        SELECT
          id, DATE_FORMAT(transaction_date, '%Y-%m-%d') AS transaction_date,
          CONCAT(memo_type, ' MEMO') AS source_type, voucher_no AS reference_no, id AS transaction_id,
          COALESCE(description, '') AS particulars,
          -- P0 TC1-092b: the memo's AP control-line amount (CM +, DM -).
          GREATEST(-${ControlAmountService.memoSignedBaseExpr("AP", "memo_headers", "ma")}, 0) AS debit,
          GREATEST(${ControlAmountService.memoSignedBaseExpr("AP", "memo_headers", "ma")}, 0) AS credit,
          3 AS sort_order
        FROM memo_headers
        LEFT JOIN ${ControlAmountService.memoAggregateSql("AP")} ma ON ma.doc_id = memo_headers.id
        WHERE party_id = ? AND party_type = ? AND transaction_date BETWEEN ? AND ? AND company_id = ? AND ${postedOnlySql("memo_headers")}

        UNION ALL

        -- Phase 4F: a reversed memo's reversal on the reversal date (memoReversalSql.js).
        SELECT
          mrj.id, DATE_FORMAT(mrj.transaction_date, '%Y-%m-%d') AS transaction_date,
          CONCAT(memo.memo_type, ' MEMO REVERSAL') AS source_type, mrj.voucher_no AS reference_no, mrj.id AS transaction_id,
          CONCAT('Reversal of ', memo.voucher_no) AS particulars,
          GREATEST(${MemoReversal.memoSignedSql("AP")}, 0) AS debit,
          GREATEST(-${MemoReversal.memoSignedSql("AP")}, 0) AS credit,
          3 AS sort_order
        ${MemoReversal.reversalFromWhereSql("AP", { dateSql: "BETWEEN ? AND ?", partyTypeSql: "'SUPPLIER'" })}

        UNION ALL
        -- Phase 4F.1: a reversed APV / CV's opposite row on the reversal date (apReversalSql.js).
        ${ApReversal.reversalBranchSql("APV", { dateSql: "BETWEEN ? AND ?" })}

        UNION ALL
        ${ApReversal.reversalBranchSql("CV", { dateSql: "BETWEEN ? AND ?" })}
      ) sl
      ORDER BY transaction_date, sort_order, id
      `;

    // Reports Batch 2: Debit/Credit Memo now contribute to the party
    // subsidiary ledger. Direction is NOT guessed - it follows the
    // "Approved convention" DebitMemo.jsx / CreditMemo.jsx document in
    // their own source comments (Checkpoint 6): a Debit Memo increases AR
    // / decreases AP; a Credit Memo decreases AR / increases AP. The AR
    // branch's SUM(debit-credit) and the AP branch's SUM(credit-debit)
    // running-balance formulas (already fixed above, unchanged by this
    // batch) turn that into the correct running balance automatically -
    // same debit/credit assignment works for both ledgers, only the
    // party_type filter ('CUSTOMER' vs 'SUPPLIER') differs, so a DM/CM
    // aimed at the other party type can never leak into this one.
    const paramsFor = (f, t) =>
      type === "AR"
        ? [partyId, f, t, companyId, partyId, f, t, companyId, "AR", partyId, f, t, companyId, partyId, "CUSTOMER", f, t, companyId, partyId, f, t, companyId]
        : [partyId, f, t, companyId, partyId, f, t, companyId, "AP", partyId, f, t, companyId, partyId, "SUPPLIER", f, t, companyId, partyId, f, t, companyId, // Phase 4F: + memo reversals
           partyId, f, t, companyId, partyId, f, t, companyId]; // Phase 4F.1: + APV / CV reversals

    const [rows] = await pool.execute(query, paramsFor(from, to));

    // Balance forward (TC-REPORT-005): everything dated before `from` -
    // documents, memos and AR/AP beginning balances, through the same query
    // and the same P0 control amounts - is carried in as an opening balance,
    // so the running / ending balance agree with the Statement of Accounts,
    // the aging and the GL for any period, not only one that starts before
    // the party's first transaction. Shown as a single BALANCE FORWARD row
    // (debit / credit 0) only when the opening balance is not zero.
    let opening = 0;
    if (typeof from === "string" && /^\d{4}-\d{2}-\d{2}$/.test(from)) {
      const dayBefore = new Date(`${from}T00:00:00Z`);
      dayBefore.setUTCDate(dayBefore.getUTCDate() - 1);
      const [prior] = await pool.execute(query, paramsFor("1000-01-01", dayBefore.toISOString().slice(0, 10)));
      opening = prior.length ? Number(prior[prior.length - 1].running_balance) || 0 : 0;
    }
    if (Math.abs(opening) < 0.005) return res.json(rows);

    const money = (n) => (Math.round(n * 10000) / 10000).toFixed(4);
    res.json([
      { transaction_date: from, source_type: "BALANCE FORWARD", reference_no: "", transaction_id: null, particulars: "Balance forward", debit: "0.0000", credit: "0.0000", running_balance: money(opening) },
      ...rows.map((r) => ({ ...r, running_balance: money(opening + (Number(r.running_balance) || 0)) })),
    ]);
  } catch (err) {
    console.error("SUBSIDIARY LEDGER REPORT ERROR:", err.message);
    res.status(500).json({
      message: "Failed to generate subsidiary ledger",
      error: err.message,
    });
  }
});

// ====================== AR STATEMENT OF ACCOUNTS ======================
// Fourth of the 9 previously-"Coming Soon" reports identified in the
// technical documentation audit. Same account universe and same 4-source
// union (invoice_headers/or_headers/arap_beginning_balance_lines/
// memo_headers) the Subsidiary Ledger route immediately above already
// uses for its AR branch - that route is unchanged by this addition. The
// one genuine addition beyond Subsidiary Ledger is a true pre-period
// Beginning Balance (see ArStatementService.js), so the running balance
// shown is a real carried-forward figure instead of starting at 0.
// Payment allocation (transaction_applications) is not consumed, same as
// Subsidiary Ledger - an OR's own total is used as a flat payment on its
// transaction_date regardless of which invoice(s) it was later applied
// to. No AP/tax logic touched; read-only.
app.get("/api/reports/ar-statement-of-accounts", authenticateToken, authorizePermission("REPORTS.AR", "VIEW"), async (req, res) => {
  try {
    const { partyId, from, to } = req.query;

    if (!partyId) {
      return res.status(400).json({ message: "partyId is required" });
    }

    if (!from || !to) {
      return res.status(400).json({ message: "from and to dates are required" });
    }

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const [partyRows] = await pool.execute(
      "SELECT company_id, code, name FROM general_libraries WHERE id = ?",
      [partyId]
    );
    if (!partyRows.length || partyRows[0].company_id !== companyId) {
      return res.status(404).json({ message: "Party not found" });
    }

    const statement = await ArStatementService.getArStatementOfAccounts({ partyId, from, to, companyId });

    res.json({
      partyId: Number(partyId),
      partyCode: partyRows[0].code,
      partyName: partyRows[0].name,
      from,
      to,
      ...statement,
    });
  } catch (err) {
    console.error("AR STATEMENT OF ACCOUNTS REPORT ERROR:", err.message);
    res.status(500).json({
      message: "Failed to generate AR Statement of Accounts",
      error: err.message,
    });
  }
});

// ====================== AP STATEMENT OF ACCOUNTS ======================
// TC-REPORT-015: the supplier-side mirror of the AR Statement of Accounts
// route above (same validation, same company / party ownership checks, same
// response shape). Amounts follow the P0 rules via ApStatementService (APV at
// its AP control amount, supplier DM -, CM +, CV payments -). Read-only.
app.get("/api/reports/ap-statement-of-accounts", authenticateToken, authorizePermission("REPORTS.AP", "VIEW"), async (req, res) => {
  try {
    const { partyId, from, to } = req.query;

    if (!partyId) {
      return res.status(400).json({ message: "partyId is required" });
    }

    if (!from || !to) {
      return res.status(400).json({ message: "from and to dates are required" });
    }

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const [partyRows] = await pool.execute(
      "SELECT company_id, code, name FROM general_libraries WHERE id = ?",
      [partyId]
    );
    if (!partyRows.length || partyRows[0].company_id !== companyId) {
      return res.status(404).json({ message: "Party not found" });
    }

    const statement = await ApStatementService.getApStatementOfAccounts({ partyId, from, to, companyId });

    res.json({
      partyId: Number(partyId),
      partyCode: partyRows[0].code,
      partyName: partyRows[0].name,
      from,
      to,
      ...statement,
    });
  } catch (err) {
    console.error("AP STATEMENT OF ACCOUNTS REPORT ERROR:", err.message);
    res.status(500).json({
      message: "Failed to generate AP Statement of Accounts",
      error: err.message,
    });
  }
});

// ====================== AR BILLINGS & COLLECTIONS ======================
// Fifth of the 9 previously-"Coming Soon" reports identified in the
// technical documentation audit. A period, multi-customer SUMMARY - not a
// second AR Statement of Accounts. Pure composition: for each customer in
// scope it calls the unchanged ArStatementService.getArStatementOfAccounts
// (the AR Statement of Accounts route immediately above is untouched by
// this addition) and buckets the already-computed rows into Billings/
// Debit Memos/Collections/Credit Memos - no new recognition SQL, no new
// balance math. Collections is the flat OR total (same source AR
// Statement/Subsidiary Ledger already use), deliberately NOT
// transaction_applications, since an OR can be legitimately unallocated
// (invoiceApplications = []) and would otherwise be silently excluded
// from a "Collections" total despite representing real cash received.
// partyId is optional here (unlike AR Statement, where it's required) -
// omit it for a company-wide, all-active-customers view. No AP/tax logic
// touched; read-only.
app.get("/api/reports/ar-billings-and-collections", authenticateToken, authorizePermission("REPORTS.AR", "VIEW"), async (req, res) => {
  try {
    const { partyId, from, to } = req.query;

    if (!from || !to) {
      return res.status(400).json({ message: "from and to dates are required" });
    }

    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    if (partyId) {
      const [partyRows] = await pool.execute("SELECT company_id FROM general_libraries WHERE id = ?", [partyId]);
      if (!partyRows.length || partyRows[0].company_id !== companyId) {
        return res.status(404).json({ message: "Party not found" });
      }
    }

    const report = await ArBillingsCollectionsService.getArBillingsAndCollections({ from, to, companyId, partyId });

    res.json({ from, to, ...report });
  } catch (err) {
    console.error("AR BILLINGS & COLLECTIONS REPORT ERROR:", err.message);
    res.status(500).json({
      message: "Failed to generate AR Billings & Collections report",
      error: err.message,
    });
  }
});

// ===================== FIXED ASSET API =====================

app.get("/api/fixed-assets", authenticateToken, authorizePermission("FILESETUP.FIXED_ASSETS", "VIEW"), async (req, res) => {
  try {
    const [rows] = await pool.execute(`
      SELECT
        id,
        asset_code AS assetCode,
        asset_name AS assetName,
        category,
        DATE_FORMAT(acquisition_date, '%Y-%m-%d') AS acquisitionDate,
        acquisition_cost AS acquisitionCost,
        salvage_value AS salvageValue,
        useful_life_years AS usefulLifeYears,
        depreciation_method AS depreciationMethod,
        asset_account_code AS assetAccountCode,
        status,
        DATE_FORMAT(disposal_date, '%Y-%m-%d') AS disposalDate
      FROM fixed_assets
      ORDER BY id DESC
    `);

    res.json(rows);
  } catch (err) {
    console.error("GET FIXED ASSETS ERROR:", err);
    res.status(500).json({ message: "Failed to load fixed assets" });
  }
});

app.post("/api/fixed-assets", authenticateToken, authorizePermission("FILESETUP.FIXED_ASSETS", "CREATE"), async (req, res) => {
  try {
    const {
      assetCode,
      assetName,
      category,
      acquisitionDate,
      acquisitionCost,
      salvageValue,
      usefulLifeYears,
      depreciationMethod,
      assetAccountCode,
      status,
    } = req.body;

    const [result] = await pool.execute(
      `INSERT INTO fixed_assets (
        asset_code, asset_name, category, acquisition_date, acquisition_cost,
        salvage_value, useful_life_years, depreciation_method, asset_account_code, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        assetCode || "",
        assetName || "",
        category || "",
        acquisitionDate || null,
        Number(acquisitionCost) || 0,
        Number(salvageValue) || 0,
        Number(usefulLifeYears) || 5,
        depreciationMethod || "STRAIGHT_LINE",
        assetAccountCode || "",
        status || "Active",
      ]
    );

    res.json({ success: true, message: "Fixed asset saved successfully", id: result.insertId });
  } catch (err) {
    console.error("CREATE FIXED ASSET ERROR:", err);
    res.status(500).json({ message: "Failed to save fixed asset" });
  }
});

app.put("/api/fixed-assets/:id", authenticateToken, authorizePermission("FILESETUP.FIXED_ASSETS", "EDIT"), async (req, res) => {
  try {
    const { id } = req.params;
    const {
      assetCode,
      assetName,
      category,
      acquisitionDate,
      acquisitionCost,
      salvageValue,
      usefulLifeYears,
      depreciationMethod,
      assetAccountCode,
      status,
      disposalDate,
    } = req.body;

    await pool.execute(
      `UPDATE fixed_assets SET
        asset_code = ?, asset_name = ?, category = ?, acquisition_date = ?,
        acquisition_cost = ?, salvage_value = ?, useful_life_years = ?,
        depreciation_method = ?, asset_account_code = ?, status = ?, disposal_date = ?
      WHERE id = ?`,
      [
        assetCode || "",
        assetName || "",
        category || "",
        acquisitionDate || null,
        Number(acquisitionCost) || 0,
        Number(salvageValue) || 0,
        Number(usefulLifeYears) || 5,
        depreciationMethod || "STRAIGHT_LINE",
        assetAccountCode || "",
        status || "Active",
        disposalDate || null,
        id,
      ]
    );

    res.json({ success: true, message: "Fixed asset updated successfully" });
  } catch (err) {
    console.error("UPDATE FIXED ASSET ERROR:", err);
    res.status(500).json({ message: "Failed to update fixed asset" });
  }
});

app.delete("/api/fixed-assets/:id", authenticateToken, authorizePermission("FILESETUP.FIXED_ASSETS", "DELETE"), async (req, res) => {
  try {
    const { id } = req.params;
    await pool.execute("DELETE FROM fixed_assets WHERE id = ?", [id]);
    res.json({ success: true, message: "Fixed asset deleted successfully" });
  } catch (err) {
    console.error("DELETE FIXED ASSET ERROR:", err);
    res.status(500).json({ message: "Failed to delete fixed asset" });
  }
});

// ====================== FIXED ASSET REGISTER REPORT ======================

app.get("/api/reports/fixed-asset-register", authenticateToken, authorizePermission("REPORTS.FIXED_ASSETS", "VIEW"), async (req, res) => {
  try {
    const { asOf, documentFrom, documentTo } = req.query;
    const reportDate = asOf || new Date().toISOString().slice(0, 10);

    const [rows] = await pool.execute(
      `
      SELECT
        id,
        asset_code AS assetCode,
        asset_name AS assetName,
        category,
        DATE_FORMAT(acquisition_date, '%Y-%m-%d') AS acquisitionDate,
        acquisition_cost AS acquisitionCost,
        salvage_value AS salvageValue,
        useful_life_years AS usefulLifeYears,
        status,
        ROUND((acquisition_cost - salvage_value) / (useful_life_years * 12), 2) AS monthlyDepreciation,
        LEAST(
          ROUND((acquisition_cost - salvage_value) / (useful_life_years * 12), 2) *
            LEAST(GREATEST(TIMESTAMPDIFF(MONTH, acquisition_date, ?), 0), useful_life_years * 12),
          acquisition_cost - salvage_value
        ) AS accumulatedDepreciation,
        acquisition_cost - LEAST(
          ROUND((acquisition_cost - salvage_value) / (useful_life_years * 12), 2) *
            LEAST(GREATEST(TIMESTAMPDIFF(MONTH, acquisition_date, ?), 0), useful_life_years * 12),
          acquisition_cost - salvage_value
        ) AS bookValue
      FROM fixed_assets
      WHERE status = 'Active'
        ${documentFrom && documentTo ? "AND acquisition_date BETWEEN ? AND ?" : ""}
      ORDER BY asset_code ASC
      `,
      documentFrom && documentTo ? [reportDate, reportDate, documentFrom, documentTo] : [reportDate, reportDate]
    );

    res.json(rows);
  } catch (err) {
    console.error("FIXED ASSET REGISTER REPORT ERROR:", err.message);
    res.status(500).json({ message: "Failed to generate fixed asset register", error: err.message });
  }
});

// ====================== FIXED ASSET LAPSING REPORT ======================
// Period depreciation roll-forward (Beginning Accumulated Depreciation ->
// Depreciation Expense for the Period -> Ending Accumulated
// Depreciation) for every ACTIVE fixed asset, over a From/To date range.
// Reuses the fixed-asset-register route's own straight-line formula
// unchanged (see FixedAssetLapsingService.js) - not a new recognition
// query, not a new depreciation method, not a schema change. Read-only;
// the existing fixed-asset-register route and fixed_assets CRUD routes
// above are untouched. Same REPORTS.FIXED_ASSETS/VIEW permission as the
// existing Fixed Asset Register - no new permission introduced. Like
// every fixed-asset route in this file, fixed_assets has no
// company_id/branch_id column, so this report is NOT company- or
// branch-scoped (inherited limitation, not invented here).
app.get("/api/reports/fixed-asset-lapsing", authenticateToken, authorizePermission("REPORTS.FIXED_ASSETS", "VIEW"), async (req, res) => {
  try {
    const { from, to } = req.query;
    if (!from) return res.status(400).json({ message: "From date is required" });
    if (!to) return res.status(400).json({ message: "To date is required" });
    if (from > to) return res.status(400).json({ message: "From date must not be after To date" });

    const { rows, grandTotals } = await FixedAssetLapsingService.getFixedAssetLapsing({ from, to });

    res.json({ from, to, rows, grandTotals });
  } catch (err) {
    console.error("FIXED ASSET LAPSING REPORT ERROR:", err.message);
    res.status(500).json({ message: "Failed to generate Fixed Asset Lapsing report", error: err.message });
  }
});

// ===================== PREPAID ACCOUNTS API =====================

app.get("/api/prepaid-accounts", authenticateToken, authorizePermission("FILESETUP.PREPAID_ACCOUNTS", "VIEW"), async (req, res) => {
  try {
    const [rows] = await pool.execute(`
      SELECT
        id,
        prepaid_code AS prepaidCode,
        description,
        party_name AS partyName,
        account_code AS accountCode,
        expense_account_code AS expenseAccountCode,
        DATE_FORMAT(start_date, '%Y-%m-%d') AS startDate,
        amount,
        term_months AS termMonths,
        status
      FROM prepaid_accounts
      ORDER BY id DESC
    `);

    res.json(rows);
  } catch (err) {
    console.error("GET PREPAID ACCOUNTS ERROR:", err);
    res.status(500).json({ message: "Failed to load prepaid accounts" });
  }
});

app.post("/api/prepaid-accounts", authenticateToken, authorizePermission("FILESETUP.PREPAID_ACCOUNTS", "CREATE"), async (req, res) => {
  try {
    const {
      prepaidCode,
      description,
      partyName,
      accountCode,
      expenseAccountCode,
      startDate,
      amount,
      termMonths,
      status,
    } = req.body;

    const [result] = await pool.execute(
      `INSERT INTO prepaid_accounts (
        prepaid_code, description, party_name, account_code, expense_account_code,
        start_date, amount, term_months, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        prepaidCode || "",
        description || "",
        partyName || "",
        accountCode || "",
        expenseAccountCode || "",
        startDate || null,
        Number(amount) || 0,
        Number(termMonths) || 1,
        status || "Active",
      ]
    );

    res.json({ success: true, message: "Prepaid account saved successfully", id: result.insertId });
  } catch (err) {
    console.error("CREATE PREPAID ACCOUNT ERROR:", err);
    res.status(500).json({ message: "Failed to save prepaid account" });
  }
});

app.put("/api/prepaid-accounts/:id", authenticateToken, authorizePermission("FILESETUP.PREPAID_ACCOUNTS", "EDIT"), async (req, res) => {
  try {
    const { id } = req.params;
    const {
      prepaidCode,
      description,
      partyName,
      accountCode,
      expenseAccountCode,
      startDate,
      amount,
      termMonths,
      status,
    } = req.body;

    await pool.execute(
      `UPDATE prepaid_accounts SET
        prepaid_code = ?, description = ?, party_name = ?, account_code = ?,
        expense_account_code = ?, start_date = ?, amount = ?, term_months = ?, status = ?
      WHERE id = ?`,
      [
        prepaidCode || "",
        description || "",
        partyName || "",
        accountCode || "",
        expenseAccountCode || "",
        startDate || null,
        Number(amount) || 0,
        Number(termMonths) || 1,
        status || "Active",
        id,
      ]
    );

    res.json({ success: true, message: "Prepaid account updated successfully" });
  } catch (err) {
    console.error("UPDATE PREPAID ACCOUNT ERROR:", err);
    res.status(500).json({ message: "Failed to update prepaid account" });
  }
});

app.delete("/api/prepaid-accounts/:id", authenticateToken, authorizePermission("FILESETUP.PREPAID_ACCOUNTS", "DELETE"), async (req, res) => {
  try {
    const { id } = req.params;
    await pool.execute("DELETE FROM prepaid_accounts WHERE id = ?", [id]);
    res.json({ success: true, message: "Prepaid account deleted successfully" });
  } catch (err) {
    console.error("DELETE PREPAID ACCOUNT ERROR:", err);
    res.status(500).json({ message: "Failed to delete prepaid account" });
  }
});

// ====================== PREPAID ACCOUNTS REPORTS ======================
// Shared computed-status subquery reused across all 4 report endpoints.

const PREPAID_COMPUTED_SQL = `
  SELECT
    id, prepaid_code, description, party_name, account_code, expense_account_code,
    start_date, amount, term_months, status,
    ROUND(amount / term_months, 2) AS monthly_amortization,
    LEAST(GREATEST(TIMESTAMPDIFF(MONTH, start_date, ?), 0), term_months) AS months_elapsed,
    LEAST(
      ROUND(amount / term_months, 2) * LEAST(GREATEST(TIMESTAMPDIFF(MONTH, start_date, ?), 0), term_months),
      amount
    ) AS amortized_to_date,
    amount - LEAST(
      ROUND(amount / term_months, 2) * LEAST(GREATEST(TIMESTAMPDIFF(MONTH, start_date, ?), 0), term_months),
      amount
    ) AS remaining_balance,
    (LEAST(GREATEST(TIMESTAMPDIFF(MONTH, start_date, ?), 0), term_months) >= term_months) AS is_lapsed
  FROM prepaid_accounts
  WHERE status != 'Cancelled'
`;

app.get("/api/reports/prepaid-list", authenticateToken, authorizePermission("REPORTS.FINANCIAL", "VIEW"), async (req, res) => {
  try {
    const { asOf } = req.query;
    const reportDate = asOf || new Date().toISOString().slice(0, 10);

    const [rows] = await pool.execute(
      `
      SELECT
        id, prepaid_code AS prepaidCode, description, party_name AS partyName,
        DATE_FORMAT(start_date, '%Y-%m-%d') AS startDate, amount, term_months AS termMonths,
        monthly_amortization AS monthlyAmortization,
        amortized_to_date AS amortizedToDate,
        remaining_balance AS remainingBalance,
        is_lapsed AS isLapsed
      FROM (${PREPAID_COMPUTED_SQL}) p
      WHERE is_lapsed = 0
      ORDER BY prepaid_code ASC
      `,
      [reportDate, reportDate, reportDate, reportDate]
    );

    res.json(filterByDocumentPeriod(rows, req.query, "startDate"));
  } catch (err) {
    console.error("PREPAID LIST REPORT ERROR:", err.message);
    res.status(500).json({ message: "Failed to generate list of prepaid accounts", error: err.message });
  }
});

app.get("/api/reports/lapsed-prepayments", authenticateToken, authorizePermission("REPORTS.FINANCIAL", "VIEW"), async (req, res) => {
  try {
    const { asOf } = req.query;
    const reportDate = asOf || new Date().toISOString().slice(0, 10);

    const [rows] = await pool.execute(
      `
      SELECT
        id, prepaid_code AS prepaidCode, description, party_name AS partyName,
        DATE_FORMAT(start_date, '%Y-%m-%d') AS startDate, amount, term_months AS termMonths,
        amortized_to_date AS amortizedToDate,
        remaining_balance AS remainingBalance
      FROM (${PREPAID_COMPUTED_SQL}) p
      WHERE is_lapsed = 1
      ORDER BY prepaid_code ASC
      `,
      [reportDate, reportDate, reportDate, reportDate]
    );

    res.json(filterByDocumentPeriod(rows, req.query, "startDate"));
  } catch (err) {
    console.error("LAPSED PREPAYMENTS REPORT ERROR:", err.message);
    res.status(500).json({ message: "Failed to generate list of lapsed prepayments", error: err.message });
  }
});

app.get("/api/reports/prepayment-lapsing", authenticateToken, authorizePermission("REPORTS.FINANCIAL", "VIEW"), async (req, res) => {
  try {
    const { asOf } = req.query;
    const reportDate = asOf || new Date().toISOString().slice(0, 10);

    const [rows] = await pool.execute(
      `
      SELECT
        id, prepaid_code AS prepaidCode, description, party_name AS partyName,
        DATE_FORMAT(start_date, '%Y-%m-%d') AS startDate, amount, term_months AS termMonths,
        monthly_amortization AS monthlyAmortization,
        months_elapsed AS monthsElapsed,
        amortized_to_date AS amortizedToDate,
        remaining_balance AS remainingBalance,
        is_lapsed AS isLapsed
      FROM (${PREPAID_COMPUTED_SQL}) p
      ORDER BY prepaid_code ASC
      `,
      [reportDate, reportDate, reportDate, reportDate]
    );

    res.json(filterByDocumentPeriod(rows, req.query, "startDate"));
  } catch (err) {
    console.error("PREPAYMENT LAPSING REPORT ERROR:", err.message);
    res.status(500).json({ message: "Failed to generate prepayment lapsing report", error: err.message });
  }
});

app.get("/api/reports/prepaid-subsidiary", authenticateToken, authorizePermission("REPORTS.FINANCIAL", "VIEW"), async (req, res) => {
  try {
    const { prepaidId, asOf } = req.query;
    const reportDate = asOf || new Date().toISOString().slice(0, 10);

    if (!prepaidId) {
      return res.status(400).json({ message: "prepaidId is required" });
    }

    const [rows] = await pool.execute(
      `
      SELECT
        id, prepaid_code, description, start_date, amount, term_months,
        ROUND(amount / term_months, 2) AS monthly_amortization,
        LEAST(GREATEST(TIMESTAMPDIFF(MONTH, start_date, ?), 0), term_months) AS months_elapsed
      FROM prepaid_accounts
      WHERE id = ?
      `,
      [reportDate, prepaidId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ message: "Prepaid account not found" });
    }

    const p = rows[0];
    const schedule = [];
    let runningAmortized = 0;

    for (let m = 1; m <= p.term_months; m++) {
      const amortizationThisMonth =
        m === p.term_months
          ? Number(p.amount) - runningAmortized
          : Number(p.monthly_amortization);

      runningAmortized += amortizationThisMonth;

      const periodDate = new Date(p.start_date);
      periodDate.setMonth(periodDate.getMonth() + m);

      schedule.push({
        period: periodDate.toISOString().slice(0, 7),
        amortization: Math.round(amortizationThisMonth * 100) / 100,
        cumulativeAmortized: Math.round(runningAmortized * 100) / 100,
        remainingBalance: Math.round((Number(p.amount) - runningAmortized) * 100) / 100,
        lapsed: m <= p.months_elapsed,
      });
    }

    res.json({
      id: p.id,
      prepaidCode: p.prepaid_code,
      description: p.description,
      startDate: p.start_date,
      amount: p.amount,
      termMonths: p.term_months,
      schedule: req.query.documentFrom && req.query.documentTo
        ? schedule.filter((s) => s.period >= req.query.documentFrom.slice(0, 7) && s.period <= req.query.documentTo.slice(0, 7))
        : schedule,
    });
  } catch (err) {
    console.error("PREPAID SUBSIDIARY REPORT ERROR:", err.message);
    res.status(500).json({ message: "Failed to generate prepaid subsidiary report", error: err.message });
  }
});

// ===================== EWT LIBRARY API =====================

// Phase 4: field-length limits mirror ewt_library's actual DDL exactly
// (000_baseline_schema_migration.sql) - atc_code varchar(20), description
// varchar(255), rate decimal(6,3) (max magnitude 999.999). Never silently
// truncated - a too-long value is rejected with a clear message instead.
const EWT_ATC_CODE_MAX_LEN = 20;
const EWT_DESCRIPTION_MAX_LEN = 255;
const EWT_RATE_MAX_VALUE = 999.999;

function validateEwtPayload(body) {
  const atcCode = String(body.atcCode ?? "").trim();
  const description = String(body.description ?? "").trim();
  const rateRaw = body.rate;

  if (!atcCode) return { error: "EWT Code is required." };
  if (atcCode.length > EWT_ATC_CODE_MAX_LEN) {
    return { error: `EWT Code must be at most ${EWT_ATC_CODE_MAX_LEN} characters.` };
  }
  if (!description) return { error: "Nature of Income Payment is required." };
  if (description.length > EWT_DESCRIPTION_MAX_LEN) {
    return { error: `Nature of Income Payment must be at most ${EWT_DESCRIPTION_MAX_LEN} characters.` };
  }
  if (rateRaw === undefined || rateRaw === null || rateRaw === "") {
    return { error: "Tax Rate is required." };
  }
  const rate = Number(rateRaw);
  if (!Number.isFinite(rate) || rate < 0) {
    return { error: "Tax Rate must be a valid non-negative number." };
  }
  if (rate > EWT_RATE_MAX_VALUE) {
    return { error: `Tax Rate must be at most ${EWT_RATE_MAX_VALUE}.` };
  }

  return {
    atcCode,
    description,
    taxType: body.taxType || "EWT",
    rate,
    birForm: body.birForm || "",
    status: body.status || "ACTIVE",
  };
}

app.get("/api/ewt-library", authenticateToken, authorizePermission("FILESETUP.TAX_SETUP", "VIEW"), async (req, res) => {
  try {
    const [rows] = await pool.execute(`
      SELECT
        id,
        atc_code AS atcCode,
        description,
        tax_type AS taxType,
        rate,
        bir_form AS birForm,
        status,
        created_at AS createdAt,
        updated_at AS updatedAt
      FROM ewt_library
      ORDER BY atc_code ASC
    `);

    res.json(rows);
  } catch (err) {
    console.error("GET EWT LIBRARY ERROR:", err);
    res.status(500).json({ message: "Failed to load EWT library" });
  }
});

app.post("/api/ewt-library", authenticateToken, authorizePermission("FILESETUP.TAX_SETUP", "CONFIGURE"), async (req, res) => {
  try {
    const validated = validateEwtPayload(req.body);
    if (validated.error) return res.status(400).json({ message: validated.error });
    const { atcCode, description, taxType, rate, birForm, status } = validated;

    // ewt_library has no UNIQUE constraint on atc_code (confirmed against
    // the actual DDL) - this is an app-level duplicate check, not a DB
    // constraint, since adding one would be a migration. The column's
    // collation (utf8mb4_0900_ai_ci) is already case-insensitive, so a
    // plain "=" comparison already catches e.g. "wi158" vs "WI158".
    const [dupRows] = await pool.execute("SELECT id FROM ewt_library WHERE atc_code = ?", [atcCode]);
    if (dupRows.length) {
      return res.status(409).json({ message: `An EWT/ATC code "${atcCode}" already exists.` });
    }

    const [result] = await pool.execute(
      `INSERT INTO ewt_library (atc_code, description, tax_type, rate, bir_form, status)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [atcCode, description, taxType, rate, birForm, status]
    );

    await logAudit(pool, {
      module: "FILESETUP.TAX_SETUP",
      entityType: "EWT_LIBRARY",
      entityId: result.insertId,
      action: "CREATE",
      description: `Created EWT/ATC ${atcCode} (${taxType} ${rate}%)`.slice(0, 500),
      afterData: { atcCode, description, taxType, rate, birForm, status },
      user: req.user,
      ...requestMeta(req),
    });

    res.json({ success: true, message: "EWT code saved successfully", id: result.insertId });
  } catch (err) {
    console.error("CREATE EWT LIBRARY ERROR:", err);
    res.status(500).json({ message: "Failed to save EWT code" });
  }
});

app.put("/api/ewt-library/:id", authenticateToken, authorizePermission("FILESETUP.TAX_SETUP", "CONFIGURE"), async (req, res) => {
  try {
    const { id } = req.params;
    const validated = validateEwtPayload(req.body);
    if (validated.error) return res.status(400).json({ message: validated.error });
    const { atcCode, description, taxType, rate, birForm, status } = validated;

    const [dupRows] = await pool.execute("SELECT id FROM ewt_library WHERE atc_code = ? AND id != ?", [atcCode, id]);
    if (dupRows.length) {
      return res.status(409).json({ message: `An EWT/ATC code "${atcCode}" already exists.` });
    }

    const [beforeRows] = await pool.execute(
      "SELECT atc_code AS atcCode, description, tax_type AS taxType, rate, bir_form AS birForm, status FROM ewt_library WHERE id = ?",
      [id]
    );

    await pool.execute(
      `UPDATE ewt_library SET
        atc_code = ?, description = ?, tax_type = ?, rate = ?, bir_form = ?, status = ?
      WHERE id = ?`,
      [atcCode, description, taxType, rate, birForm, status, id]
    );

    await logAudit(pool, {
      module: "FILESETUP.TAX_SETUP",
      entityType: "EWT_LIBRARY",
      entityId: Number(id),
      action: "UPDATE",
      description: `Updated EWT/ATC ${atcCode}`.slice(0, 500),
      beforeData: beforeRows[0] || null,
      afterData: { atcCode, description, taxType, rate, birForm, status },
      user: req.user,
      ...requestMeta(req),
    });

    res.json({ success: true, message: "EWT code updated successfully" });
  } catch (err) {
    console.error("UPDATE EWT LIBRARY ERROR:", err);
    res.status(500).json({ message: "Failed to update EWT code" });
  }
});

// Batch 8: no longer a physical delete. The normal UI/API path sets
// status='INACTIVE' so historical vouchers keep resolving their ATC and
// the rate/description history stays recoverable via audit_logs. A truly
// destructive `?hard=true` is retained only for an unreferenced code, and
// is blocked with 409 EWT_CODE_IN_USE the moment any transaction/config
// row references the atc_code.
app.delete("/api/ewt-library/:id", authenticateToken, authorizePermission("FILESETUP.TAX_SETUP", "CONFIGURE"), async (req, res) => {
  try {
    const { id } = req.params;
    const hard = String(req.query.hard || "") === "true";

    const [rows] = await pool.execute(
      "SELECT id, atc_code AS atcCode, description, tax_type AS taxType, rate, bir_form AS birForm, status FROM ewt_library WHERE id = ?",
      [id]
    );
    if (!rows.length) {
      return res.status(404).json({ message: "EWT code not found" });
    }
    const ewt = rows[0];

    if (hard) {
      const refs = await EwtLibraryService.getAtcReferences(ewt.atcCode);
      if (refs.referenced) {
        return res.status(409).json({
          message: `EWT/ATC "${ewt.atcCode}" is used by ${refs.total} record(s) and cannot be deleted. Set it Inactive instead.`,
          code: "EWT_CODE_IN_USE",
          references: refs.byTable,
        });
      }
      await pool.execute("DELETE FROM ewt_library WHERE id = ?", [id]);
      await logAudit(pool, {
        module: "FILESETUP.TAX_SETUP",
        entityType: "EWT_LIBRARY",
        entityId: Number(id),
        action: "DELETE",
        description: `Hard-deleted unreferenced EWT/ATC ${ewt.atcCode}`.slice(0, 500),
        beforeData: ewt,
        user: req.user,
        ...requestMeta(req),
      });
      return res.json({ success: true, message: "EWT code deleted." });
    }

    await pool.execute("UPDATE ewt_library SET status = 'INACTIVE' WHERE id = ?", [id]);
    await logAudit(pool, {
      module: "FILESETUP.TAX_SETUP",
      entityType: "EWT_LIBRARY",
      entityId: Number(id),
      action: "DEACTIVATE",
      description: `Set EWT/ATC ${ewt.atcCode} Inactive`.slice(0, 500),
      beforeData: ewt,
      afterData: { ...ewt, status: "INACTIVE" },
      user: req.user,
      ...requestMeta(req),
    });
    return res.json({ success: true, message: "EWT code set to Inactive.", status: "INACTIVE" });
  } catch (err) {
    console.error("DELETE EWT LIBRARY ERROR:", err);
    res.status(500).json({ message: "Failed to update EWT code status" });
  }
});

// ===================== VAT RATE LIBRARY API =====================
// Phase 6D: reference-only VAT catalog (Code/Description/Applies To/Rate/
// Status) - see the Phase 6B/6C/6D architecture reports. Owns none of:
// account mapping, calculation mode, zero-rated/exempt treatment,
// purchase classification, BIR form, or effective dating - all explicitly
// out of scope. No DELETE route exists anywhere on this table (Active/
// Inactive only), a deliberate improvement over ewt_library's own
// unconditional hard-delete (see the migration file's header comment).

const VAT_CODE_MAX_LEN = 20;
const VAT_DESCRIPTION_MAX_LEN = 255;
const VAT_RATE_MAX_VALUE = 999.999;
const VAT_APPLIES_TO_OPTIONS = ["INPUT", "OUTPUT", "BOTH"];
const VAT_STATUS_OPTIONS = ["ACTIVE", "INACTIVE"];
// Phase 7E: explicit VAT treatment. ZERO_RATED and EXEMPT stay distinct
// (different reporting meaning) even though both compute VAT = 0.
const VAT_TREATMENT_OPTIONS = ["STANDARD", "ZERO_RATED", "EXEMPT"];
const VAT_ZERO_TREATMENTS = ["ZERO_RATED", "EXEMPT"];

function validateVatRatePayload(body) {
  const code = String(body.code ?? "").trim();
  const description = String(body.description ?? "").trim();
  const appliesTo = String(body.appliesTo ?? "BOTH").trim().toUpperCase();
  const status = String(body.status ?? "ACTIVE").trim().toUpperCase();
  const treatment = String(body.treatment ?? "STANDARD").trim().toUpperCase();
  const rateRaw = body.rate;

  if (!code) return { error: "VAT Code is required." };
  if (code.length > VAT_CODE_MAX_LEN) {
    return { error: `VAT Code must be at most ${VAT_CODE_MAX_LEN} characters.` };
  }
  if (description.length > VAT_DESCRIPTION_MAX_LEN) {
    return { error: `Description must be at most ${VAT_DESCRIPTION_MAX_LEN} characters.` };
  }
  if (!VAT_APPLIES_TO_OPTIONS.includes(appliesTo)) {
    return { error: `Applies To must be one of: ${VAT_APPLIES_TO_OPTIONS.join(", ")}.` };
  }
  if (!VAT_TREATMENT_OPTIONS.includes(treatment)) {
    return { error: `VAT Treatment must be one of: ${VAT_TREATMENT_OPTIONS.join(", ")}.` };
  }
  if (rateRaw === undefined || rateRaw === null || rateRaw === "") {
    return { error: "Rate is required." };
  }
  const rate = Number(rateRaw);
  if (!Number.isFinite(rate) || rate < 0) {
    return { error: "Rate must be a valid non-negative number." };
  }
  if (rate > VAT_RATE_MAX_VALUE) {
    return { error: `Rate must be at most ${VAT_RATE_MAX_VALUE}.` };
  }
  // A ZERO_RATED / EXEMPT code with a non-zero rate is a contradiction
  // (spec section 15). The UI also forces the rate to 0 and disables the
  // field for these treatments; this is the authoritative backstop.
  if (VAT_ZERO_TREATMENTS.includes(treatment) && rate !== 0) {
    return { error: `A ${treatment} VAT code must have a rate of 0 (got ${rate}).` };
  }
  if (!VAT_STATUS_OPTIONS.includes(status)) {
    return { error: `Status must be one of: ${VAT_STATUS_OPTIONS.join(", ")}.` };
  }

  return { code, description, appliesTo, rate, treatment, status };
}

app.get("/api/vat-rate-codes", authenticateToken, authorizePermission("FILESETUP.TAX_SETUP", "VIEW"), async (req, res) => {
  try {
    const activeOnly = String(req.query.activeOnly || "").toLowerCase() === "true";
    const [rows] = await pool.execute(`
      SELECT
        id,
        code,
        description,
        applies_to AS appliesTo,
        rate,
        treatment,
        status,
        created_at AS createdAt,
        updated_at AS updatedAt
      FROM vat_rate_codes
      ${activeOnly ? "WHERE status = 'ACTIVE'" : ""}
      ORDER BY code ASC
    `);

    res.json(rows);
  } catch (err) {
    console.error("GET VAT RATE CODES ERROR:", err);
    res.status(500).json({ message: "Failed to load VAT Rate Library" });
  }
});

app.post("/api/vat-rate-codes", authenticateToken, authorizePermission("FILESETUP.TAX_SETUP", "CONFIGURE"), async (req, res) => {
  try {
    const validated = validateVatRatePayload(req.body);
    if (validated.error) return res.status(400).json({ message: validated.error });
    const { code, description, appliesTo, rate, treatment, status } = validated;

    // Real DB UNIQUE key exists on `code` (unlike ewt_library's atc_code) -
    // this app-level check exists only to return a clean 409 instead of an
    // opaque DB exception; the catch block below is the authoritative
    // backstop against a race between the two. Collation is
    // utf8mb4_0900_ai_ci (case-insensitive), so a plain "=" already
    // catches "standard_vat" vs "STANDARD_VAT".
    const [dupRows] = await pool.execute("SELECT id FROM vat_rate_codes WHERE code = ?", [code]);
    if (dupRows.length) {
      return res.status(409).json({ message: `A VAT code "${code}" already exists.` });
    }

    const [result] = await pool.execute(
      `INSERT INTO vat_rate_codes (code, description, applies_to, rate, treatment, status)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [code, description || null, appliesTo, rate, treatment, status]
    );

    res.json({ success: true, message: "VAT code saved successfully", id: result.insertId });
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(409).json({ message: `A VAT code "${req.body.code}" already exists.` });
    }
    console.error("CREATE VAT RATE CODE ERROR:", err);
    res.status(500).json({ message: "Failed to save VAT code" });
  }
});

app.put("/api/vat-rate-codes/:id", authenticateToken, authorizePermission("FILESETUP.TAX_SETUP", "CONFIGURE"), async (req, res) => {
  try {
    const { id } = req.params;
    const validated = validateVatRatePayload(req.body);
    if (validated.error) return res.status(400).json({ message: validated.error });
    const { code, description, appliesTo, rate, treatment, status } = validated;

    const [dupRows] = await pool.execute("SELECT id FROM vat_rate_codes WHERE code = ? AND id != ?", [code, id]);
    if (dupRows.length) {
      return res.status(409).json({ message: `A VAT code "${code}" already exists.` });
    }

    await pool.execute(
      `UPDATE vat_rate_codes SET
        code = ?, description = ?, applies_to = ?, rate = ?, treatment = ?, status = ?
      WHERE id = ?`,
      [code, description || null, appliesTo, rate, treatment, status, id]
    );

    res.json({ success: true, message: "VAT code updated successfully" });
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") {
      return res.status(409).json({ message: `A VAT code "${req.body.code}" already exists.` });
    }
    console.error("UPDATE VAT RATE CODE ERROR:", err);
    res.status(500).json({ message: "Failed to update VAT code" });
  }
});

// No DELETE route on this table by design (Phase 6C section 7) - Active/
// Inactive status via the PUT route above is the only supported way to
// retire a VAT code.

// ====================== TAX ALPHALIST REPORTS ======================
// Aggregates APV records that captured withholding tax (atc_code + tax_type)
// within a given month, grouped by payee -- the standard monthly
// Final/Expanded Withholding Tax alphalist shape (payee, TIN, ATC, gross, tax withheld).

app.get("/api/reports/alphalist", authenticateToken, authorizePermission("REPORTS.BIR_COMPLIANCE", "VIEW"), async (req, res) => {
  try {
    const { taxType, month } = req.query;

    if (!taxType || !["EWT", "FINAL"].includes(taxType)) {
      return res.status(400).json({ message: "taxType must be EWT or FINAL" });
    }

    if (!month) {
      return res.status(400).json({ message: "month (YYYY-MM) is required" });
    }

    // Phase 7D.1 bug fix: this query previously had NO company_id filter
    // at all - a cross-company data leak matching the exact class of bug
    // Checkpoint 6A fixed for the income statement report, just missed
    // here. Discovered and fixed while already touching this exact query
    // for the EWT double-count fix below (see
    // ewtReportReconciliationService.js for the full authority-rule
    // reasoning) - not something Phase 7D.1 originally set out to look
    // for, but directly in the blast radius of what it's already editing.
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const fromDate = `${month}-01`;
    const toDate = `${month}-31`; // inclusive upper bound - a real calendar date compare, not a strict day count

    // The APV-accrual-vs-CV-remittance double-count risk is architecturally
    // identical for EWT and FINAL tax (both flow through the same
    // apv_headers/cv_headers.tax_type/tax_withheld_amount columns) - the
    // same reconciliation applies uniformly to whichever taxType was
    // requested, not just EWT.
    const allEvents = await EwtReportReconciliationService.resolveReportableEwtEvents({ companyId, taxType });
    const events = EwtReportReconciliationService.filterEventsByDateRange(allEvents, fromDate, toDate);

    const grouped = new Map();
    for (const e of events) {
      const key = [e.partyName, e.tin, e.atcCode, e.taxRate].join("|");
      if (!grouped.has(key)) {
        grouped.set(key, { payeeName: e.partyName, tin: e.tin, atcCode: e.atcCode, taxRate: e.taxRate, transactionCount: 0, grossAmount: 0, taxWithheld: 0 });
      }
      const g = grouped.get(key);
      g.transactionCount += 1;
      g.grossAmount = EwtReportReconciliationService.roundMoney(g.grossAmount + Number(e.grossAmount || 0));
      g.taxWithheld = EwtReportReconciliationService.roundMoney(g.taxWithheld + Number(e.taxWithheld || 0));
    }

    const rows = [...grouped.values()].sort((a, b) => a.payeeName.localeCompare(b.payeeName));

    res.json(rows);
  } catch (err) {
    console.error("ALPHALIST REPORT ERROR:", err.message);
    res.status(500).json({ message: "Failed to generate alphalist report", error: err.message });
  }
});

// ===================== COMPANY PROFILE API =====================

// Company-scoped (Checkpoint: Companies Contact/BIR Fields) - reads/writes
// `companies` (the real multi-tenant identity table) instead of the
// deprecated single-global-row company_profile. Every caller's own
// companyId (resolved the same way every other company-scoped route in
// this file resolves it) - never a hardcoded id, so a SUPER_ADMIN with
// access to multiple companies edits only the one they're acting as.
app.get("/api/company-profile", authenticateToken, authorizePermission("FILESETUP.COMPANY_SETUP", "VIEW"), async (req, res) => {
  try {
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const [rows] = await pool.execute(
      `SELECT
        name AS payorName, tin AS payorTin, address AS payorAddress, zip AS payorZip,
        telephone, email, vat_registered AS vatRegistered, branch_code AS branchCode,
        logo_url AS logoUrl, bir_permit_no AS birPermitNo,
        DATE_FORMAT(atp_date, '%Y-%m-%d') AS atpDate,
        approved_serial_from AS approvedSerialFrom, approved_serial_to AS approvedSerialTo
      FROM companies WHERE id = ?`,
      [companyId]
    );

    res.json(
      rows[0] || {
        payorName: "", payorTin: "", payorAddress: "", payorZip: "",
        telephone: null, email: null, vatRegistered: null, branchCode: null,
        logoUrl: null, birPermitNo: null, atpDate: null, approvedSerialFrom: null, approvedSerialTo: null,
      }
    );
  } catch (err) {
    console.error("GET COMPANY PROFILE ERROR:", err);
    res.status(err.statusCode || 500).json({ message: err.statusCode ? err.message : "Failed to load company profile" });
  }
});

app.put("/api/company-profile", authenticateToken, authorizePermission("FILESETUP.COMPANY_SETUP", "CONFIGURE"), async (req, res) => {
  try {
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.body?.companyId);
    const {
      payorName, payorTin, payorAddress, payorZip,
      telephone, email, vatRegistered, branchCode, logoUrl,
      birPermitNo, atpDate, approvedSerialFrom, approvedSerialTo,
    } = req.body;

    await pool.execute(
      `UPDATE companies SET
        name = ?, tin = ?, address = ?, zip = ?,
        telephone = ?, email = ?, vat_registered = ?, branch_code = ?, logo_url = ?,
        bir_permit_no = ?, atp_date = ?, approved_serial_from = ?, approved_serial_to = ?
      WHERE id = ?`,
      [
        payorName || "", payorTin || "", payorAddress || "", payorZip || "",
        telephone || null, email || null, vatRegistered != null ? (vatRegistered ? 1 : 0) : 1,
        branchCode || null, logoUrl || null,
        birPermitNo || null, atpDate || null, approvedSerialFrom || null, approvedSerialTo || null,
        companyId,
      ]
    );

    res.json({ success: true, message: "Company profile saved successfully" });
  } catch (err) {
    console.error("UPDATE COMPANY PROFILE ERROR:", err);
    res.status(err.statusCode || 500).json({ message: err.statusCode ? err.message : "Failed to save company profile" });
  }
});

// ====================== BIR FORM 2307 REPORT ======================
// Certificate of Creditable Tax Withheld at Source, per payee per quarter.

app.get("/api/reports/2307", authenticateToken, authorizePermission("REPORTS.BIR_COMPLIANCE", "VIEW"), async (req, res) => {
  try {
    const { supplierId, year, quarter } = req.query;

    if (!supplierId || !year || !quarter) {
      return res.status(400).json({ message: "supplierId, year, and quarter are required" });
    }

    const q = Number(quarter);
    if (![1, 2, 3, 4].includes(q)) {
      return res.status(400).json({ message: "quarter must be 1, 2, 3, or 4" });
    }

    const firstMonth = (q - 1) * 3 + 1;
    const secondMonth = firstMonth + 1;
    const thirdMonth = firstMonth + 2;

    // Phase 7D.1 bug fix: this route (and its general_libraries payee
    // lookup) previously had NO company_id scoping at all - the same
    // cross-company leak fixed in /api/reports/alphalist above, found
    // while touching this exact query for the EWT double-count fix.
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);

    const [payeeRows] = await pool.execute(
      `SELECT name, tin, address1, address2, address3, atc_code AS atcCode
       FROM general_libraries WHERE id = ? AND company_id = ?`,
      [supplierId, companyId]
    );

    if (payeeRows.length === 0) {
      return res.status(404).json({ message: "Payee not found" });
    }

    const payee = payeeRows[0];
    const payeeAddress = [payee.address1, payee.address2, payee.address3]
      .filter(Boolean)
      .join(", ");

    // Checkpoint: Companies Contact/BIR Fields - this payor block was the
    // one leak the Phase 7D.1 hardening above missed: the payee lookup was
    // already company-scoped, but the payor (this system's OWN withholding-
    // agent identity on a filed BIR Form 2307 certificate) was still read
    // from the single global company_profile row regardless of companyId.
    const [payorRows] = await pool.execute(
      "SELECT name AS payorName, tin AS payorTin, address AS payorAddress, zip AS payorZip FROM companies WHERE id = ?",
      [companyId]
    );
    const payor = payorRows[0] || { payorName: "", payorTin: "", payorAddress: "", payorZip: "" };

    // Phase 7D.1: same reconciliation as /api/reports/alphalist (CV
    // supersedes APV when it safely, unambiguously settles exactly that
    // one APV and independently recorded its own EWT - see
    // ewtReportReconciliationService.js). PO stays excluded (converts
    // into APV) and Invoice/OR stay excluded (that EWT is the customer's,
    // not ours) - both preserved exactly as the original comment
    // documented, unchanged by this fix. CV's party column is payee_id,
    // but it references the same general_libraries row as APV's
    // supplier_id - both are `partyId` on the reconciled events below.
    const quarterStart = `${year}-${String(firstMonth).padStart(2, "0")}-01`;
    const quarterEnd = `${year}-${String(thirdMonth).padStart(2, "0")}-31`;

    const allEvents = await EwtReportReconciliationService.resolveReportableEwtEvents({ companyId, taxType: "EWT" });
    const events = EwtReportReconciliationService.filterEventsByDateRange(allEvents, quarterStart, quarterEnd)
      .filter((e) => String(e.partyId) === String(supplierId));

    const grouped = new Map();
    for (const e of events) {
      if (!grouped.has(e.atcCode)) {
        grouped.set(e.atcCode, { atcCode: e.atcCode, month1Amount: 0, month2Amount: 0, month3Amount: 0, totalAmount: 0, totalTaxWithheld: 0 });
      }
      const g = grouped.get(e.atcCode);
      const eventMonth = Number(e.transactionDate.slice(5, 7));
      const gross = Number(e.grossAmount || 0);
      if (eventMonth === firstMonth) g.month1Amount = EwtReportReconciliationService.roundMoney(g.month1Amount + gross);
      else if (eventMonth === secondMonth) g.month2Amount = EwtReportReconciliationService.roundMoney(g.month2Amount + gross);
      else if (eventMonth === thirdMonth) g.month3Amount = EwtReportReconciliationService.roundMoney(g.month3Amount + gross);
      g.totalAmount = EwtReportReconciliationService.roundMoney(g.totalAmount + gross);
      g.totalTaxWithheld = EwtReportReconciliationService.roundMoney(g.totalTaxWithheld + Number(e.taxWithheld || 0));
    }

    const lines = [...grouped.values()].sort((a, b) => (a.atcCode || "").localeCompare(b.atcCode || ""));

    res.json({
      payee: {
        name: payee.name,
        tin: payee.tin,
        address: payeeAddress,
      },
      payor,
      period: {
        year: Number(year),
        quarter: q,
        firstMonth,
        secondMonth,
        thirdMonth,
      },
      lines,
      totals: lines.reduce(
        (sum, line) => ({
          month1Amount: sum.month1Amount + Number(line.month1Amount || 0),
          month2Amount: sum.month2Amount + Number(line.month2Amount || 0),
          month3Amount: sum.month3Amount + Number(line.month3Amount || 0),
          totalAmount: sum.totalAmount + Number(line.totalAmount || 0),
          totalTaxWithheld: sum.totalTaxWithheld + Number(line.totalTaxWithheld || 0),
        }),
        { month1Amount: 0, month2Amount: 0, month3Amount: 0, totalAmount: 0, totalTaxWithheld: 0 }
      ),
    });
  } catch (err) {
    console.error("2307 REPORT ERROR:", err.message);
    res.status(500).json({ message: "Failed to generate 2307 report", error: err.message });
  }
});

// ===================== EWT HISTORICAL AUDIT (Phase 4) =====================
// Read-only. Re-derives what taxable_base/tax_withheld_amount SHOULD be for
// every stored EWT record from its current lines, using the exact same
// resolveTaxWithholding formula the save path now enforces, and flags any
// row whose stored values disagree beyond the one-centavo tolerance -
// almost always a record saved before this fix (the old gross-based bug)
// or with taxable_base still NULL (saved before that column existed).
// Nothing is written back; this is a review tool, not a migration.
const EWT_AUDIT_MODULES = [
  { module: "apv", txnType: "APV", headerTable: "apv_headers", lineTable: "apv_lines", lineIdCol: "apv_id", grossCol: "total_credit", vatKeyword: "input vat", partyIdCol: "supplier_id", partyNameCol: "supplier_name" },
  { module: "cv", txnType: "CV", headerTable: "cv_headers", lineTable: "cv_lines", lineIdCol: "cv_id", grossCol: "total_credit", vatKeyword: "input vat", partyIdCol: "payee_id", partyNameCol: "payee_name" },
  { module: "po", txnType: "PO", headerTable: "purchase_order_headers", lineTable: "purchase_order_lines", lineIdCol: "po_id", grossCol: "total_credit", vatKeyword: "input vat", partyIdCol: "supplier_id", partyNameCol: "supplier_name" },
  { module: "invoice", txnType: "INV", headerTable: "invoice_headers", lineTable: "invoice_lines", lineIdCol: "invoice_id", grossCol: "total_debit", vatKeyword: "output vat", partyIdCol: "customer_id", partyNameCol: "customer_name" },
  { module: "or", txnType: "OR", headerTable: "or_headers", lineTable: "or_lines", lineIdCol: "or_id", grossCol: "total_debit", vatKeyword: "output vat", partyIdCol: "customer_id", partyNameCol: "customer_name" },
];

app.get("/api/reports/ewt-audit", authenticateToken, authorizePermission("REPORTS.BIR_COMPLIANCE", "VIEW"), async (req, res) => {
  try {
    // Reports Batch 2: optional, additive read-query filters only - the
    // canonical document-date field across every audited module is
    // `transaction_date` (verified: all 5 header tables use that exact
    // column name, no `order_date`/other variant). from/to/atcCode narrow
    // WHICH documents get checked; they never touch the mismatch/recompute
    // algorithm below, which is byte-for-byte unchanged from Batch 9. With
    // no query params (the only way this endpoint was ever called before
    // this batch, since it had no UI), behavior is identical to before.
    const { from, to } = req.query;
    const atcCode = req.query.atcCode ? String(req.query.atcCode).trim() : "";

    const flagged = [];
    let totalChecked = 0;
    // Batch 9: company-scope this report (same cross-company-leak class
    // Phase 7D.1 already fixed for /api/reports/alphalist and /2307 - this
    // route was missed). Every audited header table carries company_id
    // (checkpoint4h/4i company-isolation migrations).
    const companyId = await CurrencyService.resolveCompanyIdForWrite(req.user, req.query.companyId);
    // Phase 7L parity: identify the VAT line by validated account identity,
    // and prefer the structured transaction_tax_entries.net_amount, exactly
    // like resolveTaxWithholding / the save path - so a modern APV whose
    // Input VAT control account is validation-tagged but not literally
    // titled "Input VAT" is no longer false-flagged.
    const vatAccountIds = await loadVatControlAccountIds(pool);

    for (const cfg of EWT_AUDIT_MODULES) {
      const conditions = ["h.company_id = ?", "h.atc_code IS NOT NULL"];
      const params = [companyId];
      if (from) {
        conditions.push("h.transaction_date >= ?");
        params.push(from);
      }
      if (to) {
        conditions.push("h.transaction_date <= ?");
        params.push(to);
      }
      if (atcCode) {
        conditions.push("h.atc_code = ?");
        params.push(atcCode);
      }

      // Reports Batch 2: transaction_date/party name/party TIN are a safe
      // read-only projection added for the new EWT Audit UI (Document Date/
      // Payee/TIN columns) - g (general_libraries) is joined by primary key
      // id, never by a company-ambiguous value, and additionally pinned to
      // the same company as the header row as defense in depth.
      const [rows] = await pool.execute(
        `SELECT h.id, h.voucher_no AS voucherNo, h.${cfg.grossCol} AS grossAmount, h.atc_code AS atcCode,
                h.tax_rate AS taxRate, h.tax_withheld_amount AS taxWithheldAmount, h.taxable_base AS taxableBase,
                DATE_FORMAT(h.transaction_date, '%Y-%m-%d') AS transactionDate,
                h.${cfg.partyIdCol} AS partyId, h.${cfg.partyNameCol} AS partyName, g.tin AS partyTin
         FROM ${cfg.headerTable} h
         LEFT JOIN general_libraries g ON g.id = h.${cfg.partyIdCol} AND g.company_id = h.company_id
         WHERE ${conditions.join(" AND ")}`,
        params
      );

      for (const row of rows) {
        totalChecked++;
        const [lineRows] = await pool.execute(
          `SELECT id, account_id AS accountId, account_title AS accountTitle, debit, credit FROM ${cfg.lineTable} WHERE ${cfg.lineIdCol} = ?`,
          [row.id]
        );

        // Attach structured VAT/EWT metadata (transaction_tax_entries) to
        // the lines by line_id so computeEwtTaxableBase can take the
        // VAT-exclusive net directly for modern APV/INV. Legacy modules
        // (CV/PO/OR) have no structured rows -> the enrichment is a no-op
        // and the validated-id / keyword fallback applies.
        const structured = await TaxEntryService.loadTaxEntries(cfg.txnType, row.id);
        const teByLine = new Map();
        for (const te of structured) {
          if (te.lineId != null) teByLine.set(String(te.lineId), te);
        }
        const enrichedLines = lineRows.map((l) => {
          const te = teByLine.get(String(l.id));
          return te
            ? { ...l, taxEntry: { entryType: te.entryType, netAmount: te.netAmount } }
            : l;
        });

        const computedBase = computeEwtTaxableBase({
          grossAmount: row.grossAmount,
          lines: enrichedLines,
          vatAccountIds,
          vatKeyword: cfg.vatKeyword,
        });
        const computedAmount = computeEwtAmount({ taxableBase: computedBase, ewtRate: row.taxRate });
        const storedAmount = Number(row.taxWithheldAmount) || 0;
        const storedBase = row.taxableBase != null ? Number(row.taxableBase) : null;

        const amountMismatch = Math.abs(storedAmount - computedAmount) > 0.01;
        const baseMismatch = storedBase === null || Math.abs(storedBase - computedBase) > 0.01;

        if (amountMismatch || baseMismatch) {
          flagged.push({
            module: cfg.module,
            id: row.id,
            voucherNo: row.voucherNo,
            transactionDate: row.transactionDate,
            partyName: row.partyName,
            partyTin: row.partyTin || null,
            atcCode: row.atcCode,
            taxRate: row.taxRate,
            grossAmount: Number(row.grossAmount),
            storedTaxableBase: storedBase,
            computedTaxableBase: computedBase,
            storedTaxWithheldAmount: storedAmount,
            computedTaxWithheldAmount: computedAmount,
            reason: !storedBase ? "taxable_base not recorded (pre-dates audit column)" : "stored amount does not match recomputed amount",
          });
        }
      }
    }

    res.json({ generatedAt: new Date().toISOString(), totalChecked, flaggedCount: flagged.length, flagged });
  } catch (err) {
    console.error("EWT AUDIT REPORT ERROR:", err.message);
    res.status(500).json({ message: "Failed to generate EWT audit report", error: err.message });
  }
});

// ===================== BANK CODES API =====================

app.get("/api/bank-codes", authenticateToken, authorizePermission("FILESETUP.BANK_CODES", "VIEW"), async (req, res) => {
  try {
    const [rows] = await pool.execute(`
      SELECT
        id,
        bank_code AS bankCode,
        bank_name AS bankName,
        account_no AS accountNo,
        account_name AS accountName,
        coa_account_id AS coaAccountId,
        coa_code AS coaCode,
        status
      FROM bank_codes
      ORDER BY bank_code ASC
    `);

    res.json(rows);
  } catch (err) {
    console.error("GET BANK CODES ERROR:", err);
    res.status(500).json({ message: "Failed to load bank codes" });
  }
});

app.post("/api/bank-codes/sync", authenticateToken, authorizePermission("FILESETUP.BANK_CODES", "CONFIGURE"), async (req, res) => {
  const conn = await pool.getConnection();

  try {
    const [bankAccounts] = await conn.execute(`
      SELECT ca.id, ca.code, ca.title
      FROM chart_of_accounts ca
      JOIN coa_validations cv ON cv.coa_id = ca.id
      WHERE cv.validation_name = 'BANK / CASH'
    `);

    await conn.beginTransaction();

    let addedCount = 0;

    for (const account of bankAccounts) {
      const [existing] = await conn.execute(
        "SELECT id FROM bank_codes WHERE coa_account_id = ?",
        [account.id]
      );

      if (existing.length === 0) {
        await conn.execute(
          `INSERT INTO bank_codes (bank_code, bank_name, account_name, coa_account_id, coa_code, status)
           VALUES (?, ?, ?, ?, ?, 'ACTIVE')`,
          [account.code, account.title, account.title, account.id, account.code]
        );
        addedCount++;
      } else {
        await conn.execute(
          "UPDATE bank_codes SET status = 'ACTIVE' WHERE coa_account_id = ?",
          [account.id]
        );
      }
    }

    await conn.commit();

    res.json({
      success: true,
      message: `${addedCount} bank code(s) added from Chart of Accounts`,
      addedCount,
    });
  } catch (err) {
    await conn.rollback();
    console.error("SYNC BANK CODES ERROR:", err);
    res.status(500).json({ message: "Failed to sync bank codes from Chart of Accounts" });
  } finally {
    conn.release();
  }
});

app.post("/api/bank-codes", authenticateToken, authorizePermission("FILESETUP.BANK_CODES", "CONFIGURE"), async (req, res) => {
  try {
    const { bankCode, bankName, accountNo, accountName, status } = req.body;

    const [result] = await pool.execute(
      `INSERT INTO bank_codes (bank_code, bank_name, account_no, account_name, status)
       VALUES (?, ?, ?, ?, ?)`,
      [bankCode || "", bankName || "", accountNo || "", accountName || "", status || "ACTIVE"]
    );

    res.json({ success: true, message: "Bank code saved successfully", id: result.insertId });
  } catch (err) {
    console.error("CREATE BANK CODE ERROR:", err);
    res.status(500).json({ message: "Failed to save bank code" });
  }
});

app.put("/api/bank-codes/:id", authenticateToken, authorizePermission("FILESETUP.BANK_CODES", "CONFIGURE"), async (req, res) => {
  try {
    const { id } = req.params;
    const { bankCode, bankName, accountNo, accountName, status } = req.body;

    await pool.execute(
      `UPDATE bank_codes SET bank_code = ?, bank_name = ?, account_no = ?, account_name = ?, status = ?
       WHERE id = ?`,
      [bankCode || "", bankName || "", accountNo || "", accountName || "", status || "ACTIVE", id]
    );

    res.json({ success: true, message: "Bank code updated successfully" });
  } catch (err) {
    console.error("UPDATE BANK CODE ERROR:", err);
    res.status(500).json({ message: "Failed to update bank code" });
  }
});

app.delete("/api/bank-codes/:id", authenticateToken, authorizePermission("FILESETUP.BANK_CODES", "CONFIGURE"), async (req, res) => {
  try {
    const { id } = req.params;
    // or_headers / cv_headers have no foreign key to bank_codes, so a delete
    // would silently leave documents pointing at nothing.
    const [[use]] = await pool.execute(
      `SELECT (SELECT COUNT(*) FROM or_headers WHERE bank_account_id = ?) + (SELECT COUNT(*) FROM cv_headers WHERE bank_account_id = ?) AS documents`,
      [id, id]
    );
    if (Number(use.documents) > 0) {
      return res.status(409).json({ message: `This bank code is used by ${use.documents} document(s) and cannot be deleted. Set it to Inactive instead.`, code: "BANK_CODE_IN_USE" });
    }
    await pool.execute("DELETE FROM bank_codes WHERE id = ?", [id]);
    res.json({ success: true, message: "Bank code deleted successfully" });
  } catch (err) {
    if (err.code === "ER_ROW_IS_REFERENCED_2") {
      return res.status(409).json({ message: "This bank code is used by a bank reconciliation or deposit slip and cannot be deleted. Set it to Inactive instead.", code: "BANK_CODE_IN_USE" });
    }
    console.error("DELETE BANK CODE ERROR:", err);
    res.status(500).json({ message: "Failed to delete bank code" });
  }
});

// ===================== FRONTEND STATIC FILES =====================

const distPath = path.join(__dirname, "..", "..", "dist");

app.use(express.static(distPath));

app.get(/^\/(?!api).*/, (req, res, next) => {
  const indexPath = path.join(distPath, "index.html");

  if (fs.existsSync(indexPath)) {
    res.sendFile(indexPath);
  } else {
    next();
  }
});

// ===================== SERVER START =====================

// Checkpoint 4I: makes the app importable by Supertest (or anything else)
// without opening a production listener or starting the scheduler cron -
// require.main === module is true only when this file is executed
// directly (exactly what `npm start` / `node src/backend/server.js` does),
// false when require()'d by a test file. Production startup is otherwise
// byte-identical to before this change.
module.exports = app;

const PORT = process.env.PORT || 8080;

function startListening() {
  app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
    require("./jobs/recurringSchedulerJob").start();
    require("./jobs/importBatchCleanupJob").start(); // Phase 5A.1: expire abandoned import previews
  });
}

if (require.main === module) {
  // Bring the schema up to date with the code we're about to serve, then
  // boot. Idempotent and ledger-tracked (see scripts/runMigrations.js) -
  // a deploy with no new migration files costs one SELECT. Set
  // SKIP_STARTUP_MIGRATIONS=1 to boot without touching the schema.
  if (process.env.SKIP_STARTUP_MIGRATIONS === "1") {
    console.log("[migrate] SKIP_STARTUP_MIGRATIONS=1 - skipping startup migrations");
    startListening();
  } else {
    const { runMigrations } = require("./scripts/runMigrations");
    runMigrations()
      .then(startListening)
      .catch((err) => {
        console.error("[migrate] startup migrations failed - refusing to boot:", err.message);
        process.exit(1);
      });
  }
}