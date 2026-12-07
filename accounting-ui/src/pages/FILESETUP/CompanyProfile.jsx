import { useEffect, useRef, useState } from "react";
import { authHeaders, handleAuthError } from "../../utils/authSession";
import usePermissions from "../../hooks/usePermissions";
import PermissionStatus from "./PermissionStatus";
import CompanyBranchesPanel from "./CompanyBranchesPanel";
import AutoResizeTextarea from "../../components/AutoResizeTextarea";
import "./GroupCodes.css";
// Phase C2.2c: the company the profile belongs to (multi-company users pick it).
import useTransactionCompanyScope from "../TRANSACTIONS/useTransactionCompanyScope";
import TransactionCompanyPicker from "../TRANSACTIONS/TransactionCompanyPicker";

const API_BASE = import.meta.env.VITE_API_URL || "";

export default function CompanyProfile() {
  const { can, loading: permsLoading, status: permStatus, error: permError, refetch: refetchPermissions } = usePermissions();
  const canView = can("FILESETUP.COMPANY_SETUP", "VIEW"); // Phase C2.2b: true only once permissions are known
  const canConfigure = can("FILESETUP.COMPANY_SETUP", "CONFIGURE");
  const [form, setForm] = useState({
    payorName: "",
    payorTin: "",
    payorAddress: "",
    payorZip: "",
    telephone: "",
    email: "",
    vatRegistered: true,
    branchCode: "",
    logoUrl: "",
    birPermitNo: "",
    atpDate: "",
    approvedSerialFrom: "",
    approvedSerialTo: "",
  });
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  // Optional ?companyId= (Company Management opens a specific company; a user with
  // several companies can name one). The API checks the caller's access to it.
  const urlCompanyId = new URLSearchParams(window.location.search).get("companyId") || "";
  // Phase C2.2c: without ?companyId= the page works in the company chosen the
  // same way as the transaction pages (header company -> remembered -> first
  // allowed; a selector for users with several companies). A multi-company user
  // used to send no company and got two blocking "companyId is required" alerts.
  const scope = useTransactionCompanyScope(canView && !urlCompanyId, { storageKey: "astrea_fs_company" });
  const companyId = urlCompanyId || scope.companyId || "";
  const [loadError, setLoadError] = useState("");
  const [loadedFor, setLoadedFor] = useState("");
  const savedFormRef = useRef("");
  const currentCompanyRef = useRef("");

  useEffect(() => {
    currentCompanyRef.current = companyId;
    if (canView && companyId) loadProfile(companyId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canView, companyId]);

  // a switch with unsaved changes asks first (the profile edited belongs to the current company)
  function chooseCompany(id) {
    if (savedFormRef.current && JSON.stringify(form) !== savedFormRef.current && !window.confirm("Discard your unsaved changes to this company's profile?")) return;
    scope.choose(id);
  }

  async function loadProfile(forCompany) {
    try {
      setLoading(true);
      setLoadError("");

      const res = await fetch(`${API_BASE}/api/company-profile?companyId=${encodeURIComponent(forCompany)}`, {
        credentials: "include",
        headers: authHeaders(),
      });
      const data = await res.json().catch(() => ({}));
      if (currentCompanyRef.current !== forCompany) return; // a reply for a previous company is dropped

      if (!res.ok) {
        if (handleAuthError(res.status)) return;
        if (res.status === 403) return; // the page shows its no-permission message
        setLoadError(data.message || "Failed to load company profile.");
        return;
      }

      const next = {
        payorName: data.payorName || "",
        payorTin: data.payorTin || "",
        payorAddress: data.payorAddress || "",
        payorZip: data.payorZip || "",
        telephone: data.telephone || "",
        email: data.email || "",
        vatRegistered: data.vatRegistered != null ? !!data.vatRegistered : true,
        branchCode: data.branchCode || "",
        logoUrl: data.logoUrl || "",
        birPermitNo: data.birPermitNo || "",
        atpDate: data.atpDate ? String(data.atpDate).slice(0, 10) : "",
        approvedSerialFrom: data.approvedSerialFrom || "",
        approvedSerialTo: data.approvedSerialTo || "",
      };
      setForm(next);
      savedFormRef.current = JSON.stringify(next);
      setLoadedFor(forCompany);
    } catch (err) {
      console.error("LOAD COMPANY PROFILE ERROR:", err);
      if (currentCompanyRef.current === forCompany) setLoadError("Unable to connect to the server.");
    } finally {
      if (currentCompanyRef.current === forCompany) setLoading(false);
    }
  }

  function updateField(key, value) {
    setForm((prev) => ({ ...prev, [key]: value }));
  }

  async function handleSave() {
    if (!form.payorName.trim() || !form.payorTin.trim()) {
      alert("Company Name and TIN are required.");
      return;
    }

    try {
      setSaving(true);

      const res = await fetch(`${API_BASE}/api/company-profile`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", ...authHeaders() },
        credentials: "include",
        body: JSON.stringify(companyId ? { ...form, companyId: Number(companyId) } : form),
      });

      const data = await res.json();

      if (!res.ok) {
        if (handleAuthError(res.status)) return;
        alert(data.message || "Failed to save company profile.");
        return;
      }

      savedFormRef.current = JSON.stringify(form);
      alert(data.message || "Company profile saved successfully.");
    } catch (err) {
      console.error("SAVE COMPANY PROFILE ERROR:", err);
      alert("Unable to save company profile.");
    } finally {
      setSaving(false);
    }
  }

  // Phase C2.2b: nothing is requested or shown until the permissions are known;
  // a permission request that failed is an error with Retry, not a denial.
  if (permsLoading || permStatus === "error") {
    return <PermissionStatus layout="group" status={permStatus} title="the Company Profile" error={permError} onRetry={refetchPermissions} />;
  }
  if (!canView) {
    return (
      <div className="group-page">
        <div className="group-main">
          <div className="group-card" role="alert">You do not have permission to view the Company Profile.</div>
        </div>
      </div>
    );
  }

  return (
    <div className="group-page">
      <div className="group-header">
        <div>
          <p className="group-mini">File Setup</p>
          <h1>Company Profile</h1>
          <p>
            Your own company's details, used as the Payor information on tax certificates
            such as BIR Form 2307.
          </p>
        </div>
        {!urlCompanyId ? <TransactionCompanyPicker scope={{ ...scope, choose: chooseCompany }} disabled={saving} /> : null}
      </div>

      <div className="group-layout">
        <section className="group-card" style={{ maxWidth: 600 }}>
          <h2>Payor Information</h2>

          {scope.status === "error" && !urlCompanyId ? (
            <p role="alert">{scope.message}</p>
          ) : loadError ? (
            <p role="alert">
              {loadError}{" "}
              <button type="button" className="group-btn" onClick={() => companyId && loadProfile(companyId)}>Retry</button>
            </p>
          ) : loading || !companyId || loadedFor !== companyId ? (
            <p>Loading...</p>
          ) : (
            <div className="group-form">
              <label>Company Name</label>
              <input
                value={form.payorName}
                onChange={(e) => updateField("payorName", e.target.value)}
                placeholder="Registered company name"
              />

              <label>TIN</label>
              <input
                value={form.payorTin}
                onChange={(e) => updateField("payorTin", e.target.value)}
                placeholder="000-000-000-000"
              />

              <label>Registered Address</label>
              <AutoResizeTextarea
                value={form.payorAddress}
                onChange={(e) => updateField("payorAddress", e.target.value)}
                placeholder="Complete registered address"
              />

              <label>Zip Code</label>
              <input
                value={form.payorZip}
                onChange={(e) => updateField("payorZip", e.target.value)}
                placeholder="0000"
              />

              <label>Telephone</label>
              <input
                value={form.telephone}
                onChange={(e) => updateField("telephone", e.target.value)}
                placeholder="(02) 8123-4567"
              />

              <label>Email</label>
              <input
                type="email"
                value={form.email}
                onChange={(e) => updateField("email", e.target.value)}
                placeholder="billing@company.example"
              />

              <label>
                <input
                  type="checkbox"
                  checked={form.vatRegistered}
                  onChange={(e) => updateField("vatRegistered", e.target.checked)}
                />{" "}
                VAT Registered
              </label>

              <label>Branch Code</label>
              <input
                value={form.branchCode}
                onChange={(e) => updateField("branchCode", e.target.value)}
                placeholder="HO"
              />

              <label>Logo URL</label>
              <input
                value={form.logoUrl}
                onChange={(e) => updateField("logoUrl", e.target.value)}
                placeholder="https://..."
              />

              <label>BIR Permit No.</label>
              <input
                value={form.birPermitNo}
                onChange={(e) => updateField("birPermitNo", e.target.value)}
                placeholder="BIR Permit / ATP number"
              />

              <label>ATP Date Issued</label>
              <input
                type="date"
                value={form.atpDate}
                onChange={(e) => updateField("atpDate", e.target.value)}
              />

              <label>Approved Serial No. (From)</label>
              <input
                value={form.approvedSerialFrom}
                onChange={(e) => updateField("approvedSerialFrom", e.target.value)}
                placeholder="000001"
              />

              <label>Approved Serial No. (To)</label>
              <input
                value={form.approvedSerialTo}
                onChange={(e) => updateField("approvedSerialTo", e.target.value)}
                placeholder="000100"
              />

              {canConfigure ? (
                <button className="primary-btn" type="button" onClick={handleSave} disabled={saving}>
                  {saving ? "Saving..." : "Save Company Profile"}
                </button>
              ) : null}
            </div>
          )}
        </section>

        <CompanyBranchesPanel companyId={companyId || undefined} />
      </div>
    </div>
  );
}
