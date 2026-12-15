// AB-RELEASE-04C: System-wide Active Company - the request side.
//
// The browser sends the company the user has VISIBLY selected in the shared
// header (ActiveBranchContext) as the `X-Active-Company` header on every /api
// request (global fetch wrapper). It is a request CONTEXT, never an
// authorization grant:
//   - it is used ONLY when the request itself names no company (an explicit
//     ?companyId= / body companyId always wins);
//   - it is validated exactly like an explicit companyId by the resolver
//     (services/currencyService.resolveCompanyIdForWrite): a company the user
//     is not assigned to is refused (403), a company that does not exist is
//     refused, it never widens anything;
//   - a malformed value is refused outright (400), it is never ignored into a
//     company-less request.
// A missing company is never treated as permission for cross-company data.
// Kept in a request-scoped AsyncLocalStorage, like lib/activeBranchContext.
const { AsyncLocalStorage } = require("async_hooks");

const HEADER = "x-active-company";
const als = new AsyncLocalStorage();

// Mounted once on /api (after the JSON body parser).
function middleware(req, res, next) {
  const raw = String(req.headers?.[HEADER] ?? "").trim();
  if (!raw) return next();
  if (!/^[1-9]\d{0,9}$/.test(raw)) {
    return res.status(400).json({ message: "Invalid active company.", code: "ACTIVE_COMPANY_INVALID" });
  }
  return als.run({ companyId: Number(raw) }, () => next());
}

// The company selected in the UI for this request, or null.
function activeCompanyId() {
  const ctx = als.getStore();
  return ctx ? ctx.companyId : null;
}

module.exports = { HEADER, middleware, activeCompanyId };
