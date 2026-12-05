// Phase C2.1 - the company a transaction page works in (pure helpers, unit-tested).
//
// Every transaction route resolves its company with
// CurrencyService.resolveCompanyIdForWrite: a user with access to more than one
// company must name it (companyId), otherwise the route refuses ("companyId is
// required - you have access to multiple companies"), and a Super Admin without
// one silently gets the lowest company id. The pages therefore always send the
// company the user is working in. The server re-checks access on every call -
// choosing a company here never grants anything.

// The company to start in: the header's (Active Branch) company when allowed,
// then the one remembered for this page family, then the first the server lists.
export function chooseTransactionCompany({ companies = [], active = "", remembered = "" } = {}) {
  const list = Array.isArray(companies) ? companies : [];
  if (!list.length) return "";
  const has = (id) => id !== "" && id != null && list.some((c) => String(c.id) === String(id));
  if (has(active)) return String(active);
  if (has(remembered)) return String(remembered);
  return String(list[0].id);
}

// Appends ?companyId= / &companyId= when a company is known; the URL is
// returned unchanged otherwise.
export function withCompanyParam(url, companyId) {
  if (companyId === "" || companyId == null) return url;
  return `${url}${url.includes("?") ? "&" : "?"}companyId=${encodeURIComponent(companyId)}`;
}

// The company's display name, only when the user can work in several companies
// (a single-company user sees no company UI at all).
export function companyLabel(companies, companyId) {
  const list = Array.isArray(companies) ? companies : [];
  if (list.length < 2) return "";
  return list.find((c) => String(c.id) === String(companyId))?.name || "";
}

// True while data in state still belongs to a previously selected company
// (the render right after a switch, before the reset runs).
export function isStaleForCompany(loadedFor, companyId) {
  return String(loadedFor ?? "") !== String(companyId ?? "");
}
