// Test Case 1 Phase C1 - parts shared by the Journal Voucher list and entry
// workspaces: page header (breadcrumb, title, decorative art), KPI cards and
// the company picker (only shown to users with access to several companies).
import { AlertTriangle, BarChart3, Ban, Building2, CheckCircle2, ChevronLeft, ChevronRight, FileText, Home } from "lucide-react";
import { compactMoney } from "./jvWorkspace.mjs";
import "./JvWorkspace.css";

// Phase C2.4a: the references' banner slogans, restored as decorative text on
// the art (aria-hidden - not system information). Only wording that makes no
// claim about the product is used; the entry reference's "AstreaBlue ERP /
// Your Growth Partner" tag is left out (this product is not an ERP).
export const JV_SLOGANS = Object.freeze({
  list: Object.freeze(["Accurate Records", "Stronger Decisions"]),
  entry: Object.freeze(["Turning Numbers", "Into Brighter Opportunities"]),
});

// Decorative mountain art (the references' header banner).
function HeaderArt() {
  return (
    <svg className="jv-header-art" viewBox="0 0 440 76" preserveAspectRatio="xMaxYMid slice" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id="jvArtSky" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="var(--jv-art-sky-0)" />
          <stop offset="1" stopColor="var(--jv-art-sky-1)" />
        </linearGradient>
        <linearGradient id="jvArtPeak" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="var(--jv-art-peak-0)" />
          <stop offset="1" stopColor="var(--jv-art-peak-1)" />
        </linearGradient>
      </defs>
      <rect width="440" height="76" fill="url(#jvArtSky)" />
      <path d="M150 76 L238 18 L262 34 L300 8 L346 40 L372 26 L440 62 L440 76 Z" fill="url(#jvArtPeak)" opacity="0.92" />
      <path d="M238 18 L250 30 L244 29 L238 36 L232 28 Z M300 8 L314 22 L306 21 L300 28 L293 19 Z" fill="var(--jv-art-snow)" opacity="0.9" />
      <path d="M90 76 L190 44 L236 60 L290 40 L360 66 L440 54 L440 76 Z" fill="var(--jv-art-ridge)" opacity="0.85" />
    </svg>
  );
}

// onBack (entry only): the same handler as the action bar's Cancel / Back to
// List button - returns to the JV list; slogan: one of JV_SLOGANS.
export function JvPageHeader({ title, description, crumb, actions = null, onBack = null, slogan = null }) {
  return (
    <header className="jv-header" data-testid="jv-header">
      <div className="jv-crumb-row">
        {onBack ? (
          <button type="button" className="jv-header-back" onClick={onBack} aria-label="Back to journal voucher list" title="Back to journal voucher list" data-testid="jv-header-back">
            <ChevronLeft aria-hidden="true" />
          </button>
        ) : null}
        <nav className="jv-crumbs" aria-label="Breadcrumb">
          <Home className="jv-crumb-home" aria-hidden="true" />
          <span>Accounting</span>
          <ChevronRight className="jv-crumb-sep" aria-hidden="true" />
          <span aria-current="page">{crumb}</span>
        </nav>
      </div>
      <div className="jv-header-main">
        <span className="jv-header-tile" aria-hidden="true">
          <FileText />
        </span>
        <div className="jv-header-text">
          <h1 className="jv-title">{title}</h1>
          <p className="jv-subtitle">{description}</p>
        </div>
        {actions ? <div className="jv-header-actions">{actions}</div> : null}
        <HeaderArt />
        {slogan?.length ? (
          <p className="jv-header-slogan" aria-hidden="true" data-testid="jv-header-slogan">
            {slogan.map((line) => <span key={line}>{line}</span>)}
          </p>
        ) : null}
      </div>
    </header>
  );
}

// variant "list": five cards (Draft, Posted, This Month, Unbalanced, Void);
// "entry": four (no Void). onPick (list only) applies the matching filter.
export function JvKpiCards({ kpis, symbol = "₱", variant = "list", onPick = null, monthLabel = "" }) {
  const cards = [
    { id: "draft", label: "Draft JVs", value: kpis.draft.toLocaleString("en-PH"), icon: FileText, tone: "blue" },
    { id: "posted", label: "Posted JVs", value: kpis.posted.toLocaleString("en-PH"), icon: CheckCircle2, tone: "green" },
    {
      id: "month",
      label: variant === "list" ? "This Month Total" : "This Month",
      value: compactMoney(kpis.monthTotal, symbol),
      icon: BarChart3,
      tone: "indigo",
      title: `Total debit of the ${kpis.monthCount} JV(s) posted in ${monthLabel || "the current month"} (base currency)`,
    },
    { id: "unbalanced", label: "Unbalanced Entries", value: kpis.unbalanced.toLocaleString("en-PH"), icon: AlertTriangle, tone: "red" },
  ];
  if (variant === "list") cards.splice(1, 0, { id: "void", label: "Void JVs", value: kpis.voided.toLocaleString("en-PH"), icon: Ban, tone: "amber" });
  return (
    <div className={`jv-kpis jv-kpis-${variant}`} data-testid="jv-kpis">
      {cards.map((c) => {
        const Icon = c.icon;
        const body = (
          <>
            <span className="jv-kpi-icon" aria-hidden="true">
              <Icon />
            </span>
            <span className="jv-kpi-text">
              <span className="jv-kpi-label">{c.label}</span>
              <strong className="jv-kpi-value" data-testid={`jv-kpi-${c.id}`}>{c.value}</strong>
            </span>
            {onPick ? <ChevronRight className="jv-kpi-chevron" aria-hidden="true" /> : null}
          </>
        );
        return onPick ? (
          <button key={c.id} type="button" className={`jv-kpi jv-kpi-${c.tone}`} title={c.title || `Show ${c.label.toLowerCase()}`} onClick={() => onPick(c.id)}>
            {body}
          </button>
        ) : (
          <div key={c.id} className={`jv-kpi jv-kpi-${c.tone}`} title={c.title}>
            {body}
          </div>
        );
      })}
    </div>
  );
}

export function JvCompanyPicker({ scope, disabled = false, onChange }) {
  if (!scope || scope.companies.length < 2) return null;
  return (
    <label className="jv-company" data-testid="jv-company">
      <Building2 aria-hidden="true" />
      <span className="jv-sr">Company</span>
      <select value={scope.companyId} onChange={(e) => onChange(e.target.value)} disabled={disabled} aria-label="Company">
        {scope.companies.map((c) => (
          <option key={c.id} value={String(c.id)}>
            {c.name}
          </option>
        ))}
      </select>
    </label>
  );
}
