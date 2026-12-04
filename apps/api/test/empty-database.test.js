import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

const dir = new URL('../migrations/', import.meta.url);

test('2025 reconciliation accounts for existing orders exactly once on a populated database', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const adjustment = '0007_budget_adjustments.sql';
    for (const name of readdirSync(dir).filter(n => n.endsWith('.sql') && n < adjustment).sort()) {
      db.exec(readFileSync(new URL(name, dir), 'utf8'));
    }
    db.exec(`INSERT INTO products (id, owner_id, name, category) VALUES ('p', 'owner', 'product', 'game');
      INSERT INTO purchases (id, owner_id, product_id, kind, shop, amount_cents, created_at) VALUES
        ('included', 'owner', 'p', 'regular', 'shop', 12345, '2024-12-31T16:00:00.000Z'),
        ('cancelled', 'owner', 'p', 'regular', 'shop', 987, '2025-03-01T00:00:00.000Z'),
        ('next', 'owner', 'p', 'regular', 'shop', 333, '2025-12-31T16:00:00.000Z');
      UPDATE purchases SET status = 'cancelled' WHERE id = 'cancelled';`);
    db.exec(readFileSync(new URL(adjustment, dir), 'utf8'));
    const { adjustment_cents } = db.prepare("SELECT adjustment_cents FROM annual_budget_adjustments WHERE owner_id = 'owner' AND year = 2025").get();
    assert.equal(2_000_000 - 12_345 + adjustment_cents, 160_000);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM purchases').get().n, 3);
  } finally {
    db.close();
  }
});

// D1 migrations must not depend on tables left behind by local development.
test('all D1 migrations compose on a blank SQLite database with foreign keys enabled', () => {
  const migrations = readdirSync(dir).filter(name => name.endsWith('.sql')).sort();
  assert.ok(migrations.length > 0);
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys=ON');
    for (const name of migrations) db.exec(readFileSync(new URL(name, dir), 'utf8'));
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally {
    db.close();
  }
});
