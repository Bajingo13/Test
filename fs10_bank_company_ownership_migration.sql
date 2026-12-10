-- FS-10 (Phase C2.5-2B): company ownership of bank configurations.
-- Idempotent (information_schema guards / INSERT IGNORE, same pattern as every
-- prior migration): each change runs only if not already present. Safe to re-run.
--
-- bank_codes had no owner: every company listed, used, edited and deleted the
-- same bank rows, and the full account number went to every viewer. The chart
-- of accounts stays SHARED (unchanged); a bank configuration becomes owned by
-- exactly one company. Two companies may each own a configuration on the same
-- shared GL account.
--
-- PHASE A (schema, additive):
--   * company_id INT NULL + FK to companies + index. Nullable on purpose: this
--     migration assigns NOTHING. Rows without an owner are invisible and
--     unusable to every normal operation (application code fails closed) until
--     an owner is recorded with scripts/bankOwnership.js (explicit, audited).
--   * the global UNIQUE(coa_account_id) becomes UNIQUE(company_id,
--     coa_account_id): one configuration per company per GL account. NULL-owner
--     rows do not collide (MySQL unique indexes allow repeated NULLs).
--   * UNIQUE(company_id, bank_code): bank codes are unique within a company.
--     Added only when no existing owned rows would collide (owned rows only -
--     none exist before an owner is recorded).
--
-- PHASE B (permission, default deny):
--   * FILESETUP.BANK_CODES / VIEW_SENSITIVE - reveal one bank's full account
--     number (audited). Granted to NO role: every role except SUPER_ADMIN
--     (hardcoded bypass) gets an explicit granted = 0 row, and every permission
--     template an explicit granted = 0 item, so the older blanket statements
--     (user_access_control_migration.sql ADMIN: every non-ADMIN.* permission;
--     scripts/seedPermissionTemplates.js prefix matches) can never pick it up.
--     Grant it deliberately per user or per role in the role editor.
--
-- NOT here (deliberately): any owner assignment, NOT NULL. NOT NULL is a later,
-- separately approved step once every environment's banks are owned.
--
-- Rollback (manual): DROP INDEX uniq_bank_company_code, uniq_bank_company_coa;
-- re-ADD UNIQUE uniq_coa_account (coa_account_id) only if no GL account has
-- two configurations; DROP FOREIGN KEY fk_bank_codes_company; DROP INDEX
-- idx_bank_codes_company; DROP COLUMN company_id; DELETE the VIEW_SENSITIVE
-- permission rows (role_permissions, permission_template_items,
-- user_permissions, permissions). Only the new column's data is lost.

-- ============================================================
-- PHASE A: column, foreign key, indexes
-- ============================================================

SET @col_exists = (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'bank_codes' AND COLUMN_NAME = 'company_id');
SET @sql = IF(@col_exists = 0, 'ALTER TABLE bank_codes ADD COLUMN company_id INT NULL AFTER id', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx_exists = (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'bank_codes' AND INDEX_NAME = 'idx_bank_codes_company');
SET @sql = IF(@idx_exists = 0, 'ALTER TABLE bank_codes ADD INDEX idx_bank_codes_company (company_id, status)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @fk_exists = (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'bank_codes' AND CONSTRAINT_NAME = 'fk_bank_codes_company');
SET @sql = IF(@fk_exists = 0, 'ALTER TABLE bank_codes ADD CONSTRAINT fk_bank_codes_company FOREIGN KEY (company_id) REFERENCES companies(id)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- one configuration per company per GL account (replaces the global unique key)
SET @idx_exists = (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'bank_codes' AND INDEX_NAME = 'uniq_bank_company_coa');
SET @sql = IF(@idx_exists = 0, 'ALTER TABLE bank_codes ADD UNIQUE KEY uniq_bank_company_coa (company_id, coa_account_id)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- plain lookup index by GL account (joins by coa_account_id keep an index)
SET @idx_exists = (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'bank_codes' AND INDEX_NAME = 'idx_bank_codes_coa');
SET @sql = IF(@idx_exists = 0, 'ALTER TABLE bank_codes ADD INDEX idx_bank_codes_coa (coa_account_id)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx_exists = (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'bank_codes' AND INDEX_NAME = 'uniq_coa_account');
SET @sql = IF(@idx_exists > 0, 'ALTER TABLE bank_codes DROP INDEX uniq_coa_account', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- bank codes unique within a company (only when no owned rows already collide)
SET @idx_exists = (SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'bank_codes' AND INDEX_NAME = 'uniq_bank_company_code');
SET @dups = (SELECT COUNT(*) FROM (SELECT company_id, bank_code FROM bank_codes WHERE company_id IS NOT NULL GROUP BY company_id, bank_code HAVING COUNT(*) > 1) d);
SET @sql = IF(@idx_exists = 0 AND @dups = 0, 'ALTER TABLE bank_codes ADD UNIQUE KEY uniq_bank_company_code (company_id, bank_code)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- ============================================================
-- PHASE B: FILESETUP.BANK_CODES / VIEW_SENSITIVE (default deny)
-- ============================================================

INSERT IGNORE INTO permissions (module_key, action, label, description) VALUES
  ('FILESETUP.BANK_CODES', 'VIEW_SENSITIVE', 'Reveal full bank account numbers',
   'Show one bank account''s full account number, on request, for the selected company (audited; the number itself is never logged). Every other screen shows only the last four characters.');

INSERT IGNORE INTO role_permissions (role_id, permission_id, granted)
SELECT r.id, p.id, 0
FROM roles r
JOIN permissions p ON p.module_key = 'FILESETUP.BANK_CODES' AND p.action = 'VIEW_SENSITIVE'
WHERE r.code <> 'SUPER_ADMIN';

INSERT IGNORE INTO permission_template_items (template_id, permission_id, granted)
SELECT t.id, p.id, 0
FROM permission_templates t
JOIN permissions p ON p.module_key = 'FILESETUP.BANK_CODES' AND p.action = 'VIEW_SENSITIVE';
