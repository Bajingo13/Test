-- Phase 4E: permission catalog rows for Void / Reverse of Posted Journal
-- Vouchers and Petty Cash Vouchers. DATA/CONFIG ONLY - no DDL, no schema
-- change, no transaction row is touched. Same INSERT IGNORE pattern as
-- phase7k_void_cancel_permissions_migration.sql.
--
-- Grants: ADMIN only. ACCOUNTANT deliberately receives NO new void/reversal
-- authority (an administrator may still grant it per role later through
-- the role-permission screen). SUPER_ADMIN needs no row (hardcoded
-- PermissionService bypass) but stays subject to the backend maker-checker
-- rule (not the maker, not the last editor, POSTING.POST).
--
-- ACCOUNTANT gets an explicit NOT-granted row (granted = 0) for both. Why:
-- user_access_control_migration.sql's blanket ACCOUNTANT grant covers every
-- 'TRANSACTIONS.%' permission; if that file is ever executed again on a
-- database that already has these permissions (the migration-chain
-- idempotency test does exactly that), its INSERT IGNORE would otherwise
-- grant ACCOUNTANT void / reverse authority. With the row present, INSERT
-- IGNORE leaves it untouched. PermissionService, the role editor and
-- invitation templates all read rp.granted, so granted = 0 means "not
-- granted" everywhere - exactly as if no row existed.
--
-- Must run AFTER user_access_control_migration.sql (permissions /
-- role_permissions / roles). Idempotent: INSERT IGNORE throughout - a
-- second run inserts nothing and never changes an existing grant.
--
-- Rollback (manual, only if Phase 4E is withdrawn - removes the two
-- permissions and every role grant of them; no transaction data changes):
--   DELETE rp FROM role_permissions rp JOIN permissions p ON p.id = rp.permission_id
--    WHERE p.action = 'VOID' AND p.module_key IN ('TRANSACTIONS.JV', 'TRANSACTIONS.PETTY_CASH');
--   DELETE FROM permissions
--    WHERE action = 'VOID' AND module_key IN ('TRANSACTIONS.JV', 'TRANSACTIONS.PETTY_CASH');

INSERT IGNORE INTO permissions (module_key, action, label, description) VALUES
  ('TRANSACTIONS.JV',         'VOID', 'Void / reverse posted Journal Vouchers',    NULL),
  ('TRANSACTIONS.PETTY_CASH', 'VOID', 'Void / reverse posted Petty Cash Vouchers', NULL);

INSERT IGNORE INTO role_permissions (role_id, permission_id, granted)
SELECT r.id, p.id, 1
FROM roles r
JOIN permissions p ON (
     (p.module_key = 'TRANSACTIONS.JV'         AND p.action = 'VOID')
  OR (p.module_key = 'TRANSACTIONS.PETTY_CASH' AND p.action = 'VOID')
)
WHERE r.code = 'ADMIN';

INSERT IGNORE INTO role_permissions (role_id, permission_id, granted)
SELECT r.id, p.id, 0
FROM roles r
JOIN permissions p ON (
     (p.module_key = 'TRANSACTIONS.JV'         AND p.action = 'VOID')
  OR (p.module_key = 'TRANSACTIONS.PETTY_CASH' AND p.action = 'VOID')
)
WHERE r.code = 'ACCOUNTANT';
