-- Phase 5A: Transaction Upload / Import framework - Journal Vouchers first.
--
-- ADDITIVE ONLY: three new tables and one permission catalog row with
-- explicit NOT-granted rows. No existing table, column, index or row is
-- changed. Idempotent: CREATE TABLE IF NOT EXISTS / INSERT IGNORE throughout -
-- a second run creates nothing, inserts nothing and never changes a grant.
--
-- Tables (document_type makes them reusable by later importers; only 'JV'
-- exists in Phase 5A):
--   transaction_import_batches    one uploaded + previewed file, pinned to ONE
--                                 company + branch and to the uploading user
--                                 (the maker). status PREVIEWED -> COMMITTED
--                                 exactly once (row lock + conditional update).
--   transaction_import_rows       the parsed file rows; commit re-validates
--                                 these against live data - the client never
--                                 sends row data at commit.
--   transaction_import_documents  provenance: which Draft document each batch
--                                 created. UNIQUE (batch, voucher) and UNIQUE
--                                 (document) are a database backstop against a
--                                 batch creating a voucher twice.
-- Imported JVs are ordinary Draft JVs (source_module stays NULL - a non-NULL
-- source_module marks a SYSTEM-generated journal, which cannot be voided or
-- reversed); the link to the batch lives here instead. No foreign key to
-- companies / jv_headers: like import_batches, the batch outlives a Draft the
-- maker later deletes, and fixtures delete their companies freely.
--
-- Permission TRANSACTIONS.IMPORT / CREATE: required IN ADDITION to the
-- module's own CREATE permission (TRANSACTIONS.JV / CREATE). Importing never
-- includes posting authority. Granted to NO role here: every existing role
-- except SUPER_ADMIN (hardcoded bypass) gets an explicit granted = 0 row, and
-- every permission template an explicit granted = 0 item, because older
-- blanket statements would otherwise pick it up if they were ever run again:
--   user_access_control_migration.sql  ADMIN: every non-ADMIN.* permission;
--                                      ACCOUNTANT: every TRANSACTIONS.%
--   scripts/seedPermissionTemplates.js  "Full Admin", "Limited Admin",
--                                      "Senior Accountant" match it by prefix
-- With the rows present, those INSERT IGNOREs leave them untouched. Grant it
-- deliberately per user (user override) or per role in the role editor.
-- Must run AFTER user_access_control_migration.sql and the permission
-- templates migration.
--
-- Rollback (manual, only if Phase 5A is withdrawn; imported JVs stay as
-- ordinary Drafts):
--   DELETE FROM permission_template_items WHERE permission_id IN (SELECT id FROM permissions WHERE module_key = 'TRANSACTIONS.IMPORT');
--   DELETE FROM user_permissions WHERE permission_id IN (SELECT id FROM permissions WHERE module_key = 'TRANSACTIONS.IMPORT');
--   DELETE FROM role_permissions WHERE permission_id IN (SELECT id FROM permissions WHERE module_key = 'TRANSACTIONS.IMPORT');
--   DELETE FROM permissions WHERE module_key = 'TRANSACTIONS.IMPORT';
--   DROP TABLE transaction_import_documents; DROP TABLE transaction_import_rows; DROP TABLE transaction_import_batches;

CREATE TABLE IF NOT EXISTS transaction_import_batches (
  id INT AUTO_INCREMENT PRIMARY KEY,
  company_id INT NOT NULL,
  branch_id INT NULL,
  document_type VARCHAR(20) NOT NULL,
  template_version VARCHAR(10) NOT NULL,
  file_name VARCHAR(255) NULL,
  file_sha256 CHAR(64) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'PREVIEWED',
  total_rows INT NOT NULL DEFAULT 0,
  total_documents INT NOT NULL DEFAULT 0,
  valid_documents INT NOT NULL DEFAULT 0,
  invalid_documents INT NOT NULL DEFAULT 0,
  total_debit DECIMAL(18,2) NOT NULL DEFAULT 0,
  total_credit DECIMAL(18,2) NOT NULL DEFAULT 0,
  created_count INT NOT NULL DEFAULT 0,
  created_by INT NOT NULL,
  created_by_username VARCHAR(100) NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  committed_by INT NULL,
  committed_at TIMESTAMP NULL,
  INDEX idx_tib_company_type (company_id, document_type, created_at),
  INDEX idx_tib_creator (created_by, status)
);

CREATE TABLE IF NOT EXISTS transaction_import_rows (
  id INT AUTO_INCREMENT PRIMARY KEY,
  batch_id INT NOT NULL,
  row_num INT NOT NULL,
  document_key VARCHAR(100) NULL,
  raw_data JSON NOT NULL,
  errors JSON NULL,
  CONSTRAINT fk_tir_batch FOREIGN KEY (batch_id) REFERENCES transaction_import_batches(id) ON DELETE CASCADE,
  UNIQUE KEY uq_tir_batch_row (batch_id, row_num)
);

CREATE TABLE IF NOT EXISTS transaction_import_documents (
  id INT AUTO_INCREMENT PRIMARY KEY,
  batch_id INT NOT NULL,
  document_type VARCHAR(20) NOT NULL,
  document_id INT NOT NULL,
  voucher_no VARCHAR(100) NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_tid_batch FOREIGN KEY (batch_id) REFERENCES transaction_import_batches(id) ON DELETE CASCADE,
  UNIQUE KEY uq_tid_document (document_type, document_id),
  UNIQUE KEY uq_tid_batch_voucher (batch_id, voucher_no)
);

INSERT IGNORE INTO permissions (module_key, action, label, description) VALUES
  ('TRANSACTIONS.IMPORT', 'CREATE', 'Import transactions (creates Drafts only)',
   'Upload a file of transactions that are saved as Draft documents for another user to post. Also requires the module''s own Create permission. Never includes posting.');

INSERT IGNORE INTO role_permissions (role_id, permission_id, granted)
SELECT r.id, p.id, 0
FROM roles r
JOIN permissions p ON p.module_key = 'TRANSACTIONS.IMPORT' AND p.action = 'CREATE'
WHERE r.code <> 'SUPER_ADMIN';

INSERT IGNORE INTO permission_template_items (template_id, permission_id, granted)
SELECT t.id, p.id, 0
FROM permission_templates t
JOIN permissions p ON p.module_key = 'TRANSACTIONS.IMPORT' AND p.action = 'CREATE';
