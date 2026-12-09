// Test Case 1 Phase C1 - Journal Voucher entry workspace (owner's reference
// image7, TEST CASE 1 p.30). Rendered by TransactionFormLayout only for JV
// (variant="jv-reference"). Layout only: every field is bound to the shared
// form's own state and handlers, the journal lines are the shared
// AccountingEntriesGrid element built by TransactionFormLayout, and saving,
// posting, voiding, reversing, deleting and printing call the same handlers
// as every other module (the server re-checks each one).
import { Ban, Building2, CalendarDays, Check, CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, FileText, Info, ListOrdered, Pencil, Plus, Printer, Repeat, RotateCcw, Save, Trash2, UserRound, X } from "lucide-react";
import { JV_SLOGANS, JvKpiCards, JvPageHeader } from "./JvWorkspaceParts";
import { JvApprovalWorkflow, JvRecentActivity, JvVoucherSummary, useJvRecordInsight } from "./JvRecordPanels";
import { displayDate, money } from "./jvWorkspace.mjs";

function Field({ label, htmlFor, wide = false, children }) {
  return (
    <div className={`jv-field${wide ? " jv-field-wide" : ""}`}>
      {htmlFor ? <label htmlFor={htmlFor}>{label}</label> : <span>{label}</span>}
      {children}
    </div>
  );
}
function ReadValue({ children, testid }) {
  return (
    <output className="jv-read" data-testid={testid}>
      {children === "" || children == null ? "-" : children}
    </output>
  );
}

export default function JvEntryWorkspace({
  formMode,
  isNew,
  kpis,
  symbol,
  monthLabel,
  companyName,
  companyId,
  canAudit,
  refreshKey,
  form,
  updateForm,
  branchField,
  partyOptions,
  onPartyChange,
  currency,
  entriesGrid,
  onAddLine,
  totals,
  balanceAssistMessage,
  error,
  errorBoxRef,
  postingNotice,
  reversedNotice,
  signedInUser,
  actions,
}) {
  const edit = formMode === "edit";
  const insight = useJvRecordInsight({ id: isNew ? null : actions.recordId, companyId, canAudit, refreshKey });
  const currencyOption = currency.options.find((c) => String(c.id) === String(currency.selectedId));
  const isBase = !currencyOption || String(currency.selectedId) === String(currency.baseCurrency?.id || "");
  const currencyLabel = currencyOption ? `${currencyOption.currencyCode}${isBase ? " (Base)" : ""}` : "-";
  const rate = Number(currency.snapshot?.exchangeRate || 0);
  const balanced = !!totals?.balanced;
  const descLength = String(form.description || "").length;
  const title = isNew ? "New Journal Voucher" : edit ? "Edit Journal Voucher" : "Journal Voucher";

  return (
    <div className={`jv-ws jv-ws-entry${edit ? " is-editing" : " is-viewing"}`} data-testid="jv-entry-workspace">
      <JvPageHeader
        title={title}
        description={isNew ? "Create, post and manage journal entries." : `${form.referenceNo || "Journal voucher"} · ${form.status || "Draft"}`}
        crumb="Journal Voucher"
        onBack={actions.onBack}
        slogan={JV_SLOGANS.entry}
      />

      <JvKpiCards kpis={kpis} symbol={symbol} variant="entry" monthLabel={monthLabel} />

      {postingNotice ? (
        <div className="jv-notice" role="status" data-testid="posting-notice">
          {postingNotice}
        </div>
      ) : null}
      {reversedNotice ? (
        <div className="jv-notice jv-notice-warn" role="status">
          {reversedNotice}
        </div>
      ) : null}

      <div className="jv-layout">
        <div className="jv-main">
          <section className="jv-card jv-info" aria-label="Journal Information" data-testid="jv-info">
            <h2 className="jv-card-title">
              <FileText className="jv-card-icon" aria-hidden="true" /> Journal Information
            </h2>
            <div className="jv-info-grid">
              <Field label="JV Number" htmlFor={edit ? "jv-number" : undefined}>
                {edit ? (
                  <input id="jv-number" type="text" value={form.referenceNo} onChange={(e) => updateForm("referenceNo", e.target.value)} placeholder="JV-000001" required data-testid="jv-number" />
                ) : (
                  <ReadValue testid="jv-number">{form.referenceNo}</ReadValue>
                )}
              </Field>
              <Field label="Posting Date" htmlFor={edit ? "jv-date" : undefined}>
                {edit ? (
                  <span className="jv-input-lead">
                    <CalendarDays aria-hidden="true" />
                    <input id="jv-date" type="date" value={form.date} onChange={(e) => updateForm("date", e.target.value)} required data-testid="jv-date" />
                  </span>
                ) : (
                  <ReadValue>{displayDate(form.date)}</ReadValue>
                )}
              </Field>
              <Field label="Transaction Type">
                <span className="jv-fake-select" aria-readonly="true">Journal Voucher</span>
              </Field>
              <Field label="Currency" htmlFor={edit && currency.eligible ? "jv-currency" : undefined}>
                {edit && currency.eligible ? (
                  <span className="jv-select">
                    <select id="jv-currency" value={currency.selectedId} onChange={(e) => currency.onChange(e.target.value)} disabled={currency.snapshot?.rateLocked} data-testid="jv-currency">
                      {currency.options.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.currencyCode}
                          {c.isBaseCurrency ? " (Base)" : ` - ${c.currencyName}`}
                        </option>
                      ))}
                    </select>
                    <ChevronDown aria-hidden="true" />
                  </span>
                ) : (
                  <ReadValue>{currencyLabel}{!isBase && rate ? ` @ ${rate.toFixed(6)}` : ""}</ReadValue>
                )}
              </Field>

              <Field label="Branch" htmlFor={edit && branchField.mode === "choose" ? "jv-branch" : undefined} wide>
                {edit && branchField.mode === "choose" ? (
                  <span className="jv-select jv-input-lead">
                    <Building2 aria-hidden="true" />
                    <select id="jv-branch" value={branchField.value} onChange={(e) => branchField.onChange(e.target.value)} data-testid="jv-branch">
                      <option value="">Select branch...</option>
                      {branchField.options.map((b) => (
                        <option key={b.id} value={String(b.id)}>{b.name || b.code}</option>
                      ))}
                    </select>
                    <ChevronDown aria-hidden="true" />
                  </span>
                ) : (
                  <span className="jv-fake-select jv-input-lead" data-testid="jv-branch-read">
                    <Building2 aria-hidden="true" />
                    {branchField.label || (branchField.mode === "none" ? "Company level (no branch)" : "-")}
                  </span>
                )}
              </Field>
              <Field label="Reference Number" htmlFor={edit ? "jv-reference" : undefined}>
                {edit ? (
                  <input id="jv-reference" type="text" value={form.supportingReference || ""} onChange={(e) => updateForm("supportingReference", e.target.value)} placeholder="Optional supporting reference" data-testid="jv-reference" />
                ) : (
                  <ReadValue>{form.supportingReference}</ReadValue>
                )}
              </Field>
              <Field label="Prepared For" htmlFor={edit ? "jv-prepared-for" : undefined}>
                {edit ? (
                  <span className="jv-input-lead">
                    <UserRound aria-hidden="true" />
                    <input
                      id="jv-prepared-for"
                      type="text"
                      list="jv-party-list"
                      value={form.party}
                      onChange={(e) => onPartyChange(e.target.value)}
                      placeholder="Select prepared for"
                      required
                      data-testid="jv-prepared-for"
                    />
                    <datalist id="jv-party-list">
                      {partyOptions.map((p) => (
                        <option key={p.id} value={p.name}>
                          {p.code} - {p.type}
                        </option>
                      ))}
                    </datalist>
                  </span>
                ) : (
                  <ReadValue>{form.party}</ReadValue>
                )}
              </Field>
            </div>
            {companyName ? (
              <p className="jv-company-note" data-testid="jv-company-note">
                Company: <strong>{companyName}</strong>
              </p>
            ) : null}
            {edit && currency.eligible && !isBase ? <div className="jv-rate">{currency.summary}</div> : null}
          </section>

          <section className="jv-card jv-memo" aria-label="Description / Memo">
            <h2 className="jv-card-title">
              <FileText className="jv-card-icon" aria-hidden="true" />
              {edit ? <label htmlFor="jv-description">Description / Memo</label> : "Description / Memo"}
            </h2>
            {edit ? (
              <textarea id="jv-description" value={form.description} onChange={(e) => updateForm("description", e.target.value)} rows={2} placeholder="Enter transaction details" data-testid="jv-description" />
            ) : (
              <p className="jv-memo-read" id="jv-description">{form.description || "-"}</p>
            )}
            <span className="jv-memo-count" aria-live="polite">{descLength} character{descLength === 1 ? "" : "s"}</span>
          </section>

          <section className="jv-card jv-lines" aria-label="Journal Entries" data-testid="jv-lines">
            <h2 className="jv-card-title">
              <ListOrdered className="jv-card-icon" aria-hidden="true" /> Journal Entries
            </h2>
            <div className="jv-lines-scroll">
              <table className="transaction-table jv-lines-table">{entriesGrid}</table>
            </div>
            <div className="jv-lines-foot">
              {edit ? (
                <button type="button" className="jv-btn jv-btn-soft jv-add-line" onClick={onAddLine} data-testid="jv-add-line">
                  <Plus aria-hidden="true" /> Add Line
                </button>
              ) : (
                <span />
              )}
              <div className="jv-totals">
                <div className="jv-total">
                  <span>Total Debit</span>
                  <strong data-testid="jv-total-debit">{money(totals?.totalDebit, symbol)}</strong>
                </div>
                <div className="jv-total">
                  <span>Total Credit</span>
                  <strong data-testid="jv-total-credit">{money(totals?.totalCredit, symbol)}</strong>
                </div>
                <div className={`jv-balance ${balanced ? "is-balanced" : "is-unbalanced"}`} role="status" data-testid="jv-balance">
                  <span className="jv-balance-mark" aria-hidden="true">{balanced ? <Check /> : <X />}</span>
                  <strong>{balanced ? "Balanced" : "Not balanced"}</strong>
                  {!balanced ? <small>Difference {money((Number(totals?.totalDebit) || 0) - (Number(totals?.totalCredit) || 0), symbol)}</small> : null}
                </div>
              </div>
            </div>
            {edit && balanceAssistMessage ? (
              <div className="transaction-balance-assist" role="status">
                ℹ {balanceAssistMessage}
              </div>
            ) : null}
            {error ? (
              <div className="transaction-error-box" role="alert" ref={errorBoxRef}>
                {error}
              </div>
            ) : null}
          </section>
        </div>

        <aside className="jv-side" aria-label="Voucher summary and workflow">
          <JvVoucherSummary totals={totals} symbol={symbol} />
          <JvApprovalWorkflow status={form.status} insight={isNew ? null : insight} isNew={isNew} signedInUser={signedInUser} />
          <JvRecentActivity insight={isNew ? null : insight} isNew={isNew} />
        </aside>
      </div>

      <div className="jv-actionbar no-print" data-testid="jv-actionbar">
        <div className="jv-actionbar-group">
          <button type="button" className="jv-btn jv-btn-outline jv-cancel" onClick={actions.onBack} data-testid="jv-back">
            {edit ? "Cancel" : "Back to List"}
          </button>
          {!edit && !isNew ? (
            <>
              <button type="button" className="jv-btn jv-btn-outline" onClick={actions.onPrevious} disabled={!actions.hasPrevious} aria-label="Previous voucher">
                <ChevronLeft aria-hidden="true" /> Previous
              </button>
              <button type="button" className="jv-btn jv-btn-outline" onClick={actions.onNext} disabled={!actions.hasNext} aria-label="Next voucher">
                Next <ChevronRight aria-hidden="true" />
              </button>
            </>
          ) : null}
        </div>
        <div className="jv-actionbar-group">
          {!edit && actions.show.edit ? (
            <button type="button" className="jv-btn jv-btn-outline" onClick={actions.onEdit} data-testid="jv-edit">
              <Pencil aria-hidden="true" /> Edit
            </button>
          ) : null}
          {!edit && actions.show.delete ? (
            <button type="button" className="jv-btn jv-btn-danger" onClick={actions.onDelete} disabled={actions.deleting} data-testid="jv-delete">
              <Trash2 aria-hidden="true" /> {actions.deleting ? "Deleting..." : "Delete"}
            </button>
          ) : null}
          {!edit && actions.show.void ? (
            <button type="button" className="jv-btn jv-btn-danger" onClick={actions.onVoid} disabled={actions.deleting} data-testid="jv-void">
              <Ban aria-hidden="true" /> Void
            </button>
          ) : null}
          {!edit && actions.show.reverse ? (
            <button type="button" className="jv-btn jv-btn-danger" onClick={actions.onReverse} disabled={actions.deleting} data-testid="jv-reverse">
              <RotateCcw aria-hidden="true" /> Reverse
            </button>
          ) : null}
          {!edit && actions.show.print ? (
            <button type="button" className="jv-btn jv-btn-outline" onClick={actions.onPrint} data-testid="jv-print">
              <Printer aria-hidden="true" /> Print
            </button>
          ) : null}
          {!edit && actions.show.recurring ? (
            <button type="button" className="jv-btn jv-btn-outline" onClick={actions.onRecurring}>
              <Repeat aria-hidden="true" /> Make Recurring
            </button>
          ) : null}
          {edit ? (
            <button type="button" className="jv-btn jv-btn-save" onClick={actions.onSaveDraft} disabled={actions.saving} data-testid="jv-save-draft">
              <Save aria-hidden="true" /> {actions.saving ? "Saving..." : "Save Draft"}
            </button>
          ) : null}
          {edit && actions.show.post ? (
            <button type="button" className="jv-btn jv-btn-post" onClick={actions.onPost} disabled={actions.saving} data-testid="jv-post">
              <CheckCircle2 aria-hidden="true" /> {actions.saving ? "Saving..." : "Post Transaction"}
            </button>
          ) : null}
          {edit && !actions.show.post ? (
            <span className="jv-post-hint" data-testid="jv-post-hint">
              <Info aria-hidden="true" /> Saved drafts are posted by another authorized user
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}
