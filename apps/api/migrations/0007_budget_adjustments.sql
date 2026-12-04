CREATE TABLE annual_budget_adjustments (
  owner_id TEXT NOT NULL,
  year INTEGER NOT NULL CHECK (year BETWEEN 1000 AND 9999),
  adjustment_cents INTEGER NOT NULL,
  PRIMARY KEY (owner_id, year)
) STRICT;

-- Reconcile the owner's 2025 balance to CNY 1,600 once, without inventing
-- purchases or charging already recorded orders twice. Boundaries are Beijing midnight.
INSERT INTO annual_budget_adjustments (owner_id, year, adjustment_cents)
SELECT 'owner', 2025, 160000 - (2000000 - COALESCE(SUM(total_cents), 0))
FROM purchases
WHERE owner_id = 'owner' AND status IN ('pending', 'received')
  AND created_at >= '2024-12-31T16:00:00.000Z' AND created_at < '2025-12-31T16:00:00.000Z';
