module.exports = {
  testEnvironment: "node",
  testMatch: [
    "<rootDir>/src/backend/**/__tests__/**/*.test.js",
    // Phase 7B: pure-function frontend logic tests (voucherToolbarRules.js -
    // no JSX, no ESM import/export, so no babel/jsdom transform is needed
    // to run it under this same node-environment Jest config).
    "<rootDir>/src/pages/TRANSACTIONS/__tests__/**/*.test.js",
    // Phase 1 print-completeness checkpoint: amountInWords.js is a pure
    // function too, but (unlike voucherToolbarRules.js) uses real ESM
    // import/export syntax to match the rest of src/print/pdf/ (which Vite
    // transforms at build time). src/print/pdf/package.json marks that one
    // directory "type": "module" so Node's native ESM loader (enabled here
    // via the existing --experimental-vm-modules flag already on the
    // test/test:integration npm scripts - not a new dependency) can load it
    // directly, with no babel/transform step and no new package installed.
    "<rootDir>/src/print/pdf/__tests__/**/*.test.js",
    // Phase 5: shared pure-function utilities (dateRangeFilter.mjs) reused
    // across multiple pages (TRANSACTIONS, FILESETUP) - same real-ESM
    // dynamic-import pattern as transactionListFilters.test.js above.
    "<rootDir>/src/utils/__tests__/**/*.test.js",
  ],
  // Maker-Checker Release 1: legacy suites post their own fixtures directly;
  // see the file for the (test-environment-only) separation-of-duties switch.
  setupFiles: ["<rootDir>/src/backend/__tests__/setup/postingSodLegacyBypass.js"],
  // C2.5-2H: the full serial suite (~300 HTTP suites, each loading server.js)
  // grew one in-band process past the 4 GB heap and aborted while writing the
  // --json report. A worker whose heap exceeds this limit after a test file is
  // replaced by a fresh one, so memory never accumulates. Coverage, order and
  // seriality are unchanged: run serially with --maxWorkers=1 (test:integration),
  // NOT --runInBand - Jest ignores this limit in band.
  workerIdleMemoryLimit: "1536MB",
};
