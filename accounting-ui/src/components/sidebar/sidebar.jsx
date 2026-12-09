import { Link, useLocation, useNavigate } from "react-router-dom";
import { useCallback, useEffect, useState } from "react";
import NavTree from "./NavTree";
import { REPORTS_MENU } from "./reportsMenuConfig";
import { ADMINISTRATION_MENU } from "./administrationMenuConfig";
import { ACCOUNTING_MENU, FILE_SETUP_SECTION, treeHasPath } from "./accountingMenuConfig";
import { pathAllowed } from "./pathPermissionMap";
import usePermissions from "../../hooks/usePermissions";
// Test Case 1 A2.1 / Phase A: icons for the top-level navigation (owner's reference).
import { BarChart3, ChevronDown, ChevronRight, Calculator, FolderCog, LayoutDashboard, LogOut, Menu, ShieldCheck } from "lucide-react";
import "./Sidebar.css";
// Test Case 1 shared-shell correction (after Sidebar.css, which ends with the phone rail rule)
import "./SidebarReference.css";

const PHONE_QUERY = "(max-width: 640px)";
const isPhone = () => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(PHONE_QUERY).matches;

// Test Case 1 Phase A - the owner's compact navigation: Dashboard, Accounting,
// Reports, the FILE SETUP section and System Administration. Every group is
// collapsible; which groups are open is remembered (this browser), and the
// group holding the current page opens by itself. The theme switch and the
// Active Branch control live in the global header (GlobalHeader.jsx).
const GROUPS = [
  { id: "accounting", label: "Accounting", icon: Calculator, nodes: ACCOUNTING_MENU },
  { id: "reports", label: "Reports", icon: BarChart3, nodes: REPORTS_MENU },
  // Phase C2.4a-F1: File Set-Up has its own icon (folder with settings), like the other groups
  { id: "file-setup", label: "File Setup", icon: FolderCog, section: true, nodes: FILE_SETUP_SECTION },
  { id: "administration", label: "System Administration", icon: ShieldCheck, nodes: ADMINISTRATION_MENU },
];
const OPEN_KEY = "sidebar.openGroups.v1";

// A group is shown only if the user may open at least one of its pages
// (same pathPermissionMap rule NavTree applies to each leaf).
function anyVisible(nodes, can) {
  return nodes.some((n) => (n.children ? anyVisible(n.children, can) : !n.path || pathAllowed(n.path, can)));
}

function readOpenGroups() {
  try {
    const raw = localStorage.getItem(OPEN_KEY);
    const list = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(list) ? list.filter((x) => GROUPS.some((g) => g.id === x)) : []);
  } catch {
    return new Set();
  }
}

export default function Sidebar({ sidebarOpen, setSidebarOpen }) {
  const location = useLocation();
  const navigate = useNavigate();
  const { can } = usePermissions();
  const [openGroups, setOpenGroups] = useState(readOpenGroups);

  function handleLogout() {
    if (!window.confirm("Log out of the accounting system?")) return;
    localStorage.removeItem("token");
    localStorage.removeItem("user");
    navigate("/login");
  }

  useEffect(() => {
    try {
      localStorage.setItem(OPEN_KEY, JSON.stringify([...openGroups]));
    } catch {
      // storage unavailable - the open groups just are not remembered
    }
  }, [openGroups]);

  // The group holding the current page opens by itself (never closes one).
  useEffect(() => {
    const holder = GROUPS.find((g) => treeHasPath(g.nodes, location.pathname));
    if (holder) setOpenGroups((prev) => (prev.has(holder.id) ? prev : new Set([...prev, holder.id])));
  }, [location.pathname]);

  const toggleGroup = useCallback((id) => {
    setOpenGroups((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const toggleSidebar = () => setSidebarOpen((prev) => !prev);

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

  return (
    <>
    {/* Phones only (shown by Sidebar.css): tap outside the overlay menu to close it. */}
    {sidebarOpen && (
      <button type="button" className="sidebar-backdrop" aria-label="Close navigation menu" tabIndex={-1} onClick={toggleSidebar} />
    )}
    <aside className={`sidebar ${sidebarOpen ? "expanded" : "collapsed"}`} aria-label="Main navigation">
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
        {sidebarOpen ? <span className="sidebar-logo-caption">Accounting</span> : <Menu className="sidebar-rail-menu" aria-hidden="true" />}
      </div>

      {sidebarOpen && (
        <nav className="sidebar-nav">
          <Link
            to="/dashboard"
            className={location.pathname === "/dashboard" ? "nav-link active" : "nav-link"}
            aria-current={location.pathname === "/dashboard" ? "page" : undefined}
          >
            <LayoutDashboard className="nav-icon" aria-hidden="true" />
            <span>Dashboard</span>
          </Link>

          {GROUPS.filter((g) => anyVisible(g.nodes, can)).map((g) => {
            const open = openGroups.has(g.id);
            const holdsActive = treeHasPath(g.nodes, location.pathname);
            const Chevron = open ? ChevronDown : ChevronRight;
            const Icon = g.icon;
            return (
              <div key={g.id} className={`nav-group nav-group-${g.id}${g.section ? " nav-group-section" : ""}`}>
                <button
                  type="button"
                  className={`${g.section ? "nav-section-heading" : "nav-section-btn"}${holdsActive ? " nav-holds-active" : ""}`}
                  onClick={() => toggleGroup(g.id)}
                  aria-expanded={open}
                  aria-controls={`nav-group-${g.id}`}
                >
                  <span className="nav-label">
                    {Icon ? <Icon className="nav-icon" aria-hidden="true" /> : null}
                    {g.label}
                  </span>
                  <Chevron className="nav-chevron" aria-hidden="true" />
                </button>
                {open ? (
                  <div className="submenu rt-submenu" id={`nav-group-${g.id}`}>
                    <NavTree nodes={g.nodes} namespace={g.id} canAccess={can} />
                  </div>
                ) : null}
              </div>
            );
          })}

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
