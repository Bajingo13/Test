// Phase C2.5-2B (FS-10) - test fixture helper (tests only).
//
// Before FS-10 one bank_codes row was shared by every company, and many
// isolation tests put company A and company B "on the same bank account".
// Bank configurations are now company-owned, so the faithful equivalent is:
// each company has ITS OWN configuration for the same shared GL account. This
// helper creates that twin (same GL account, bank code - codes are unique per
// company - name, number and status,
// owned by the other company) once per (company, bank) and returns its id.
//
//   const twin = makeBankTwinner(pool, { companies: co, banks, bankCoa });
//   const bankB = await twin("B", bank);   // company B's own configuration
//   await twin.forCompany("A", bank)       // -> bank itself when A owns it
function makeBankTwinner(pool, { companies, banks = null, bankCoa = null }) {
  const cache = new Map();
  async function twin(companyKey, bankId) {
    if (!bankId) return bankId;
    const companyId = companies[companyKey];
    const [[src]] = await pool.query("SELECT company_id FROM bank_codes WHERE id = ?", [bankId]);
    if (!src || Number(src.company_id) === Number(companyId)) return bankId;
    const key = `${companyId}:${bankId}`;
    if (!cache.has(key)) {
      const [r] = await pool.query(
        `INSERT INTO bank_codes (company_id, bank_code, bank_name, account_no, account_name, coa_account_id, coa_code, status)
         SELECT ?, bank_code, bank_name, account_no, account_name, coa_account_id, coa_code, status FROM bank_codes WHERE id = ?`,
        [companyId, bankId]
      );
      cache.set(key, r.insertId);
      if (banks) banks.push(r.insertId);
      if (bankCoa && bankCoa[bankId]) bankCoa[r.insertId] = bankCoa[bankId];
    }
    return cache.get(key);
  }
  twin.forCompany = twin;
  return twin;
}

module.exports = { makeBankTwinner };
