-- Phase 5A.1: expiry of unconfirmed transaction-import previews.
--
-- ADDITIVE ONLY: two nullable columns and one index on
-- transaction_import_batches (Phase 5A). No other table changes; no imported
-- document is touched. Idempotent: each change is guarded by an
-- information_schema check, and the backfill only fills NULLs.
--
--   expires_at   when an unconfirmed preview (PREVIEWED / INVALID) stops being
--                confirmable - set at preview time (24 hours, see
--                jvImportService BATCH_TTL_HOURS).
--   expired_at   when it was expired: status becomes EXPIRED, its staged rows
--                (the uploaded data) are removed; the batch record and its
--                audit trail stay. COMMITTED batches never expire.
--
-- Rollback (manual): ALTER TABLE transaction_import_batches DROP INDEX
--   idx_tib_expiry, DROP COLUMN expired_at, DROP COLUMN expires_at;
-- Must run after phase5a_transaction_import_migration.sql.

SET @c = (SELECT COUNT(*) FROM information_schema.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'transaction_import_batches' AND COLUMN_NAME = 'expires_at');
SET @sql = IF(@c = 0, 'ALTER TABLE transaction_import_batches ADD COLUMN expires_at DATETIME NULL AFTER created_at', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c = (SELECT COUNT(*) FROM information_schema.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'transaction_import_batches' AND COLUMN_NAME = 'expired_at');
SET @sql = IF(@c = 0, 'ALTER TABLE transaction_import_batches ADD COLUMN expired_at DATETIME NULL AFTER committed_at', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c = (SELECT COUNT(*) FROM information_schema.STATISTICS
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'transaction_import_batches' AND INDEX_NAME = 'idx_tib_expiry');
SET @sql = IF(@c = 0, 'ALTER TABLE transaction_import_batches ADD INDEX idx_tib_expiry (status, expires_at)', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- previews staged before this migration get the same 24-hour window from their creation
UPDATE transaction_import_batches
   SET expires_at = created_at + INTERVAL 24 HOUR
 WHERE expires_at IS NULL AND status IN ('PREVIEWED', 'INVALID');
