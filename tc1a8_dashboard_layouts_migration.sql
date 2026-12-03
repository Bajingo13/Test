-- Test Case 1 - Dashboard Phase A8 (DB-14): server-side named dashboard
-- layouts, per user AND per company.
--
-- Additive only: one new table. No existing table is altered and no
-- existing row is read or written. Idempotent (CREATE TABLE IF NOT EXISTS),
-- safe to re-run.
--
-- Ownership: every row belongs to exactly one user for exactly one company.
-- The API (services/dashboardLayoutService.js) reads and writes only rows of
-- the signed-in user for a company that user may access (user_companies, or
-- Super Admin) - never another user's layouts. Rows of a company the user
-- later loses access to stay, unreachable.
--
-- layout_json holds only a canonical {"version":3,"widgets":[{"id","span"}]}
-- object rebuilt by the server from the widget catalog
-- (lib/dashboardWidgetCatalog.js); it carries no figures and grants nothing -
-- every dashboard section stays gated by its own permission.
--
-- Defaults: at most one default per user + company is enforced here
-- (default_key is NULL unless is_default, and a UNIQUE index ignores NULLs -
-- the same pattern as currencies.base_currency_flag). "Exactly one default
-- once layouts exist" is enforced by the API inside one transaction per
-- change (first layout = default; deleting the default promotes another).
--
-- version: optimistic lock - every update must name the version it read.
--
-- ON DELETE CASCADE: these are personal preference records only; they go
-- with their user or company (neither is hard-deleted by the application).
--
-- Rollback (NON-destructive, preferred): revert the application code - the
-- dashboard falls back to the browser-stored layout and the table is simply
-- unused. Saved layouts are preserved.
-- Destructive rollback (separately authorized only): DROP TABLE
-- dashboard_layouts, delete its schema_migrations row, and remove it from
-- scripts/migrationOrder.js - in that order of thought, since a ledger row
-- left behind would stop a later re-deploy from recreating the table.

CREATE TABLE IF NOT EXISTS dashboard_layouts (
  id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id INT NOT NULL,
  company_id INT NOT NULL,
  name VARCHAR(60) NOT NULL,
  layout_json JSON NOT NULL,
  is_default TINYINT(1) NOT NULL DEFAULT 0,
  default_key TINYINT(1) GENERATED ALWAYS AS (IF(is_default = 1, 1, NULL)) STORED,
  version INT NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_dashboard_layout_name (user_id, company_id, name),
  UNIQUE KEY uq_dashboard_layout_default (user_id, company_id, default_key),
  KEY idx_dashboard_layout_owner (user_id, company_id, updated_at),
  KEY idx_dashboard_layout_company (company_id),
  CONSTRAINT chk_dashboard_layout_json CHECK (JSON_TYPE(layout_json) = 'OBJECT'),
  CONSTRAINT chk_dashboard_layout_flag CHECK (is_default IN (0, 1)),
  CONSTRAINT chk_dashboard_layout_version CHECK (version >= 1),
  CONSTRAINT chk_dashboard_layout_name CHECK (CHAR_LENGTH(name) BETWEEN 1 AND 60),
  CONSTRAINT fk_dashboard_layout_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_dashboard_layout_company FOREIGN KEY (company_id) REFERENCES companies(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

-- Verification after applying (manual, not part of the idempotent body):
-- SHOW CREATE TABLE dashboard_layouts;
-- SELECT COUNT(*) FROM dashboard_layouts;   -- 0 on a fresh apply
