// Test Case 1 A4 (DB-06 / DB-07): a Dashboard AR / AP aging drill-down opens
// the Aging report on the dashboard's as-of date, company and bucket. Anything
// malformed is ignored (the screen's own defaults apply).
export const AGING_BUCKET_KEYS = ["current", "days1to30", "days31to60", "days61to90", "over90"];

export function agingDeepLink(search) {
  const get = (k) => (search && typeof search.get === "function" ? search.get(k) : null);
  const asOf = String(get("asOf") || "");
  const bucket = String(get("bucket") || "");
  const companyId = String(get("companyId") || "").trim();
  const validDate = /^\d{4}-\d{2}-\d{2}$/.test(asOf) && !Number.isNaN(new Date(`${asOf}T00:00:00Z`).getTime()) && new Date(`${asOf}T00:00:00Z`).toISOString().slice(0, 10) === asOf;
  return {
    asOf: validDate ? asOf : "",
    bucket: AGING_BUCKET_KEYS.includes(bucket) ? bucket : "",
    companyId: /^[1-9]\d*$/.test(companyId) ? companyId : "",
  };
}
