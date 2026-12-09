// Test Case 1 Phase C1 - Journal Voucher list workspace (owner's reference
// image8, TEST CASE 1 p.31). Rendered by TransactionFormLayout only for JV
// (variant="jv-reference"); every other module keeps the shared list.
// Data: the JV list already loaded by TransactionFormLayout (GET /api/jv with
// the page's company) plus, for the selected row, JvRecordPanels' detail /
// posting-eligibility / audit reads.
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, Columns3, Download, Eye, Filter, MoreHorizontal, Pencil, Plus, Search } from "lucide-react";
import { JV_SLOGANS, JvCompanyPicker, JvKpiCards, JvPageHeader } from "./JvWorkspaceParts";
import { JvApprovalWorkflow, JvRecentActivity, JvRelatedTransactions, JvSelectedSummary, StatusBadge, useJvRecordInsight } from "./JvRecordPanels";
import { EMPTY_JV_FILTERS, JV_OPTIONAL_COLUMNS, JV_PAGE_SIZES, displayDate, filterChoices, hasActiveFilters, jvListCsv, money, pageOf, pageWindow } from "./jvWorkspace.mjs";

const COLUMNS_KEY = "astrea_jv_columns.v1";
function readHidden() {
  try {
    const v = JSON.parse(localStorage.getItem(COLUMNS_KEY) || "[]");
    return new Set(Array.isArray(v) ? v.filter((id) => JV_OPTIONAL_COLUMNS.some((c) => c.id === id)) : []);
  } catch {
    return new Set();
  }
}

function useDismiss(open, close, ref) {
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (e) => {
      if (ref.current && !ref.current.contains(e.target)) close();
    };
    const onKey = (e) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, close, ref]);
}

// Phase C2.4a: the row menu opens as a fixed-position popup anchored to its
// button (below it, or above it near the bottom of the window), so the
// table's own scroll region can no longer clip it on the last rows. It closes
// on scroll / resize (it would otherwise drift from its row).
function RowMenu({ row, canEdit, onView, onEdit }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState(null);
  const ref = useRef(null);
  const btnRef = useRef(null);
  useDismiss(open, () => setOpen(false), ref);
  useEffect(() => {
    if (!open) return undefined;
    const close = () => setOpen(false);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [open]);
  const editable = canEdit && String(row.status).toUpperCase() === "DRAFT";
  return (
    <div className="jv-menu" ref={ref}>
      <button
        type="button"
        ref={btnRef}
        className="jv-icon-btn"
        aria-label={`Actions for ${row.referenceNo}`}
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid="jv-row-menu"
        onClick={(e) => {
          e.stopPropagation();
          if (!open && btnRef.current) {
            const r = btnRef.current.getBoundingClientRect();
            const right = Math.max(window.innerWidth - r.right, 4);
            setPos(window.innerHeight - r.bottom >= 96 ? { top: r.bottom + 4, right } : { bottom: window.innerHeight - r.top + 4, right });
          }
          setOpen((v) => !v);
        }}
      >
        <MoreHorizontal aria-hidden="true" />
      </button>
      {open ? (
        <div className="jv-menu-pop jv-menu-pop-fixed" role="menu" style={pos ? { position: "fixed", top: pos.top ?? "auto", bottom: pos.bottom ?? "auto", right: pos.right } : undefined}>
          <button type="button" role="menuitem" data-testid="jv-row-view" onClick={(e) => { e.stopPropagation(); setOpen(false); onView(row); }}>
            <Eye aria-hidden="true" /> View
          </button>
          {editable ? (
            <button type="button" role="menuitem" data-testid="jv-row-edit" onClick={(e) => { e.stopPropagation(); setOpen(false); onEdit(row); }}>
              <Pencil aria-hidden="true" /> Edit
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export default function JvListWorkspace({
  rows,
  filteredRows,
  listState,
  onRetry,
  kpis,
  monthLabel,
  filters,
  onApplyFilters,
  branches,
  branchLabel,
  baseCurrencyCode,
  symbol,
  sortBy,
  sortDirection,
  onSort,
  canCreate,
  canEdit,
  canAudit,
  onAdd,
  onView,
  onEdit,
  onOpenJv,
  companyScope,
  onCompanyChange,
}) {
  const [draft, setDraft] = useState(filters);
  useEffect(() => setDraft(filters), [filters]);
  const [pageSize, setPageSize] = useState(10);
  const [page, setPage] = useState(1);
  const [selectedId, setSelectedId] = useState(null);
  const [hidden, setHidden] = useState(readHidden);
  const [columnsOpen, setColumnsOpen] = useState(false);
  const columnsRef = useRef(null);
  useDismiss(columnsOpen, () => setColumnsOpen(false), columnsRef);
  useEffect(() => {
    try {
      localStorage.setItem(COLUMNS_KEY, JSON.stringify([...hidden]));
    } catch {
      /* storage unavailable */
    }
  }, [hidden]);

  const choices = useMemo(() => filterChoices(rows, { baseCurrencyCode }), [rows, baseCurrencyCode]);
  const paged = pageOf(filteredRows, page, pageSize);
  useEffect(() => {
    if (paged.page !== page) setPage(paged.page);
  }, [paged.page, page]);
  // The selected voucher stays selected while it is in the filtered list;
  // otherwise the first row of the page is shown.
  const selected = filteredRows.find((r) => String(r.id) === String(selectedId)) || paged.items[0] || null;
  const insight = useJvRecordInsight({ id: selected?.id, companyId: companyScope?.companyId, canAudit });

  const show = (id) => !hidden.has(id);
  const colCount = 4 + JV_OPTIONAL_COLUMNS.filter((c) => show(c.id)).length;
  const set = (key) => (e) => setDraft((d) => ({ ...d, [key]: e.target.value }));
  const apply = (next) => {
    setPage(1);
    onApplyFilters(next);
  };
  const pickKpi = (id) => {
    const today = new Date();
    const ym = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}`;
    const last = new Date(today.getFullYear(), today.getMonth() + 1, 0).getDate();
    const next =
      id === "draft" ? { ...EMPTY_JV_FILTERS, status: "Draft" }
      : id === "posted" ? { ...EMPTY_JV_FILTERS, status: "Posted" }
      : id === "void" ? { ...EMPTY_JV_FILTERS, status: "Void" }
      : id === "month" ? { ...EMPTY_JV_FILTERS, status: "Posted", from: `${ym}-01`, to: `${ym}-${String(last).padStart(2, "0")}` }
      : { ...EMPTY_JV_FILTERS, unbalanced: "1" };
    apply(next);
  };
  const exportCsv = () => {
    const csv = jvListCsv(filteredRows, { branchLabel });
    const blob = new Blob([`﻿${csv}`], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `journal-vouchers-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const sortMark = (key) => (sortBy === key ? (sortDirection === "asc" ? " ↑" : " ↓") : "");
  const sortable = (key, label, className = "") => (
    <th className={className} aria-sort={sortBy === key ? (sortDirection === "asc" ? "ascending" : "descending") : "none"}>
      <button type="button" className="jv-th-sort" onClick={() => onSort(key)}>
        {label}
        {sortMark(key)}
      </button>
    </th>
  );

  return (
    <div className="jv-ws jv-ws-list" data-testid="jv-list-workspace">
      <JvPageHeader
        title="Journal Vouchers"
        description="View, search, and manage your journal entries."
        crumb="Journal Voucher"
        slogan={JV_SLOGANS.list}
        actions={
          <>
            <JvCompanyPicker scope={companyScope} onChange={onCompanyChange} />
            {canCreate ? (
              <button type="button" className="jv-btn jv-btn-primary jv-add" onClick={onAdd} data-testid="jv-add">
                <Plus aria-hidden="true" /> Add Journal Voucher
              </button>
            ) : null}
          </>
        }
      />

      <div className="jv-layout">
        <div className="jv-main">
          <JvKpiCards kpis={kpis} symbol={symbol} variant="list" onPick={pickKpi} monthLabel={monthLabel} />

          <section className="jv-card jv-filters" aria-label="Filters" data-testid="jv-filters">
            <div className="jv-card-head">
              <h2 className="jv-card-title">
                <Filter className="jv-filter-icon" aria-hidden="true" /> Filters
              </h2>
              <div className="jv-card-tools">
                <button type="button" className="jv-btn jv-btn-tool" onClick={exportCsv} disabled={!filteredRows.length} data-testid="jv-export">
                  <Download aria-hidden="true" /> Export CSV
                </button>
                <div className="jv-menu" ref={columnsRef}>
                  <button type="button" className="jv-btn jv-btn-tool" aria-haspopup="true" aria-expanded={columnsOpen} onClick={() => setColumnsOpen((v) => !v)} data-testid="jv-columns">
                    <Columns3 aria-hidden="true" /> Column Settings
                  </button>
                  {columnsOpen ? (
                    <div className="jv-menu-pop jv-columns-pop" role="group" aria-label="Visible columns">
                      {JV_OPTIONAL_COLUMNS.map((c) => (
                        <label key={c.id}>
                          <input
                            type="checkbox"
                            checked={show(c.id)}
                            onChange={() =>
                              setHidden((h) => {
                                const n = new Set(h);
                                if (n.has(c.id)) n.delete(c.id);
                                else n.add(c.id);
                                return n;
                              })
                            }
                          />
                          {c.label}
                        </label>
                      ))}
                    </div>
                  ) : null}
                </div>
              </div>
            </div>
            <form
              className="jv-filter-grid"
              onSubmit={(e) => {
                e.preventDefault();
                apply(draft);
              }}
            >
              <label className="jv-field jv-field-search">
                <span>Search</span>
                <span className="jv-input-icon">
                  <input type="search" value={draft.q} onChange={set("q")} placeholder="Search JV number, description..." data-testid="jv-f-search" />
                  <Search aria-hidden="true" />
                </span>
              </label>
              <label className="jv-field">
                <span>Status</span>
                <select value={draft.status} onChange={set("status")} data-testid="jv-f-status">
                  <option value="">All Status</option>
                  {choices.statuses.map((s) => (
                    <option key={s} value={s}>{s}</option>
                  ))}
                </select>
              </label>
              <label className="jv-field">
                <span>Branch</span>
                <select value={draft.branchId} onChange={set("branchId")} data-testid="jv-f-branch">
                  <option value="">All Branches</option>
                  {branches.map((b) => (
                    <option key={b.id} value={String(b.id)}>{b.name || b.code}</option>
                  ))}
                  <option value="none">No branch (company level)</option>
                </select>
              </label>
              <label className="jv-field">
                <span>Prepared For</span>
                <select value={draft.preparedFor} onChange={set("preparedFor")} data-testid="jv-f-prepared">
                  <option value="">All</option>
                  {choices.preparedFor.map((p) => (
                    <option key={p} value={p}>{p}</option>
                  ))}
                </select>
              </label>
              <div className="jv-field jv-field-range">
                <span id="jv-f-date-label">Posting Date</span>
                <span className="jv-range" role="group" aria-labelledby="jv-f-date-label">
                  <input type="date" value={draft.from} onChange={set("from")} aria-label="Posting date from" data-testid="jv-f-from" />
                  <span aria-hidden="true">-</span>
                  <input type="date" value={draft.to} onChange={set("to")} aria-label="Posting date to" data-testid="jv-f-to" />
                </span>
              </div>
              <label className="jv-field">
                <span>Currency</span>
                <select value={draft.currency} onChange={set("currency")} data-testid="jv-f-currency">
                  <option value="">All Currencies</option>
                  {choices.currencies.map((c) => (
                    <option key={c} value={c}>{c}</option>
                  ))}
                </select>
              </label>
              <div className="jv-field jv-field-amount">
                <span id="jv-f-amount-label">Amount Range (Total Debit)</span>
                <span className="jv-range" role="group" aria-labelledby="jv-f-amount-label">
                  <span className="jv-prefixed">
                    <i aria-hidden="true">{symbol}</i>
                    <input type="number" min="0" step="0.01" inputMode="decimal" value={draft.min} onChange={set("min")} placeholder="Min Amount" aria-label="Minimum total debit" data-testid="jv-f-min" />
                  </span>
                  <span aria-hidden="true">-</span>
                  <span className="jv-prefixed">
                    <i aria-hidden="true">{symbol}</i>
                    <input type="number" min="0" step="0.01" inputMode="decimal" value={draft.max} onChange={set("max")} placeholder="Max Amount" aria-label="Maximum total debit" data-testid="jv-f-max" />
                  </span>
                </span>
              </div>
              <div className="jv-filter-actions">
                {filters.unbalanced ? <span className="jv-chip">Unbalanced only</span> : null}
                <button
                  type="button"
                  className="jv-btn jv-btn-soft"
                  data-testid="jv-f-reset"
                  onClick={() => {
                    setDraft(EMPTY_JV_FILTERS);
                    apply(EMPTY_JV_FILTERS);
                  }}
                >
                  Reset
                </button>
                <button type="submit" className="jv-btn jv-btn-primary" data-testid="jv-f-apply">
                  Apply Filters
                </button>
              </div>
            </form>
          </section>

          <section className="jv-card jv-table-card" aria-label="Journal vouchers" data-testid="jv-table-card">
            <div className="jv-table-head">
              <span className="jv-count" role="status" data-testid="jv-count">
                {paged.total ? `Showing ${paged.from} - ${paged.to} of ${paged.total} record${paged.total === 1 ? "" : "s"}` : "No records"}
                {hasActiveFilters(filters) && rows.length !== filteredRows.length ? ` (filtered from ${rows.length})` : ""}
              </span>
              <div className="jv-pager">
                <label className="jv-page-size">
                  <select
                    value={pageSize}
                    onChange={(e) => {
                      setPageSize(Number(e.target.value));
                      setPage(1);
                    }}
                    aria-label="Rows per page"
                    data-testid="jv-page-size"
                  >
                    {JV_PAGE_SIZES.map((n) => (
                      <option key={n} value={n}>{n}</option>
                    ))}
                  </select>
                  <ChevronDown aria-hidden="true" />
                  <span>per page</span>
                </label>
                <nav className="jv-pages" aria-label="Pages">
                  <button type="button" className="jv-page" onClick={() => setPage(paged.page - 1)} disabled={paged.page <= 1} aria-label="Previous page">
                    <ChevronLeft aria-hidden="true" />
                  </button>
                  {pageWindow(paged.page, paged.pages).map((n) => (
                    <button key={n} type="button" className={`jv-page${n === paged.page ? " is-current" : ""}`} aria-current={n === paged.page ? "page" : undefined} onClick={() => setPage(n)}>
                      {n}
                    </button>
                  ))}
                  <button type="button" className="jv-page" onClick={() => setPage(paged.page + 1)} disabled={paged.page >= paged.pages} aria-label="Next page" data-testid="jv-next-page">
                    <ChevronRight aria-hidden="true" />
                  </button>
                </nav>
              </div>
            </div>
            <div className="jv-table-scroll" role="region" aria-label="Journal voucher table" tabIndex={0}>
              <table className="jv-table" data-testid="jv-table">
                <thead>
                  <tr>
                    {sortable("referenceNo", "JV Number", "jv-col-no")}
                    {show("date") ? sortable("date", "Posting Date", "jv-col-date") : null}
                    {show("branch") ? <th className="jv-col-branch">Branch</th> : null}
                    {show("description") ? <th className="jv-col-desc">Description</th> : null}
                    {show("debit") ? <th className="num jv-col-amt">Total Debit</th> : null}
                    {show("credit") ? <th className="num jv-col-amt">Total Credit</th> : null}
                    {sortable("status", "Status", "jv-col-status")}
                    {show("preparedFor") ? sortable("party", "Prepared For", "jv-col-party") : null}
                    <th className="center jv-col-actions">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {listState.status === "loading" && rows.length === 0 ? (
                    <tr>
                      <td colSpan={colCount} className="jv-empty" role="status">Loading journal vouchers...</td>
                    </tr>
                  ) : listState.status === "error" ? (
                    <tr>
                      <td colSpan={colCount} className="jv-empty" role="alert">
                        {listState.message}{" "}
                        <button type="button" className="jv-btn jv-btn-soft" onClick={onRetry}>Retry</button>
                      </td>
                    </tr>
                  ) : rows.length === 0 ? (
                    <tr>
                      <td colSpan={colCount} className="jv-empty">No journal vouchers yet.{canCreate ? " Use Add Journal Voucher to create one." : ""}</td>
                    </tr>
                  ) : filteredRows.length === 0 ? (
                    <tr>
                      <td colSpan={colCount} className="jv-empty">No journal vouchers match these filters.</td>
                    </tr>
                  ) : (
                    paged.items.map((row) => {
                      const isSel = selected && String(selected.id) === String(row.id);
                      return (
                        <tr
                          key={row.id}
                          className={isSel ? "is-selected" : ""}
                          aria-selected={isSel}
                          tabIndex={0}
                          data-testid="jv-row"
                          onClick={() => setSelectedId(row.id)}
                          onDoubleClick={() => onView(row)}
                          onKeyDown={(e) => {
                            if (e.target !== e.currentTarget) return;
                            if (e.key === "Enter") onView(row);
                            else if (e.key === " ") {
                              e.preventDefault();
                              setSelectedId(row.id);
                            }
                          }}
                        >
                          <td className="jv-td-no" title={row.referenceNo}>
                            <button
                              type="button"
                              className="jv-link"
                              onClick={(e) => {
                                e.stopPropagation();
                                onView(row);
                              }}
                            >
                              {row.referenceNo}
                            </button>
                          </td>
                          {show("date") ? <td>{displayDate(row.date)}</td> : null}
                          {show("branch") ? <td className="jv-td-branch" title={branchLabel(row.branchId) || ""}>{branchLabel(row.branchId) || "-"}</td> : null}
                          {show("description") ? <td className="jv-td-desc" title={row.description || ""}>{row.description || "-"}</td> : null}
                          {show("debit") ? <td className="num">{money(row.totalDebit, symbol)}</td> : null}
                          {show("credit") ? <td className="num">{money(row.totalCredit, symbol)}</td> : null}
                          <td>
                            <StatusBadge status={row.status} />
                          </td>
                          {show("preparedFor") ? <td className="jv-td-party" title={row.party || ""}>{row.party || "-"}</td> : null}
                          <td className="center jv-td-actions">
                            <RowMenu row={row} canEdit={canEdit} onView={onView} onEdit={onEdit} />
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </div>

        <aside className="jv-side" aria-label="Selected journal voucher">
          <JvSelectedSummary row={selected} detail={insight.detail} branchLabel={selected ? branchLabel(selected.branchId) : ""} symbol={symbol} />
          <JvApprovalWorkflow status={selected?.status} insight={selected ? insight : null} isNew={false} />
          <JvRecentActivity insight={selected ? insight : null} isNew={false} />
          <JvRelatedTransactions insight={selected ? insight : null} onOpen={onOpenJv} />
        </aside>
      </div>
    </div>
  );
}
