import { ApiError } from './input.js';

const annualBudgetCents = 20_000 * 100;
const beijingOffsetMs = 8 * 60 * 60 * 1000;
const startOfYear = year => new Date(Date.UTC(year, 0, 1) - beijingOffsetMs).toISOString();

// No counter to reset: even after downtime, the first read uses the new calendar year.
export async function getAnnualBudget(db, owner, { year }, now = Date.now()) {
  year ??= new Date(now + beijingOffsetMs).getUTCFullYear();
  const from = startOfYear(year), toExclusive = startOfYear(year + 1);
  const totals = await db.prepare(`SELECT COUNT(*) AS orderCount, COALESCE(SUM(total_cents), 0) AS recordedCents,
      COUNT(CASE WHEN kind = 'preorder' AND balance_cents IS NULL THEN 1 END) AS missingBalanceCount,
      COALESCE((SELECT adjustment_cents FROM annual_budget_adjustments WHERE owner_id = ? AND year = ?), 0) AS balanceAdjustmentCents
    FROM purchases WHERE owner_id = ? AND status IN ('pending', 'received')
      AND created_at >= ? AND created_at < ?`).bind(owner, year, owner, from, toExclusive).first();
  const remainingCents = annualBudgetCents - totals.recordedCents + totals.balanceAdjustmentCents;
  if (![totals.recordedCents, totals.balanceAdjustmentCents, remainingCents].every(Number.isSafeInteger)) {
    throw new ApiError(422, 'amount_out_of_range');
  }
  return { year, timeZone: 'UTC+08:00', from, toExclusive, basis: 'order_created_at', currency: 'CNY',
    budgetCents: annualBudgetCents, ...totals, remainingCents };
}
