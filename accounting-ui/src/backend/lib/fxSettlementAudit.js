// Moved verbatim from server.js (Phase 5B.2) so the CV create service shares it.
const { logAudit, requestMeta } = require("./audit");

// Checkpoint 3FX (section 26): one audit entry per OR/CV that actually
// realized an FX difference, written on the SAME `conn` as the rest of
// the post so it only survives if the whole atomic transaction commits -
// an audit record for a rolled-back post would be worse than none.
// Per-application detail (source rate/payment rate/source base/payment
// base/FX account) is already fully reconstructable from
// transaction_applications itself (section 9), so this entry summarizes
// rather than repeats it.
async function logFxSettlementAudit(conn, { req, moduleKey, appliedType, appliedId, applications, fxResult, companyId }) {
  if (!fxResult || (fxResult.totalGainAmount === 0 && fxResult.totalLossAmount === 0)) return;

  const withFx = applications.filter((a) => a && a.fxDifference !== 0);
  await logAudit(conn, {
    module: moduleKey,
    entityType: appliedType,
    entityId: appliedId,
    companyId,
    action: "FOREIGN_SETTLEMENT_POSTED",
    description:
      `${appliedType} #${appliedId} posted a realized foreign-exchange settlement: ` +
      `Gain ${fxResult.totalGainAmount.toFixed(2)}, Loss ${fxResult.totalLossAmount.toFixed(2)}`,
    afterData: {
      totalGainAmount: fxResult.totalGainAmount,
      totalLossAmount: fxResult.totalLossAmount,
      applications: withFx.map((a) => ({
        sourceType: a.sourceCurrencyCode ? "INV/APV" : null,
        foreignAmountApplied: a.foreignAmountApplied,
        sourceExchangeRate: a.sourceExchangeRate,
        paymentExchangeRate: a.paymentExchangeRate,
        sourceBaseAmount: a.sourceBaseAmount,
        paymentBaseAmount: a.paymentBaseAmount,
        fxDifference: a.fxDifference,
        fxDirection: a.fxDirection,
        fxAccountCode: a.fxAccount?.accountCode || null,
      })),
    },
    user: req.user,
    ...requestMeta(req),
  });
}

module.exports = { logFxSettlementAudit };
