// Test Case 1 Phase A - the owner's reference groups the accounting workspace
// under one "Accounting" heading (Chart of Accounts, General Ledger, the
// vouchers and documents) and keeps master data under FILE SETUP. Built ONLY
// from existing, working routes; every leaf is still filtered by
// pathPermissionMap.js exactly as before (Posting stays approver-only).
import { BookOpen, CheckCheck, ScrollText } from "lucide-react";
import { FILE_SETUP_MENU } from "./fileSetupMenuConfig";
import { TRANSACTIONS_MENU } from "./transactionsMenuConfig";

const COA_NODE = FILE_SETUP_MENU.find((n) => n.id === "coa");

export const ACCOUNTING_MENU = [
  { ...COA_NODE, icon: COA_NODE?.icon || BookOpen },
  // The working General Ledger report (the old /ledger link opened a
  // "coming soon" placeholder page).
  { id: "general-ledger", label: "General Ledger", icon: ScrollText, path: "/reports/general-ledger" },
  ...TRANSACTIONS_MENU,
  { id: "posting", label: "Posting", icon: CheckCheck, path: "/posting" },
];

// File Setup without the Chart of Accounts (shown under Accounting instead).
export const FILE_SETUP_SECTION = FILE_SETUP_MENU.filter((n) => n.id !== "coa");

export function treeHasPath(nodes, pathname) {
  return nodes.some((n) => (n.path && n.path === pathname) || (n.children ? treeHasPath(n.children, pathname) : false));
}
