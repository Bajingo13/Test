-- Phase 4F.2B (Commit A): immutable history of payment
-- applications removed by a Check Voucher REVERSAL.
--
-- Why: unwindCvApplications() deletes a reversed CV's transaction_applications
-- rows, so AP Aging / AP Overdue / Dashboard payables as of a date BEFORE the
-- reversal lose the payment. The reversal route copies each row here, in its
-- own transaction, immediately before deleting it. Void (never happened) and
-- Cancel (a Draft) are NOT recorded - deleting those is correct for every date.
--
-- Additive: one new table, no change to any existing table or row. No foreign
-- keys (history must outlive later cleanup); rows are written once and never
-- updated or deleted by the application. Idempotent (IF NOT EXISTS).
-- Must run after the migration that creates transaction_applications.
--
-- Rollback (only if Commit A is withdrawn BEFORE any reversal has been
-- recorded - otherwise the history is lost):
--   DROP TABLE IF EXISTS transaction_application_history;

CREATE TABLE IF NOT EXISTS transaction_application_history (
  id                      INT AUTO_INCREMENT PRIMARY KEY,
  original_application_id INT NULL COMMENT 'transaction_applications.id removed (NULL only for a reviewed backfill row)',
  backfill_key            VARCHAR(100) NULL COMMENT 'reviewed backfill identity, e.g. AUDIT:<audit_logs.id>:<n> (NULL for live captures)',
  company_id              INT NOT NULL,
  branch_id               INT NULL COMMENT 'the paying CV branch (same-branch rule: equals the settled document branch)',
  source_type             VARCHAR(30) NOT NULL COMMENT 'APV | AP_BEGINNING',
  source_id               INT NOT NULL,
  applied_type            VARCHAR(30) NOT NULL COMMENT 'CV',
  applied_id              INT NOT NULL,
  application_date        DATE NOT NULL,
  amount                  DECIMAL(12,2) NOT NULL DEFAULT 0.00 COMMENT 'base amount, as transaction_applications.amount',
  source_currency_code    VARCHAR(3) NULL,
  payment_currency_code   VARCHAR(3) NULL,
  foreign_amount_applied  DECIMAL(18,2) NULL COMMENT 'transaction (payment) currency amount',
  source_exchange_rate    DECIMAL(20,10) NULL,
  payment_exchange_rate   DECIMAL(20,10) NULL,
  source_base_amount      DECIMAL(18,2) NULL,
  payment_base_amount     DECIMAL(18,2) NULL,
  fx_difference           DECIMAL(18,2) NULL,
  fx_direction            VARCHAR(20) NULL,
  fx_account_id           INT NULL,
  application_created_at  DATETIME NULL,
  unwind_type             VARCHAR(20) NOT NULL COMMENT 'REVERSE',
  effective_until         DATE NOT NULL COMMENT 'reversal date: the settlement counts for as-of dates strictly before it',
  reversal_jv_id          INT NULL COMMENT 'jv_headers.id of the CV_REVERSAL JV',
  unwound_by              INT NULL,
  unwound_at              DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uq_tah_original (original_application_id),
  UNIQUE KEY uq_tah_backfill (backfill_key),
  KEY idx_tah_source_asof (source_type, source_id, application_date, effective_until),
  KEY idx_tah_company_asof (company_id, effective_until, application_date),
  KEY idx_tah_applied (applied_type, applied_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
