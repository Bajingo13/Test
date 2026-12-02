import { Link, useLocation, useNavigate } from "react-router-dom";
import { useEffect, useState } from "react";
import NavTree from "./NavTree";
import { REPORTS_MENU } from "./reportsMenuConfig";
import { FILE_SETUP_MENU } from "./fileSetupMenuConfig";
import { TRANSACTIONS_MENU } from "./transactionsMenuConfig";
import { ADMINISTRATION_MENU } from "./administrationMenuConfig";
import usePermissions from "../../hooks/usePermissions";
import ThemeToggle from "../ThemeToggle";
import ActiveBranchSelector from "../ActiveBranchSelector";
// Test Case 1 A2.1: icons for the top-level navigation (dashboard design reference).
import { BarChart3, BookOpen, CheckCheck, FolderCog, LayoutDashboard, LogOut, ArrowLeftRight, ShieldCheck } from "lucide-react";
import "./Sidebar.css";

const PHONE_QUERY = "(max-width: 640px)";
const isPhone = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(PHONE_QUERY).matches;

export default function Sidebar({ sidebarOpen, setSidebarOpen }) {
  const location = useLocation();
  const navigate = useNavigate();
  const { can } = usePermissions();

  function handleLogout() {
    if (!window.confirm("Log out of the accounting system?")) return;
    localStorage.removeItem("token");
    localStorage.removeItem("user");
    navigate("/login");
  }

  const [openFileSetup, setOpenFileSetup] = useState(false);
  const [openTransactions, setOpenTransactions] = useState(false);
  const [openReports, setOpenReports] = useState(false);
  const [openAdministration, setOpenAdministration] = useState(false);

  const closeAllDropdowns = () => {
    setOpenFileSetup(false);
    setOpenTransactions(false);
    setOpenReports(false);
    setOpenAdministration(false);
  };

  const toggleSidebar = () => {
    setSidebarOpen((prev) => {
      const next = !prev;
      if (!next) closeAllDropdowns();
      return next;
    });
  };

  // Phones (<= 640px, see Sidebar.css): the open menu overlays the page, so
  // it closes after navigating to a page and on Escape. Desktop is unchanged.
  useEffect(() => {
    if (isPhone()) setSidebarOpen(false);
  }, [location.pathname, setSidebarOpen]);
  useEffect(() => {
    if (!sidebarOpen) return undefined;
    const onKey = (e) => {
      if (e.key === "Escape" && isPhone()) setSidebarOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sidebarOpen, setSidebarOpen]);

  const toggleFileSetup = () => {
    setOpenFileSetup((prev) => !prev);
    setOpenTransactions(false);
    setOpenReports(false);
    setOpenAdministration(false);
  };

  const toggleTransactions = () => {
    setOpenTransactions((prev) => !prev);
    setOpenFileSetup(false);
    setOpenReports(false);
    setOpenAdministration(false);
  };

  const toggleReports = () => {
    setOpenReports((prev) => !prev);
    setOpenFileSetup(false);
    setOpenTransactions(false);
    setOpenAdministration(false);
  };

  const toggleAdministration = () => {
    setOpenAdministration((prev) => !prev);
    setOpenFileSetup(false);
    setOpenTransactions(false);
    setOpenReports(false);
  };

  return (
    <>
    {/* Phones only (shown by Sidebar.css): tap outside the overlay menu to close it. */}
    {sidebarOpen && (
      <button type="button" className="sidebar-backdrop" aria-label="Close navigation menu" tabIndex={-1} onClick={toggleSidebar} />
    )}
    <aside className={`sidebar ${sidebarOpen ? "expanded" : "collapsed"}`}>
      {/* The logo is the menu toggle - reachable and operable by keyboard. */}
      <div
        className="sidebar-logo-box"
        role="button"
        tabIndex={0}
        aria-label={sidebarOpen ? "Close navigation menu" : "Open navigation menu"}
        aria-expanded={sidebarOpen}
        onClick={toggleSidebar}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            toggleSidebar();
          }
        }}
      >
        <img
          src="/all_image/astrea-logo.png"
          alt="AstreaBlue"
          className="sidebar-logo-image"
        />
        {sidebarOpen ? <span className="sidebar-logo-caption">Accounting</span> : null}
      </div>

      <div className="sidebar-theme-toggle-row">
        <ThemeToggle />
      </div>

      {/* System-wide Active Branch: the same selection as the Dashboard's. */}
      <ActiveBranchSelector variant="sidebar" collapsed={!sidebarOpen} />

      {sidebarOpen && (
        <nav className="sidebar-nav">
          <Link
            to="/dashboard"
            onClick={closeAllDropdowns}
            className={location.pathname === "/dashboard" ? "nav-link active" : "nav-link"}
          >
            <LayoutDashboard className="nav-icon" aria-hidden="true" />
            <span>Dashboard</span>
          </Link>

          <button type="button" className="nav-section-btn" onClick={toggleFileSetup}>
            <span className="nav-label"><FolderCog className="nav-icon" aria-hidden="true" />File Setup</span>
            <span>{openFileSetup ? "▾" : "▸"}</span>
          </button>

          {openFileSetup && (
            <div className="submenu rt-submenu">
              <NavTree nodes={FILE_SETUP_MENU} namespace="file-setup" canAccess={can} />
            </div>
          )}

          <button type="button" className="nav-section-btn" onClick={toggleTransactions}>
            <span className="nav-label"><ArrowLeftRight className="nav-icon" aria-hidden="true" />Transactions</span>
            <span>{openTransactions ? "▾" : "▸"}</span>
          </button>

          {openTransactions && (
            <div className="submenu rt-submenu">
              <NavTree nodes={TRANSACTIONS_MENU} namespace="transactions" canAccess={can} />
            </div>
          )}

          {/* Maker-Checker R1: the bulk Posting page is for authorized approvers
              only (the server refuses everyone else with 403 regardless). */}
          {can("POSTING", "VIEW") && (
            <Link to="/posting" onClick={closeAllDropdowns} className={location.pathname === "/posting" ? "nav-link active" : "nav-link"}>
              <CheckCheck className="nav-icon" aria-hidden="true" />
              <span>Posting</span>
            </Link>
          )}

          <Link to="/ledger" onClick={closeAllDropdowns} className={location.pathname === "/ledger" ? "nav-link active" : "nav-link"}>
            <BookOpen className="nav-icon" aria-hidden="true" />
            <span>Ledger</span>
          </Link>

          <button type="button" className="nav-section-btn" onClick={toggleReports}>
            <span className="nav-label"><BarChart3 className="nav-icon" aria-hidden="true" />Reports</span>
            <span>{openReports ? "▾" : "▸"}</span>
          </button>

          {openReports && (
            <div className="submenu rt-submenu">
              <NavTree nodes={REPORTS_MENU} namespace="reports" canAccess={can} />
            </div>
          )}

          <button type="button" className="nav-section-btn" onClick={toggleAdministration}>
            <span className="nav-label"><ShieldCheck className="nav-icon" aria-hidden="true" />Administration</span>
            <span>{openAdministration ? "▾" : "▸"}</span>
          </button>

          {openAdministration && (
            <div className="submenu rt-submenu">
              <NavTree nodes={ADMINISTRATION_MENU} namespace="administration" canAccess={can} />
            </div>
          )}

          <button type="button" className="nav-link sidebar-logout-button" onClick={handleLogout}>
            <LogOut className="nav-icon" aria-hidden="true" />
            <span>Logout</span>
          </button>
        </nav>
      )}
    </aside>
    </>
  );
}
