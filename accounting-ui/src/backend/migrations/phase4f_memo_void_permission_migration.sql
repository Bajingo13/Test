-- Phase 4F: permission catalog row for Void / Reverse of Posted Debit and
-- Credit Memos (one module key for both, like every other memo permission).
-- DATA/CONFIG ONLY - no DDL, no schema change, no transaction row is
-- touched. Same pattern as phase4e_jv_pcv_void_permissions_migration.sql.
--
-- Grants: ADMIN only. ACCOUNTANT receives an explicit NOT-granted row
-- (granted = 0): user_access_control_migration.sql's blanket ACCOUNTANT grant
-- covers every 'TRANSACTIONS.%' permission, so if that file is ever executed
-- again on a database that already has this permission, its INSERT IGNORE
-- would otherwise grant ACCOUNTANT memo void / reverse authority. With the
-- row present, INSERT IGNORE leaves it untouched; the role editor can still
-- grant it deliberately. SUPER_ADMIN needs no row (hardcoded bypass) but
-- stays subject to the backend maker-checker rule.
--
-- Must run AFTER user_access_control_migration.sql. Idempotent: INSERT
-- IGNORE throughout - a second run inserts nothing and never changes an
-- existing grant.
--
-- Rollback (manual, only if Phase 4F is withdrawn - removes the permission
-- and every role grant of it; no transaction data changes):
--   DELETE rp FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id
--    WHERE p.module_key = 'TRANSACTIONS.DEBIT_CREDIT_MEMO' AND p.action = 'VOID';
--   DELETE FROM user_permissions WHERE permission_id IN
--    (SELECT id FROM permissions WHERE module_key = 'TRANSACTIONS.DEBIT_CREDIT_MEMO' AND action = 'VOID');
--   DELETE FROM permissions WHERE module_key = 'TRANSACTIONS.DEBIT_CREDIT_MEMO' AND action = 'VOID';

INSERT IGNORE INTO permissions (module_key, action, label, description) VALUES
  ('TRANSACTIONS.DEBIT_CREDIT_MEMO', 'VOID', 'Void / reverse posted Debit and Credit Memos', NULL);

INSERT IGNORE INTO role_permissions (role_id, permission_id, granted)
SELECT r.id, p.id, 1
FROM roles r
JOIN permissions p ON p.module_key = 'TRANSACTIONS.DEBIT_CREDIT_MEMO' AND p.action = 'VOID'
WHERE r.code = 'ADMIN';

INSERT IGNORE INTO role_permissions (role_id, permission_id, granted)
SELECT r.id, p.id, 0
FROM roles r
JOIN permissions p ON p.module_key = 'TRANSACTIONS.DEBIT_CREDIT_MEMO' AND p.action = 'VOID'
WHERE r.code = 'ACCOUNTANT';
