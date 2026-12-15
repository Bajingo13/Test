// Single source of truth for migration execution order (Infrastructure
// Checkpoint, section 17). Derived from reading every *_migration.sql
// file's CREATE/ALTER TABLE targets and cross-referencing them against
// each other's dependencies - NOT filename alphabetical order (that
// would run checkpoint3b before checkpoint4h, ai_recon before
// bank_reconciliation, etc. in an order that has never actually been
// exercised).
//
// 000_baseline_schema_migration.sql is new, generated this checkpoint: 32
// core tables (users, audit_logs, jv_headers, jv_lines, chart_of_accounts,
// invoice_headers, apv_headers, cv_headers, or_headers,
// purchase_order_headers, general_libraries, the AR/AP/GL beginning
// balance tables, transaction_applications, etc.) have no CREATE TABLE
// anywhere in this repo's version history - they predate the
// *_migration.sql convention entirely. It is a read-only `SHOW CREATE
// TABLE` snapshot of production's structure, generated to represent each
// table's shape immediately BEFORE this repo's migration-file history
// begins (every column any later migration file itself adds via ALTER is
// programmatically excluded - see that file's header for why). It must
// run first, since almost every migration below ALTERs one of those 32
// tables.
//
// This order was execution-tested end-to-end against freshly-created,
// empty local databases (astrea_accounting_dev and astrea_accounting_test,
// including a full db:test:reset drop-and-rebuild cycle). Three real gaps
// were found and fixed in the process, none by rewriting an existing
// migration file:
//   1. audit_logs was missing from the baseline entirely.
//   2. jv_headers/jv_lines were also missing - both created defensively
//      (CREATE TABLE IF NOT EXISTS) inside bank_reconciliation_migration.sql,
//      but needed much earlier by checkpoint3c.
//   3. FILESETUP.BEGINNING_BALANCES.DELETE has never been seeded by any
//      migration (production has it only via an undocumented manual
//      insert) - fixed by the new beginning_balance_delete_permission_migration.sql
//      below, which must run after user_access_control_migration.sql
//      (which creates the permissions table and does its own one-time
//      ADMIN/ACCOUNTANT blanket grants that can't retroactively pick up
//      a permission added later).
const MIGRATION_ORDER = [
  "000_baseline_schema_migration.sql",
  "user_access_control_migration.sql",
  "beginning_balance_delete_permission_migration.sql",
  "permission_templates_migration.sql",
  "invitations_migration.sql",
  "quotation_migration.sql",
  "quotation_account_migration.sql",
  "cashcheck_migration.sql",
  "ewt_phase2_migration.sql",
  "ewt_taxable_base_migration.sql",
  "transaction_print_permissions_migration.sql",
  "transaction_print_permissions_phase2_migration.sql",
  "transaction_print_permissions_phase3_migration.sql",
  "currencies_migration.sql",
  "currency_provider_migration.sql",
  "transaction_currency_migration.sql",
  "checkpoint3b_payment_currency_migration.sql",
  "checkpoint3c_transaction_currency_migration.sql",
  "beginning_balance_import_migration.sql",
  "checkpoint3d_beginning_balance_currency_migration.sql",
  "recurring_transactions_migration.sql",
  "checkpoint3d_recurring_currency_migration.sql",
  "checkpoint3fx_realized_fx_migration.sql",
  "checkpoint4_fx_revaluation_migration.sql",
  "bank_reconciliation_migration.sql",
  "ai_recon_migration.sql",
  "trial_balance_checker_migration.sql",
  "checkpoint4h_company_isolation_migration.sql",
  "checkpoint4i_company_phase_e_migration.sql",
  "checkpoint5_accounting_period_closing_migration.sql",
  "petty_cash_and_memo_migration.sql",
  // Phase 7C - purely additive (one new standalone table, no ALTERs to
  // anything else), depends only on companies/chart_of_accounts/
  // general_libraries already existing in the baseline.
  "phase7c_tax_schedule_migration.sql",
  // Print Phase 2 - purely additive (one new standalone table, no ALTERs
  // to anything else), depends only on companies/permissions/roles
  // already existing in the baseline.
  "document_print_templates_migration.sql",
  // Phase 6D - purely additive (one new standalone table, no ALTERs to
  // anything else), no dependency on any table above beyond the baseline
  // existing at all.
  "vat_rate_library_migration.sql",
  // Phase 7E - additive columns only (vat_rate_codes.treatment,
  // transaction_tax_entries.vat_code/vat_treatment), guarded by
  // information_schema so a re-run is a no-op. Must run after both
  // vat_rate_library_migration.sql (owns vat_rate_codes) and
  // phase7c_tax_schedule_migration.sql (owns transaction_tax_entries).
  "phase7e_vat_treatment_migration.sql",
  // Phase 7G - index-only: swap each header table's global UNIQUE(voucher_no)
  // for a composite UNIQUE(company_id, voucher_no) (memo_headers also keys
  // on memo_type). Guarded by information_schema; re-run is a no-op. Must
  // run after 000_baseline (jv), checkpoint4h (company_id on inv/apv/or/cv/
  // po), and petty_cash_and_memo_migration.sql.
  "phase7g_voucher_no_company_scope_migration.sql",
  // Phase 7H - adds quotation_headers.company_id (nullable, safe backfill to
  // the single company when exactly one exists), a company/date index, and
  // swaps global UNIQUE(quotation_no) for UNIQUE(company_id, quotation_no).
  // Guarded; re-run is a no-op. Must run after quotation_migration.sql.
  "phase7h_quotation_company_scope_migration.sql",
  // Phase 7J - one additive nullable column
  // transaction_tax_entries.vat_entry_mode (INCLUSIVE / EXCLUSIVE; NULL =
  // historical INCLUSIVE). Remembered-input snapshot only - never alters a
  // calculation. Guarded by information_schema; re-run is a no-op. Must run
  // after phase7c_tax_schedule_migration.sql (owns transaction_tax_entries)
  // and phase7e_vat_treatment_migration.sql (adds vat_treatment, which this
  // column is placed after).
  "phase7j_vat_entry_mode_migration.sql",
  // Phase 7K - DATA/CONFIG ONLY (no DDL): permission catalog rows for the
  // APV/CV Cancel (reuses DELETE) and Void (new VOID action) endpoints,
  // plus ADMIN/ACCOUNTANT grants. INSERT IGNORE, re-run is a no-op. Must
  // run after user_access_control_migration.sql (owns permissions /
  // role_permissions / roles).
  "phase7k_void_cancel_permissions_migration.sql",
  // Release Batch 8 - DATA/CONFIG ONLY (no DDL): the TRANSACTIONS.OR /
  // EMAIL permission catalog row + ADMIN/ACCOUNTANT grants for POST
  // /api/or/:id/email. INSERT IGNORE, re-run is a no-op. Must run after
  // user_access_control_migration.sql (owns permissions / role_permissions
  // / roles) and transaction_print_permissions_phase2_migration.sql (owns
  // the TRANSACTIONS.OR / PRINT rows this mirrors).
  "phase8_or_email_permissions_migration.sql",
  // Company Profile Contact/BIR Fields - purely additive columns on
  // company_profile (telephone/email/vat_registered/branch_code/logo_url/
  // bir_permit_no/atp_date/approved_serial_from/approved_serial_to), no
  // ALTERs to any other table. Guarded by information_schema; re-run is a
  // no-op. Depends only on 000_baseline (owns company_profile).
  "company_profile_contact_fields_migration.sql",
  // Invoice Terms - one additive nullable column, invoice_headers.terms.
  // Guarded by information_schema; re-run is a no-op. Depends only on
  // 000_baseline (owns invoice_headers).
  "invoice_terms_migration.sql",
  // Companies Contact/BIR Fields - moves the 9 columns
  // company_profile_contact_fields_migration.sql added to the single
  // global company_profile row onto the real multi-tenant `companies`
  // table instead (Option B - retire company_profile as the source of
  // truth for print/BIR letterhead data). Adds the columns, backfills
  // companies.id = 1 ONLY from company_profile's row (verified same
  // tenant - see this file's own header), then renames (does not drop)
  // company_profile to company_profile_deprecated. Guarded throughout;
  // re-run is a no-op. Must run after user_access_control_migration.sql
  // (owns companies) and company_profile_contact_fields_migration.sql
  // (owns the source columns being backfilled from).
  "companies_contact_bir_fields_migration.sql",
  // Invoice Verification - two additive nullable columns on invoice_headers
  // (verification_token, verification_signature) plus a UNIQUE index on the
  // token. Guarded by information_schema; re-run is a no-op. Depends only
  // on 000_baseline (owns invoice_headers).
  "invoice_verification_migration.sql",
  // System Settings - two new standalone tables (system_settings,
  // system_settings_audit_log), no ALTERs to anything else. First consumer
  // is the superadmin-only global 2FA toggle. CREATE TABLE IF NOT EXISTS;
  // re-run is a no-op. No dependency on any table above beyond the
  // baseline existing at all.
  "system_settings_migration.sql",
  // company_profile rerun guard - idempotency-only fix for the chain
  // above: after companies_contact_bir_fields_migration.sql renames
  // company_profile -> company_profile_deprecated, a rerun of
  // 000_baseline_schema_migration.sql resurrects an EMPTY company_profile
  // (its CREATE TABLE IF NOT EXISTS no longer sees the renamed table),
  // drifting the schema. This drops ONLY that stray empty resurrection,
  // and only once retirement has completed (company_profile_deprecated
  // present). Never touches companies or company_profile_deprecated, never
  // drops a table with rows. Must run AFTER
  // companies_contact_bir_fields_migration.sql.
  "company_profile_rerun_guard_migration.sql",
  // Account Group Code report classification - two additive nullable
  // columns on account_group_codes (report_section VARCHAR(32),
  // display_order INT). No backfill, NO name-based auto-classification -
  // existing groups stay report_section = NULL. Guarded by
  // information_schema; re-run is a no-op. Depends only on 000_baseline
  // (owns account_group_codes).
  "accounting_group_code_report_section_migration.sql",
  // Phase M.1: Report Section master data - new report_sections table,
  // seeded with the exact same 11 sections already live in
  // groupCodeClassification.js, so every existing account_group_codes.
  // report_section value keeps validating unchanged. Depends only on
  // 000_baseline (no FK to any other table - account_group_codes.
  // report_section stays a plain VARCHAR match, same as before).
  "report_sections_master_migration.sql",
  // Phase M.1: FILESETUP.REPORT_SECTIONS permission rows (VIEW/CONFIGURE)
  // + ADMIN grant - must run after user_access_control_migration.sql
  // (owns permissions/role_permissions/roles).
  "report_sections_permissions_migration.sql",
  "bank_recon_company_scope_migration.sql",
  // Trial Balance Checker company isolation: trial_balance_checker_runs.
  // company_id (no backfill). Must run after trial_balance_checker_migration.sql.
  "trial_balance_checker_company_scope_migration.sql",
  // RFP (Request for Payment) R1: rfp_headers / rfp_lines /
  // rfp_status_history + TRANSACTIONS.RFP permissions and default ADMIN /
  // ACCOUNTANT grants (no APPROVE for ACCOUNTANT). Must run after
  // user_access_control_migration.sql (owns companies/branches/permissions/
  // role_permissions; an explicit ACCOUNTANT RFP APPROVE granted = 0 row
  // keeps its TRANSACTIONS.% catch-all from granting it on a chain re-run)
  // and the currencies migration.
  "rfp_schema_permissions_migration.sql",
  // R7-1: FILESETUP.BANK_CODES / VIEW for ACCOUNTANT (data only, INSERT
  // IGNORE) so the OR/CV and Bank Reconciliation bank-account selectors
  // load. Must run after user_access_control_migration.sql.
  "r7_accountant_bank_codes_view_migration.sql",
  // R8.2: statement-row ownership (company / bank account from each row's
  // own session), import provenance, fingerprint v2 and the
  // UNIQUE(company_id, bank_account_id, row_fingerprint) duplicate guard.
  // Must run after bank_reconciliation_migration.sql and
  // bank_recon_company_scope_migration.sql.
  "r82_bank_statement_import_migration.sql",
  // R8.3: idx_stmt_owner_date for session statement-history queries
  // (company + bank account + date range). Must run after the R8.2 migration.
  "r83_bank_statement_history_index_migration.sql",
  // R8.4-A: opening-balance provenance on bank_recon_sessions (MANUAL /
  // CARRIED + source session). Existing sessions become MANUAL. Must run after
  // bank_recon_company_scope_migration.sql.
  "r84_bank_recon_opening_balance_migration.sql",
  // R8.4-B: bank_recon_matches.match_group links the rows of one one-to-many
  // deposit proposal (NULL for one-to-one). Must run after
  // bank_reconciliation_migration.sql.
  "r84b_bank_recon_match_group_migration.sql",
  // R9: payment_method widened for "Bank Transfer" + payment_reference /
  // payment_date (transfer reference + date) on or_headers / cv_headers.
  // Schema only. Must run after cashcheck_migration.sql.
  "r9_payment_details_migration.sql",
  // R10: deposit_slips + deposit_slip_lines (new tables only). Must run
  // after r9_payment_details_migration.sql.
  "r10_deposit_slips_migration.sql",
  // RFP supporting documents: rfp_attachments (metadata only - the files
  // live in the private attachment store). New table only. Must run after
  // rfp_schema_permissions_migration.sql.
  "rfp_attachments_migration.sql",
  // Dashboard Activity Timeline: DASHBOARD.ACTIVITY / VIEW for ADMIN and
  // ACCOUNTANT (data only, INSERT IGNORE; ADMIN.AUDIT_LOGS unchanged). Must
  // run after user_access_control_migration.sql.
  "dashboard_activity_permission_migration.sql",
  // Accountant RBAC corrections (File Setup audit R1-R4, data only):
  // FILESETUP.COA / GENLIB / TAX_SETUP VIEW for ACCOUNTANT; ACCOUNTANT's
  // REPORTS.BANK_RECONCILIATION / APPROVE set to granted = 0 (maker-checker).
  // Must run after user_access_control_migration.sql.
  "accountant_filesetup_view_bankrecon_approve_migration.sql",
  // Company Branch Management: branches.address / telephone / email,
  // UNIQUE (company_id, code), FILESETUP.BRANCHES permissions (ADMIN all,
  // ACCOUNTANT VIEW). Master data only. Must run after
  // user_access_control_migration.sql.
  "branch_management_migration.sql",
  // Company Management: FILESETUP.COMPANIES / CREATE (catalog row; granted to no
  // role - Super Admin only by bypass; explicit 0 for ADMIN / ACCOUNTANT). Data
  // only. Must run after user_access_control_migration.sql.
  "company_management_migration.sql",
  // Multi-Branch Foundation (Phase A): nullable branch_id on transaction /
  // beginning-balance headers (backfilled ONLY for single-branch companies;
  // multi-branch history stays NULL - never guessed), branch-only COA /
  // General Library rows (NULL = shared), FK -> branches ON DELETE RESTRICT,
  // REPORTS.ALL_BRANCHES / VIEW (ADMIN; ACCOUNTANT explicit 0). Must run after
  // branch_management_migration.sql.
  "multi_branch_foundation_migration.sql",
  // Multi-Branch Foundation (Phase B): COA code unique per branch scope
  // (generated branch_scope + UNIQUE (code, branch_scope); a branch may reuse
  // another branch's code), General Library code unique per company. Indexes
  // only - no row changes. Must run after multi_branch_foundation_migration.sql.
  "multi_branch_phase_b_migration.sql",
  // Login identity model (full name / username / email): invitations.username,
  // the username chosen at invitation time, copied to users.username on
  // acceptance. Nullable column + index only - no row changes. Must run after
  // invitations_migration.sql.
  "invitation_username_migration.sql",
  // SUPER_ADMIN notification e-mail verification (Account Security): new table
  // account_email_verifications (hashed one-time tokens, expiry, status). New
  // table only - no row changes. Must run after the users table exists.
  "account_email_verification_migration.sql",
  // Maker-Checker Release 1: created_by / updated_by / posted_by / posted_at on
  // the eight posting modules (additive, NULLable) + a Draft-only backfill from
  // single unambiguous CREATE / latest EDIT audit entries. Must run after the
  // header tables and audit_logs exist.
  "posting_control_migration.sql",
  // General Libraries branch-aware codes: UNIQUE (company_id, code) becomes
  // UNIQUE (company_id, code, branch_scope) via a stored generated column
  // branch_scope = IFNULL(branch_id, 0). Indexes + generated column only - no
  // row changes. Must run after multi_branch_phase_b_migration.sql.
  "genlib_branch_code_scope_migration.sql",
  // General Libraries code registry + triggers: the database itself refuses a
  // code held by a shared AND a branch-only record, and branch records of one
  // code with different party types (race-free; serialized by a registry row
  // lock). New table + triggers only - no general_libraries row changes. Must
  // run after genlib_branch_code_scope_migration.sql.
  "genlib_code_registry_migration.sql",
  // Phase 4E: TRANSACTIONS.JV / TRANSACTIONS.PETTY_CASH VOID permissions
  // (Void / Reverse of Posted JV / PCV), granted to ADMIN only. Permission
  // catalog rows only - no DDL, no transaction rows. Must run after
  // user_access_control_migration.sql.
  "phase4e_jv_pcv_void_permissions_migration.sql",
  // Phase 4F: TRANSACTIONS.DEBIT_CREDIT_MEMO VOID (Void / Reverse of Posted
  // Debit / Credit Memos), ADMIN granted, ACCOUNTANT explicitly denied.
  // Permission catalog rows only. Must run after user_access_control_migration.sql.
  "phase4f_memo_void_permission_migration.sql",
  // Phase 4F.2B (Commit A): transaction_application_history - immutable copy
  // of each payment application a CV REVERSAL removes, so AP aging as of a
  // date before the reversal keeps the payment. New table only (no change to
  // any existing table or row). Must run after the baseline creates
  // transaction_applications.
  "phase4f2b_transaction_application_history_migration.sql",
  // Phase 5A: transaction import framework (JV first) - three new tables
  // (batches, rows, created-document links) and TRANSACTIONS.IMPORT / CREATE,
  // granted to NO role (explicit granted = 0 rows for every non-SUPER_ADMIN
  // role and every permission template, so the older blanket grants can never
  // pick it up). Additive only. Must run after user_access_control_migration.sql
  // and the permission templates migration.
  "phase5a_transaction_import_migration.sql",
  // Phase 5A.1: expires_at / expired_at (+ index) on transaction_import_batches -
  // unconfirmed import previews expire after 24 hours. Additive, guarded,
  // backfill fills NULLs only. Must run after phase5a_transaction_import_migration.sql.
  "phase5a1_import_batch_expiry_migration.sql",
  // Test Case 1 Dashboard A8: dashboard_layouts - named dashboard layouts per
  // user + company (personal preference rows). New table only; no existing
  // table or row is touched. Depends only on users and companies.
  "tc1a8_dashboard_layouts_migration.sql",
  // Phase C2.5-2B (FS-10): bank_codes.company_id (NULLABLE owner, FK to
  // companies, no backfill - ownership is assigned only by the explicit
  // scripts/bankOwnership.js tool), UNIQUE(company_id, coa_account_id)
  // replacing the global UNIQUE(coa_account_id), UNIQUE(company_id, bank_code),
  // and FILESETUP.BANK_CODES / VIEW_SENSITIVE with explicit granted = 0 for
  // every role except SUPER_ADMIN and every permission template. Additive,
  // guarded, idempotent. Unassigned banks are invisible until assigned.
  "fs10_bank_company_ownership_migration.sql",
  // AB-RELEASE-04E (FS-11): fixed_assets / prepaid_accounts company_id + branch_id
  // (NULLABLE owners, FKs RESTRICT, non-unique company indexes), the insert-only
  // asset_prepaid_ownership_log evidence table, and a deterministic backfill ONLY
  // when exactly one company exists (each assignment logged). Unowned rows are
  // invisible to company-scoped APIs until assigned (SUPER_ADMIN Unassigned
  // Records view or scripts/assetPrepaidOwnership.js). Additive, guarded,
  // idempotent. Depends on companies, branches (multi_branch_foundation).
  "fs11_fixed_asset_prepaid_company_ownership_migration.sql",
];

module.exports = { MIGRATION_ORDER };