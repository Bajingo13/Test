import { useState } from "react";
import { BrowserRouter, Navigate, Route, Routes, useLocation } from "react-router-dom";
import { ThemeProvider } from "./context/ThemeContext";
import { ActiveBranchProvider, useActiveBranch } from "./context/ActiveBranchContext";
import ErrorBoundary from "./components/ErrorBoundary";
import Sidebar from "./components/sidebar/sidebar";
import SessionKeepAlive from "./components/SessionKeepAlive";
import GlobalHeader from "./components/layout/GlobalHeader";
import { HeaderSlotsProvider } from "./components/layout/HeaderSlots";
import Dashboard from "./pages/DASHBOARD/dashboard";
import COA from "./pages/FILESETUP/COA";
import GenLib from "./pages/FILESETUP/GenLib";
import GroupCodes from "./pages/FILESETUP/GroupCodes";
import ReportSections from "./pages/FILESETUP/ReportSections";
import Login from "./pages/login/login";
import AcceptInvite from "./pages/ADMIN/AcceptInvite";
import VerifyEmail from "./pages/ADMIN/VerifyEmail";
import PendingInvitations from "./pages/ADMIN/PendingInvitations";
import UserSettings from "./pages/ADMIN/UserSettings";
import RolePermissionMatrix from "./pages/ADMIN/RolePermissionMatrix";
import AccessRestrictions from "./pages/ADMIN/AccessRestrictions";
import CompanyManagement from "./pages/ADMIN/CompanyManagement";
import PermissionTemplateManager from "./pages/ADMIN/PermissionTemplateManager";
import AccountingPeriodLocking from "./pages/ADMIN/AccountingPeriodLocking";
import AuditLogs from "./pages/ADMIN/AuditLogs";
import UnassignedRecords from "./pages/ADMIN/UnassignedRecords"; // AB-RELEASE-04E (FS-11)

// FILE SETUP
import Industry from "./pages/FILESETUP/Industry";
import CategoryCode from "./pages/FILESETUP/CategoryCode";
import BeginningBalance from "./pages/FILESETUP/BeginningBalance";
import BeginningBalanceGL from "./pages/FILESETUP/BeginningBalanceGL";
import BeginningBalanceAR from "./pages/FILESETUP/BeginningBalanceAR";
import BeginningBalanceAP from "./pages/FILESETUP/BeginningBalanceAP";
import BookTemplate from "./pages/FILESETUP/BookTemplate";
import ParticularsTemplate from "./pages/FILESETUP/ParticularsTemplate";
import BankCodes from "./pages/FILESETUP/BankCodes";
import TransactionSetup from "./pages/FILESETUP/TransactionSetup";
import AdditionalFileSetup from "./pages/FILESETUP/AdditionalFileSetup";
import TaxFileSetup from "./pages/FILESETUP/TaxFileSetup";
import EWTLibrary from "./pages/FILESETUP/EWTLibrary";
import VatRateLibrary from "./pages/FILESETUP/VatRateLibrary";
import FixedAssetSetup from "./pages/FILESETUP/FixedAssetSetup";
import PrepaidAccountSetup from "./pages/FILESETUP/PrepaidAccountSetup";
import CompanyProfile from "./pages/FILESETUP/CompanyProfile";
import BranchManagement from "./pages/FILESETUP/BranchManagement";
import CurrencySetup from "./pages/FILESETUP/CurrencySetup";
import PrintTemplateList from "./pages/FILESETUP/PrintTemplateList";
import StandardInvoicePrintPage from "./features/invoicePrint/pages/StandardInvoicePrintPage";
import InvoicePrintViewer from "./features/invoicePrint/pages/InvoicePrintViewer";
import InvoiceListPrintPage from "./features/invoicePrint/pages/InvoiceListPrintPage";
import PublicInvoiceVerificationPage from "./features/invoicePrint/pages/PublicInvoiceVerificationPage";


// TRANSACTIONS
import Invoice from "./pages/TRANSACTIONS/Invoice";
import APV from "./pages/TRANSACTIONS/APV";
import CV from "./pages/TRANSACTIONS/CV";
import JV from "./pages/TRANSACTIONS/JV";
import JVImport from "./pages/TRANSACTIONS/JVImport"; // Phase 5A
import APVImport from "./pages/TRANSACTIONS/APVImport"; // Phase 5B.1
import CVImport from "./pages/TRANSACTIONS/CVImport"; // Phase 5B.2
import InvoiceImport from "./pages/TRANSACTIONS/InvoiceImport"; // Phase 5C.1
import OR from "./pages/TRANSACTIONS/OR";
import PettyCashVoucher from "./pages/TRANSACTIONS/PettyCashVoucher";
import DebitMemo from "./pages/TRANSACTIONS/DebitMemo";
import CreditMemo from "./pages/TRANSACTIONS/CreditMemo";
import PurchaseOrder from "./pages/TRANSACTIONS/PurchaseOrder";
import Quotation from "./pages/TRANSACTIONS/Quotation";
import RFP from "./pages/TRANSACTIONS/RFP";

// POSTING
import Posting from "./pages/POSTING/Posting";


// REPORTS
import TrialBalance from "./pages/REPORTS/TrialBalance";
import AccountAnalysis from "./pages/REPORTS/AccountAnalysis";
import { IncomeStatement } from "./pages/REPORTS/IncomeStatement.jsx";
import BalanceSheet from "./pages/REPORTS/BalanceSheet.jsx";
import BankReconciliation from "./pages/REPORTS/BankReconciliation.jsx";
import BankReconciliationWorkspace from "./pages/REPORTS/BankReconciliationWorkspace.jsx";
import BankStatementHistory from "./pages/REPORTS/BankStatementHistory.jsx";
import DepositSlips from "./pages/REPORTS/DepositSlips.jsx";
import BankReconDashboard from "./pages/REPORTS/BankReconDashboard.jsx";
import ARAgingReport from "./pages/REPORTS/ARAging.jsx";
import APAgingReport from "./pages/REPORTS/APAging.jsx";
import ARAgingSummaryReport from "./pages/REPORTS/ARAgingSummary.jsx";
import APAgingSummaryReport from "./pages/REPORTS/APAgingSummary.jsx";
import RecurringTransactions from "./pages/TRANSACTIONS/RecurringTransactions.jsx";
import FxRevaluation from "./pages/REPORTS/FxRevaluation.jsx";
import InputVAT from "./pages/REPORTS/InputVAT.jsx";
import OutputVAT from "./pages/REPORTS/OutputVAT.jsx";
import SubsidiaryLedger from "./pages/REPORTS/SubsidiaryLedger.jsx";
import FixedAssetReport from "./pages/REPORTS/FixedAssetReport.jsx";
import ListOfPrepaidAccounts from "./pages/REPORTS/ListOfPrepaidAccounts.jsx";
import PrepaymentLapsingReport from "./pages/REPORTS/PrepaymentLapsingReport.jsx";
import PrepaidSubsidiary from "./pages/REPORTS/PrepaidSubsidiary.jsx";
import ListOfLapsedPrepayments from "./pages/REPORTS/ListOfLapsedPrepayments.jsx";
import MonthlyFinalTaxAlphalist from "./pages/REPORTS/MonthlyFinalTaxAlphalist.jsx";
import MonthlyExpandedTaxAlphalist from "./pages/REPORTS/MonthlyExpandedTaxAlphalist.jsx";
import Form2307 from "./pages/REPORTS/Form2307.jsx";
import EwtAudit from "./pages/REPORTS/EwtAudit.jsx";
import GeneralLedger from "./pages/REPORTS/GeneralLedger.jsx";
import CashFlowStatement from "./pages/REPORTS/CashFlowStatement.jsx";
import JournalBook from "./pages/REPORTS/JournalBook.jsx";
import IncomeBook from "./pages/REPORTS/IncomeBook.jsx";
import CashReceiptBook from "./pages/REPORTS/CashReceiptBook.jsx";
import CashDisbursementBook from "./pages/REPORTS/CashDisbursementBook.jsx";
import AccountsPayableBook from "./pages/REPORTS/AccountsPayableBook.jsx";
import PettyCashBook from "./pages/REPORTS/PettyCashBook.jsx";
import DebitCreditMemoBook from "./pages/REPORTS/DebitCreditMemoBook.jsx";
import SummaryOfBooksByTotals from "./pages/REPORTS/SummaryOfBooksByTotals.jsx";
import NetSummaryOfBooks from "./pages/REPORTS/NetSummaryOfBooks.jsx";
import DailyCashPositionReport from "./pages/REPORTS/DailyCashPositionReport.jsx";
import ArStatementOfAccounts from "./pages/REPORTS/ArStatementOfAccounts.jsx";
import ApStatementOfAccounts from "./pages/REPORTS/ApStatementOfAccounts.jsx";
import ArBillingsAndCollections from "./pages/REPORTS/ArBillingsAndCollections.jsx";
import ArOverdueAccounts from "./pages/REPORTS/ArOverdueAccounts.jsx";
import ApListOfPayablesAndPayments from "./pages/REPORTS/ApListOfPayablesAndPayments.jsx";
import ApOverdueAccounts from "./pages/REPORTS/ApOverdueAccounts.jsx";
import FixedAssetLapsing from "./pages/REPORTS/FixedAssetLapsing.jsx";

function PlaceholderPage({ title }) {
  return (
    <div>
      <h1>{title}</h1>
      <p>{title} page coming soon.</p>
    </div>
  );
}

// AB-RELEASE-04C/04E: pages that run without a selected company. The Dashboard has its
// own company chooser; Unassigned Records (SUPER_ADMIN) is cross-company by design -
// it exists to give records a company - and makes no company-scoped request.
const COMPANY_FREE_PATHS = new Set(["/dashboard", "/admin/unassigned-records"]);

function AppLayout() {
  const location = useLocation();
  const activeBranch = useActiveBranch();
  const isLoginPage = location.pathname === "/login" || location.pathname === "/accept-invite" || location.pathname === "/verify-email";
  // Standard Letter Invoice printable: full-bleed, no sidebar/app chrome -
  // it's a Letter-sized document, not an app screen, and is also what
  // Puppeteer will screenshot for PDF export (Phase 4).
  const isPrintPage = location.pathname.startsWith("/print/");
  // Public invoice-verification page (QR scan target) - same full-bleed,
  // no-sidebar treatment as the print pages, since an anonymous visitor
  // scanning a QR code should never see the internal app chrome.
  const isVerifyPage = location.pathname.startsWith("/verify/");

  // Test Case 1 A2.1 (dashboard design reference): the navigation starts open
  // on desktop widths; tablets and phones keep the collapsed rail.
  const [sidebarOpen, setSidebarOpen] = useState(
    () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(min-width: 1280px)").matches
  );

  const isAppPage = !isLoginPage && !isPrintPage && !isVerifyPage;

  return (
    <div
      style={{
        display: "flex",
        minHeight: "100vh",
        // Test Case 1 Phase A: application pages use the modern system font
        // stack (theme.css --font-ui); print and public verification pages
        // keep their document font.
        fontFamily: isAppPage ? "var(--font-ui)" : "Arial, sans-serif",
      }}
    >
      {!isLoginPage && !isPrintPage && !isVerifyPage && (
        <Sidebar sidebarOpen={sidebarOpen} setSidebarOpen={setSidebarOpen} />
      )}
      {/* 15-minute inactivity timeout: keepalive on real activity, sign-out when expired */}
      {!isLoginPage && !isPrintPage && !isVerifyPage && <SessionKeepAlive />}

      <main
        // App pages: the rail offset and padding come from Sidebar.css
        // (.app-main--sidebar-*), so phones can use a narrow rail / overlay menu.
        className={isLoginPage || isPrintPage || isVerifyPage ? undefined : `app-main ${sidebarOpen ? "app-main--sidebar-open" : "app-main--sidebar-collapsed"}`}
        style={{
          ...(isLoginPage || isPrintPage || isVerifyPage ? { marginLeft: "0", padding: "0" } : {}),
          flex: 1,
          background: isLoginPage || isPrintPage || isVerifyPage ? "transparent" : "var(--bg-page)",
          boxSizing: "border-box",
          minHeight: "100vh",
          transition: "margin-left 0.3s ease",
        }}
      >
        {/* System-wide Active Branch: a branch change remounts the page, so it
            reloads under the new branch and no list, selection or form state
            of the previous branch survives. The Dashboard reacts in place
            (it keeps its company / period choice). */}
        {/* Test Case 1 Phase A: the one slim header shared by every application page */}
        {isAppPage ? <GlobalHeader /> : null}
        {/* AB-RELEASE-04C: until the signed-in user's company is known, no page runs
            (it would send company-less requests a multi-company user is refused). */}
        {isAppPage && !COMPANY_FREE_PATHS.has(location.pathname) && activeBranch.companyChoiceRequired ? (
          <div role="status" aria-live="polite" data-testid="company-choice-required" style={{ padding: "24px", color: "var(--text-muted, #64748b)" }}>
            Select a company in the header to continue.
          </div>
        ) : isAppPage && !COMPANY_FREE_PATHS.has(location.pathname) && activeBranch.companyResolving ? (
          <div role="status" aria-live="polite" style={{ padding: "24px", color: "var(--text-muted, #64748b)" }}>Loading company…</div>
        ) : (
        <ErrorBoundary key={location.pathname === "/dashboard" ? location.pathname : `${location.pathname}|${activeBranch.renderKey}`} backTo="/dashboard" backToLabel="Back to Dashboard">
        <Routes>
          <Route path="/" element={<Navigate to="/login" replace />} />
          <Route path="/login" element={<Login />} />
          <Route path="/print/invoice/list" element={<InvoiceListPrintPage />} />
          <Route path="/print/invoice/:identifier" element={<StandardInvoicePrintPage />} />
          <Route path="/print/invoice/:identifier/viewer" element={<InvoicePrintViewer />} />
          <Route path="/verify/:token" element={<PublicInvoiceVerificationPage />} />
          <Route path="/accept-invite" element={<AcceptInvite />} />
          <Route path="/verify-email" element={<VerifyEmail />} />
          <Route path="/admin/invitations" element={<PendingInvitations />} />
          <Route path="/admin/user-settings" element={<UserSettings />} />
          <Route path="/admin/roles-permissions" element={<RolePermissionMatrix />} />
          <Route path="/admin/access-restrictions" element={<AccessRestrictions />} />
          <Route path="/company-management" element={<CompanyManagement />} />
          <Route path="/admin/permission-templates" element={<PermissionTemplateManager />} />
          <Route path="/admin/accounting-period-locking" element={<AccountingPeriodLocking />} />
          <Route path="/admin/audit-logs" element={<AuditLogs />} />
          <Route path="/admin/unassigned-records" element={<UnassignedRecords />} />
          <Route path="/dashboard" element={<Dashboard />} />

          <Route path="/coa" element={<COA />} />
          <Route path="/general-libraries" element={<GenLib />} />
          <Route path="/group-code" element={<GroupCodes />} />
          <Route path="/group-codes" element={<GroupCodes />} />
          <Route path="/report-sections" element={<ReportSections />} />
          <Route path="/industry" element={<Industry />} />
          <Route path="/category-code" element={<CategoryCode />} />
          <Route path="/beginning-balances" element={<BeginningBalance />} />
          <Route path="/book-template" element={<BookTemplate />} />
          <Route path="/particulars-template" element={<ParticularsTemplate />} />
          <Route path="/bank-codes" element={<BankCodes />} />
          <Route path="/transaction-setup" element={<TransactionSetup />} />
          <Route path="/additional-file-setup" element={<AdditionalFileSetup />} />
          <Route path="/tax-file-setup" element={<TaxFileSetup />} />
          <Route path="/ewt-library" element={<EWTLibrary />} />
          <Route path="/vat-rate-library" element={<VatRateLibrary />} />
          <Route path="/fixed-asset-setup" element={<FixedAssetSetup />} />
          <Route path="/prepaid-account-setup" element={<PrepaidAccountSetup />} />
          <Route path="/company-profile" element={<CompanyProfile />} />
          <Route path="/branch-management" element={<BranchManagement />} />
          <Route path="/currency-file-setup" element={<CurrencySetup />} />
          <Route path="/filesetup/print-templates/invoice" element={<PrintTemplateList moduleType="invoice" />} />
          <Route path="/filesetup/print-templates/or" element={<PrintTemplateList moduleType="or" />} />

          <Route path="/transactions/invoice" element={<Invoice />} />
          <Route path="/transactions/recurring" element={<RecurringTransactions />} />
          <Route path="/reports/fx-revaluation" element={<FxRevaluation />} />
          <Route path="/transactions/cv" element={<CV />} />
          <Route path="/transactions/jv" element={<JV />} />
          <Route path="/transactions/jv-import" element={<JVImport />} />
          <Route path="/transactions/apv-import" element={<APVImport />} />
          <Route path="/transactions/cv-import" element={<CVImport />} />
          <Route path="/transactions/invoice-import" element={<InvoiceImport />} />
          <Route path="/transactions/or" element={<OR />} />
          <Route path="/transactions/apv" element={<APV />} />
          <Route path="/transactions/accounts-payable-voucher" element={<APV />} />
          <Route path="/transactions/rfp" element={<RFP />} />
          <Route path="/transactions/petty-cash-voucher" element={<PettyCashVoucher />} />
          <Route path="/transactions/debit-memo" element={<DebitMemo />} />
          <Route path="/transactions/credit-memo" element={<CreditMemo />} />
          <Route path="/transactions/journalization" element={<PlaceholderPage title="Journalization" />} />
          <Route path="/transactions/purchase-order" element={<PurchaseOrder />} />
          <Route path="/transactions/quotation" element={<Quotation />} />

          <Route path="/posting" element={<Posting />} />
          <Route path="/ledger" element={<PlaceholderPage title="Ledger" />} />

          <Route path="/reports" element={<Navigate to="/reports/trial-balance" replace />} />
          <Route path="/reports/trial-balance" element={<TrialBalance />} />
          <Route path="/reports/account-analysis" element={<AccountAnalysis />} />
          <Route path="/reports/bank-reconciliation" element={<BankReconciliation />} />
          <Route path="/reports/bank-reconciliation/history" element={<BankStatementHistory />} />
          <Route path="/reports/bank-reconciliation/deposits" element={<DepositSlips />} />
          <Route path="/reports/bank-reconciliation/:id" element={<BankReconciliationWorkspace />} />
          <Route path="/reports/ai-reconciliation" element={<BankReconDashboard />} />
          <Route path="/reports/balance-sheet" element={<BalanceSheet />} />
          <Route path="/reports/income-statement" element={<IncomeStatement />} />
          <Route path="/reports/ar-aging" element={<ARAgingReport />} />
          <Route path="/reports/ap-aging" element={<APAgingReport />} />
          <Route path="/reports/ar-aging-summary" element={<ARAgingSummaryReport />} />
          <Route path="/reports/ap-aging-summary" element={<APAgingSummaryReport />} />
          <Route path="/reports/input-vat-report" element={<InputVAT />} />
          <Route path="/reports/output-vat-report" element={<OutputVAT />} />
          <Route path="/reports/subsidiary-ledger" element={<SubsidiaryLedger />} />
          <Route path="/reports/general-ledger" element={<GeneralLedger />} />
          <Route path="/reports/cash-flow-statement" element={<CashFlowStatement />} />
          <Route path="/reports/fixed-asset-register" element={<FixedAssetReport />} />
          <Route path="/reports/prepaid-accounts-list" element={<ListOfPrepaidAccounts />} />
          <Route path="/reports/prepayment-lapsing" element={<PrepaymentLapsingReport />} />
          <Route path="/reports/prepaid-subsidiary" element={<PrepaidSubsidiary />} />
          <Route path="/reports/lapsed-prepayments" element={<ListOfLapsedPrepayments />} />
          <Route path="/reports/final-withholding-tax-report" element={<MonthlyFinalTaxAlphalist />} />
          <Route path="/reports/2307" element={<Form2307 />} />
          <Route path="/reports/expanded-withholding-tax-report" element={<MonthlyExpandedTaxAlphalist />} />
          <Route path="/reports/ewt-audit" element={<EwtAudit />} />
          <Route path="/reports/books/journal" element={<JournalBook />} />
          <Route path="/reports/books/income" element={<IncomeBook />} />
          <Route path="/reports/books/cash-receipt" element={<CashReceiptBook />} />
          <Route path="/reports/books/cash-disbursement" element={<CashDisbursementBook />} />
          <Route path="/reports/books/accounts-payable" element={<AccountsPayableBook />} />
          <Route path="/reports/books/petty-cash" element={<PettyCashBook />} />
          <Route path="/reports/books/debit-credit-memo" element={<DebitCreditMemoBook />} />
          <Route path="/reports/books/summary-totals" element={<SummaryOfBooksByTotals />} />
          <Route path="/reports/books/net-summary" element={<NetSummaryOfBooks />} />
          <Route path="/reports/daily-cash-position" element={<DailyCashPositionReport />} />
          <Route path="/reports/ar-statement-of-accounts" element={<ArStatementOfAccounts />} />
          <Route path="/reports/ar-billings-and-collections" element={<ArBillingsAndCollections />} />
          <Route path="/reports/ar-overdue-accounts" element={<ArOverdueAccounts />} />
          <Route path="/reports/ap-statement-of-accounts" element={<ApStatementOfAccounts />} />
          <Route path="/reports/ap-payables-and-payments" element={<ApListOfPayablesAndPayments />} />
          <Route path="/reports/ap-overdue-accounts" element={<ApOverdueAccounts />} />
          <Route path="/reports/fixed-asset-lapsing" element={<FixedAssetLapsing />} />

          <Route
  path="/beginning-balances/gl"
  element={<BeginningBalanceGL />}
/>

<Route
  path="/beginning-balances/ar"
  element={<BeginningBalanceAR />}
/>

<Route
  path="/beginning-balances/ap"
  element={<BeginningBalanceAP />}
/>
        </Routes>
        </ErrorBoundary>
        )}
      </main>
    </div>
  );
}

export default function App() {
  return (
    <ThemeProvider>
      <BrowserRouter>
        <ActiveBranchProvider>
          <HeaderSlotsProvider>
            <AppLayout />
          </HeaderSlotsProvider>
        </ActiveBranchProvider>
      </BrowserRouter>
    </ThemeProvider>
  );
}