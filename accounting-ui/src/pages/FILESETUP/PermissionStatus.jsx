// Phase C2.2b - the two permission states a File Set-Up page shows before its
// own content: "checking your access" while GET /api/me/permissions is in
// flight, and an error with Retry when it could not be read (a failure is not
// a denial). Uses each page's existing layout classes:
//   layout "fs"    -> .fs-page / .fs-card / .fs-btn        (FileSetupPages.css)
//   layout "group" -> .group-page / .group-main / .group-card / .group-btn (GroupCodes.css)
// The page keeps its own access-denied message for a resolved denial.
import React from "react";

export default function PermissionStatus({ layout = "fs", pageClass = "", status, title, error, onRetry }) {
  const body =
    status === "error" ? (
      <>
        {error || "Unable to check your permissions."} {title ? `(${title})` : ""}{" "}
        <button type="button" className={layout === "group" ? "group-btn" : "fs-btn"} onClick={onRetry}>
          Retry
        </button>
      </>
    ) : (
      `Checking your access to ${title}…`
    );
  const role = status === "error" ? "alert" : "status";
  if (layout === "group") {
    return (
      <div className={`group-page${pageClass ? ` ${pageClass}` : ""}`}>
        <div className="group-main">
          <div className="group-card" role={role} data-testid="permission-status">{body}</div>
        </div>
      </div>
    );
  }
  return (
    <div className={`fs-page${pageClass ? ` ${pageClass}` : ""}`}>
      <div className="fs-card" role={role} data-testid="permission-status">{body}</div>
    </div>
  );
}
