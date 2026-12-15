-- FS-11 (AB-RELEASE-04E): company ownership of fixed assets and prepaid expenses.
-- Idempotent (information_schema guards / IF NOT EXISTS, same pattern as fs10):
-- every change runs only if not already present. Safe to re-run.
--
-- fixed_assets and prepaid_accounts had no owner: every company listed, reported,
-- edited and could delete every other company's records (AB-RELEASE-04D audit).
-- Both are calculation-only registers (depreciation / amortization are computed
-- at read time; nothing references them by id), so ownership changes WHICH rows a
-- request sees - never an amount, a date or a calculation.
--
-- PHASE A (schema, additive):
--   * company_id INT NULL + FK companies(id) ON DELETE RESTRICT, and
--     branch_id  INT NULL + FK branches(id)  ON DELETE RESTRICT, on both tables.
--     Nullable on purpose (controlled migration compatibility): a row without an
--     owner is invisible and unusable to every company-scoped API (application
--     code fails closed) and is excluded from every company report, until an
--     owner is recorded by the SUPER_ADMIN Unassigned Records view or by
--     scripts/assetPrepaidOwnership.js (explicit, audited).
--     branch_id NULL = a company-level record.
--   * indexes (company_id, branch_id) and (company_id, <code>) - NON-unique:
--     codes are not unique today (the API used to store '' for a missing code).
--     A UNIQUE(company_id, code) is a later, separately approved step.
--
-- PHASE B (evidence table):
--   * asset_prepaid_ownership_log - one row per ownership assignment: table,
--     record, old -> new company / branch, the rule that justified it, who, when,
--     why. Rows are only ever inserted.
--
-- PHASE C (deterministic backfill ONLY):
--   * When EXACTLY ONE company exists, unowned rows are assigned to it (company
--     level, branch_id NULL), and every such assignment is written to the
--     evidence table with rule 'MIGRATION_SINGLE_COMPANY'. Nothing is ever
--     assigned when 0 or more than 1 companies exist: those rows stay unowned
--     for the explicit remediation (never a guess).
--
-- NOT here (deliberately): any chart-of-accounts evidence rule, any per-record
-- assignment, NOT NULL, any UNIQUE key, any change to an amount, date, code,
-- status or name.
--
-- Rollback (manual, NOT automatic - an additive migration is not by itself
-- reversible once owners are recorded): back up first. Then
--   ALTER TABLE fixed_assets DROP FOREIGN KEY fk_fixed_assets_company, DROP FOREIGN KEY fk_fixed_assets_branch;
--   ALTER TABLE fixed_assets DROP INDEX idx_fixed_assets_company_branch, DROP INDEX idx_fixed_assets_company_code;
--   ALTER TABLE fixed_assets DROP COLUMN branch_id, DROP COLUMN company_id;
--   (the same for prepaid_accounts with the *_prepaid_* names);
--   DROP TABLE asset_prepaid_ownership_log;
--   DELETE FROM schema_migrations WHERE filename = 'fs11_fixed_asset_prepaid_company_ownership_migration.sql';
-- Only ownership data is lost; no financial value is touched in either direction.
-- Code that filters by company_id must not run against a rolled-back schema.

-- ============================================================
-- PHASE A: fixed_assets
-- ============================================================

SET @c = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'fixed_assets' AND COLUMN_NAME = 'company_id');
SET @sql = IF(@c = 0, 'ALTER TABLE fixed_assets ADD COLUMN company_id INT NULL AFTER id', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'fixed_assets' AND COLUMN_NAME = 'branch_id');
SET @sql = IF(@c = 0, 'ALTER TABLE fixed_assets ADD COLUMN branch_id INT NULL AFTER company_id', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c = (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'fixed_assets' AND INDEX_NAME = 'idx_fixed_assets_company_branch');
SET @sql = IF(@c = 0, 'ALTER TABLE fixed_assets ADD INDEX idx_fixed_assets_company_branch (company_id, branch_id)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c = (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'fixed_assets' AND INDEX_NAME = 'idx_fixed_assets_company_code');
SET @sql = IF(@c = 0, 'ALTER TABLE fixed_assets ADD INDEX idx_fixed_assets_company_code (company_id, asset_code)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c = (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'fixed_assets' AND CONSTRAINT_NAME = 'fk_fixed_assets_company');
SET @sql = IF(@c = 0, 'ALTER TABLE fixed_assets ADD CONSTRAINT fk_fixed_assets_company FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE RESTRICT', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c = (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'fixed_assets' AND CONSTRAINT_NAME = 'fk_fixed_assets_branch');
SET @sql = IF(@c = 0, 'ALTER TABLE fixed_assets ADD CONSTRAINT fk_fixed_assets_branch FOREIGN KEY (branch_id) REFERENCES branches(id) ON DELETE RESTRICT', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- ============================================================
-- PHASE A: prepaid_accounts
-- ============================================================

SET @c = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'prepaid_accounts' AND COLUMN_NAME = 'company_id');
SET @sql = IF(@c = 0, 'ALTER TABLE prepaid_accounts ADD COLUMN company_id INT NULL AFTER id', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'prepaid_accounts' AND COLUMN_NAME = 'branch_id');
SET @sql = IF(@c = 0, 'ALTER TABLE prepaid_accounts ADD COLUMN branch_id INT NULL AFTER company_id', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c = (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'prepaid_accounts' AND INDEX_NAME = 'idx_prepaid_accounts_company_branch');
SET @sql = IF(@c = 0, 'ALTER TABLE prepaid_accounts ADD INDEX idx_prepaid_accounts_company_branch (company_id, branch_id)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c = (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'prepaid_accounts' AND INDEX_NAME = 'idx_prepaid_accounts_company_code');
SET @sql = IF(@c = 0, 'ALTER TABLE prepaid_accounts ADD INDEX idx_prepaid_accounts_company_code (company_id, prepaid_code)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c = (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'prepaid_accounts' AND CONSTRAINT_NAME = 'fk_prepaid_accounts_company');
SET @sql = IF(@c = 0, 'ALTER TABLE prepaid_accounts ADD CONSTRAINT fk_prepaid_accounts_company FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE RESTRICT', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c = (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'prepaid_accounts' AND CONSTRAINT_NAME = 'fk_prepaid_accounts_branch');
SET @sql = IF(@c = 0, 'ALTER TABLE prepaid_accounts ADD CONSTRAINT fk_prepaid_accounts_branch FOREIGN KEY (branch_id) REFERENCES branches(id) ON DELETE RESTRICT', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- ============================================================
-- PHASE B: ownership evidence (insert-only)
-- ============================================================

CREATE TABLE IF NOT EXISTS asset_prepaid_ownership_log (
  id INT NOT NULL AUTO_INCREMENT,
  table_name VARCHAR(40) NOT NULL,
  record_id INT NOT NULL,
  old_company_id INT NULL,
  new_company_id INT NULL,
  old_branch_id INT NULL,
  new_branch_id INT NULL,
  rule VARCHAR(40) NOT NULL,
  actor_user_id INT NULL,
  actor_label VARCHAR(150) NULL,
  reason VARCHAR(255) NULL,
  created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_apol_record (table_name, record_id),
  KEY idx_apol_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- ============================================================
-- PHASE C: deterministic backfill - exactly one company only
-- ============================================================
-- The evidence rows are written BEFORE the update, from the same predicate, so a
-- re-run (no unowned rows left) writes neither. With 0 or >1 companies both
-- statements touch nothing.

SET @companies = (SELECT COUNT(*) FROM companies);
SET @only_company = (SELECT MIN(id) FROM companies);

INSERT INTO asset_prepaid_ownership_log (table_name, record_id, old_company_id, new_company_id, old_branch_id, new_branch_id, rule, actor_label, reason)
SELECT 'fixed_assets', f.id, NULL, @only_company, f.branch_id, f.branch_id, 'MIGRATION_SINGLE_COMPANY', 'migration fs11', 'exactly one company exists'
FROM fixed_assets f WHERE @companies = 1 AND f.company_id IS NULL;
UPDATE fixed_assets SET company_id = @only_company, updated_at = updated_at WHERE @companies = 1 AND company_id IS NULL;

INSERT INTO asset_prepaid_ownership_log (table_name, record_id, old_company_id, new_company_id, old_branch_id, new_branch_id, rule, actor_label, reason)
SELECT 'prepaid_accounts', p.id, NULL, @only_company, p.branch_id, p.branch_id, 'MIGRATION_SINGLE_COMPANY', 'migration fs11', 'exactly one company exists'
FROM prepaid_accounts p WHERE @companies = 1 AND p.company_id IS NULL;
UPDATE prepaid_accounts SET company_id = @only_company, updated_at = updated_at WHERE @companies = 1 AND company_id IS NULL;
