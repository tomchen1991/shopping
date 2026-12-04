import { ApiError } from './input.js';

export const viewProduct = row => ({
  id: row.id, name: row.name, category: row.category, link: row.link,
  targetPriceCents: row.target_price_cents, tags: JSON.parse(row.tags_json),
  interestReason: row.interest_reason, details: JSON.parse(row.details_json),
  coverId: row.cover_id, modelId: row.model_id ?? null, createdAt: row.created_at,
});
export const viewPurchase = row => ({
  id: row.id, productId: row.product_id, kind: row.kind, shop: row.shop,
  currency: 'CNY', amountCents: row.amount_cents, depositCents: row.deposit_cents,
  balanceCents: row.balance_cents, totalCents: row.total_cents,
  status: row.status, receivedDate: row.received_date, createdAt: row.created_at,
});

// Table and column names come only from the two functions below. An ordinary
// browser write doesn't need an MCP key (or even the MCP migration).
async function insert(db, table, owner, fields, values, requestId) {
  const columns = ['id', 'owner_id', ...fields];
  const params = [crypto.randomUUID(), owner, ...values];
  let hash, onConflict = '';
  if (requestId !== undefined) {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(values)));
    hash = Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
    columns.push('mcp_request_id', 'mcp_input_hash');
    params.push(requestId, hash);
    onConflict = 'ON CONFLICT(owner_id, mcp_request_id) WHERE mcp_request_id IS NOT NULL DO NOTHING';
  }
  const row = await db.prepare(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${params.map(() => '?').join(',')})
    ${onConflict} RETURNING *`).bind(...params).first();
  if (row) return row;
  const previous = await db.prepare(`SELECT * FROM ${table} WHERE owner_id = ? AND mcp_request_id = ?`).bind(owner, requestId).first();
  if (previous?.mcp_input_hash !== hash) throw new ApiError(409, 'idempotency_conflict');
  return previous;
}

export async function createProduct(db, owner, input, requestId) {
  return viewProduct(await insert(db, 'products', owner,
    ['name', 'category', 'link', 'target_price_cents', 'tags_json', 'interest_reason', 'details_json'],
    [input.name, input.category, input.link, input.targetPriceCents, JSON.stringify(input.tags), input.interestReason,
      JSON.stringify(input.details, Object.keys(input.details).sort())], requestId));
}

export async function createPurchase(db, owner, productId, payment, requestId) {
  if (!await db.prepare('SELECT id FROM products WHERE owner_id = ? AND id = ?').bind(owner, productId).first()) {
    throw new ApiError(404, 'not_found');
  }
  return viewPurchase(await insert(db, 'purchases', owner,
    ['product_id', 'kind', 'shop', 'amount_cents', 'deposit_cents', 'balance_cents'], [productId, ...payment], requestId));
}

export async function closePurchase(db, owner, id, status, receivedDate) {
  const changed = await db.prepare(`UPDATE purchases SET status = ?, received_date = ?
    WHERE owner_id = ? AND id = ? AND status = 'pending' RETURNING *`).bind(status, receivedDate, owner, id).first();
  if (changed) return viewPurchase(changed);
  const current = await db.prepare('SELECT * FROM purchases WHERE owner_id = ? AND id = ?').bind(owner, id).first();
  if (!current) throw new ApiError(404, 'not_found');
  // The existing D1 receipt trigger creates one holding; retries preserve its original date.
  if (current.status !== status) throw new ApiError(409, 'purchase_closed');
  return viewPurchase(current);
}
