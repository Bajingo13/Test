const pool = require("../db");

// Phase C2.4e - the company's configured BASE currency, returned with report
// figures that are expressed in it (the AR / AP Statement of Accounts rows and
// balances are base-currency amounts: ControlAmount base expressions). Display
// metadata only - no amount is converted or recalculated. null when the company
// has no base currency configured (callers must then show no currency label,
// never a guessed one).
async function getReportBaseCurrency(companyId) {
  if (!companyId) return null;
  const [rows] = await pool.execute(
    `SELECT currency_code AS code, currency_symbol AS symbol, symbol_position AS symbolPosition,
            space_after_symbol AS spaceAfterSymbol, decimal_places AS decimalPlaces,
            decimal_separator AS decimalSeparator, thousand_separator AS thousandSeparator
       FROM currencies
      WHERE company_id = ? AND is_base_currency = 1
      LIMIT 1`,
    [companyId]
  );
  if (!rows.length) return null;
  const r = rows[0];
  return {
    code: r.code,
    symbol: r.symbol || "",
    symbolPosition: r.symbolPosition === "AFTER" ? "AFTER" : "BEFORE",
    spaceAfterSymbol: !!r.spaceAfterSymbol,
    decimalPlaces: Number.isInteger(Number(r.decimalPlaces)) ? Number(r.decimalPlaces) : 2,
    decimalSeparator: r.decimalSeparator || ".",
    thousandSeparator: r.thousandSeparator ?? ",",
  };
}

module.exports = { getReportBaseCurrency };
