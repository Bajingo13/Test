const pool = require("../db");
const { HttpError } = require("./httpError");
const { authorizedBranchIds } = require("./branchResolution");

// Phase C2.5-1 - may this user see this party in a report of this company?
//
// One rule for every report that takes a party id (BIR 2307, AR / AP Statement
// of Accounts, AP Payables and Payments, Subsidiary Ledger, AR Billings and
// Collections). It is the existing General Libraries setup-visibility rule
// (lib/branchResolution.js: "a branch-only record is visible only to users
// authorized for that branch; to anyone else it does not exist (404, so its
// existence is not disclosed)"):
//
//   - the party must exist and belong to the request's (already authorized)
//     company;
//   - a shared party (branch_id NULL) is visible to every user of that company;
//   - a branch-only party is visible only when its branch is one of the user's
//     AUTHORIZED branches of that company (authorizedBranchIds: SUPER_ADMIN /
//     ADMIN - every branch of their companies; others - their user_branches).
//     Authorization only: the currently selected UI branch (X-Active-Branch)
//     never widens or decides this.
//
// Every failure - unknown id, malformed id, another company's party, a hidden
// branch-only party - throws the SAME 404 (same message, same code), so a
// response never tells a hidden party apart from one that does not exist.
const POSITIVE_INT = /^[1-9]\d{0,9}$/;

async function assertReportPartyVisible(user, { partyId, companyId, notFoundMessage = "Party not found", db = pool }) {
  const notFound = () => new HttpError(404, notFoundMessage, "PARTY_NOT_FOUND");
  const id = String(partyId ?? "").trim();
  if (!POSITIVE_INT.test(id)) throw notFound();
  const [rows] = await db.execute("SELECT id, company_id, branch_id FROM general_libraries WHERE id = ?", [Number(id)]);
  const party = rows[0];
  if (!party || Number(party.company_id) !== Number(companyId)) throw notFound();
  if (party.branch_id !== null && party.branch_id !== undefined) {
    const allowed = await authorizedBranchIds(user, companyId, db);
    if (!allowed.includes(Number(party.branch_id))) throw notFound();
  }
  return { id: Number(party.id), companyId: Number(party.company_id), branchId: party.branch_id === null ? null : Number(party.branch_id) };
}

module.exports = { assertReportPartyVisible };
