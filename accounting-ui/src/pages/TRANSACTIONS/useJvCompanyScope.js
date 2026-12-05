// Test Case 1 Phase C1 - the company the Journal Voucher workspace works in.
//
// Phase C2.1 generalised this hook to every transaction page
// (useTransactionCompanyScope.js). The Journal Voucher keeps its own remembered
// company (same storage key as in C1, so a user's choice survives the update);
// the selection rules are unchanged: header Active Branch company -> the one
// remembered here -> the first the server allows (GET /api/companies). The
// server re-checks access on every call.
import useTransactionCompanyScope from "./useTransactionCompanyScope";

export const JV_COMPANY_STORAGE = "astrea_jv_company";

export default function useJvCompanyScope(enabled) {
  return useTransactionCompanyScope(enabled, { storageKey: JV_COMPANY_STORAGE });
}
