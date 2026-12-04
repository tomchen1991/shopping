import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { unstable_splitSqlQuery } from 'wrangler';
import deployed from '../src/index.js';
import { getAnnualBudget } from '../src/budget.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const origin = 'https://shopping.example';
const endpoint = `${origin}/api/mcp`;
const read = randomBytes(32).toString('hex'), write = randomBytes(32).toString('hex');
const headers = { 'Content-Type': 'application/json' };
let mf, db;

before(async () => {
  const modules = ['index.js', ...(await readdir(join(root, 'src'))).filter(f => f.endsWith('.js') && f !== 'index.js')];
  mf = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: root, modules: modules.map(f => ({ type: 'ESModule', path: join(root, 'src', f) })),
    compatibilityDate: '2026-04-01', d1Databases: ['DB'],
    bindings: { WEB_ORIGIN: origin, MCP_READ_TOKEN: read, MCP_WRITE_TOKEN: write },
  }));
  db = await mf.getD1Database('DB');
  for (const f of (await readdir(join(root, 'migrations'))).filter(f => f.endsWith('.sql')).sort()) {
    const sql = await readFile(join(root, 'migrations', f), 'utf8');
    await db.batch(unstable_splitSqlQuery(sql).map(query => db.prepare(query)));
  }
});
after(() => mf?.dispose());

const rpc = (method, params = {}) => ({ jsonrpc: '2.0', id: randomUUID(), method, params });
const post = (msg, token = read, more = {}) => mf.dispatchFetch(endpoint, { method: 'POST', body: JSON.stringify(msg),
  headers: { ...headers, ...(token && { Authorization: `Bearer ${token}` }), ...more } });
async function reply(method, params, token) {
  const msg = rpc(method, params);
  const res = await post(msg, token, { 'MCP-Protocol-Version': '2025-11-25' });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.id, msg.id);
  assert.equal(body.jsonrpc, '2.0');
  return body;
}
async function call(name, args, token = read, expectedError) {
  const { result, error } = await reply('tools/call', { name, arguments: args }, token);
  assert.equal(error, undefined);
  const value = JSON.parse(result.content[0].text);
  if (expectedError) {
    assert.equal(result.isError, true);
    assert.equal(value.error, expectedError);
  } else {
    assert.ok(!result.isError, JSON.stringify(value));
    assert.deepEqual(result.structuredContent, value);
  }
  return value;
}

test('MCP credentials are independent, revocable, format-flexible and scope discovery AND execution', async () => {
  const msg = rpc('tools/list');
  const unauthorized = await post(msg, null, { Cookie: `__Host-shopping_session=${'1'.repeat(64)}`, 'X-User-Id': 'owner' });
  assert.equal(unauthorized.status, 401);
  assert.match(unauthorized.headers.get('WWW-Authenticate'), /^Bearer /);
  assert.equal(unauthorized.headers.get('Cache-Control'), 'no-store');
  assert.equal((await post(msg, randomBytes(32).toString('hex'))).status, 401);
  assert.equal((await mf.dispatchFetch(`${endpoint}?token=${read}`, { method: 'POST', headers, body: JSON.stringify(msg) })).status, 401);
  // Bearer endpoint allows external origins (e.g. MCP Inspector / cloud connectors) and CORS preflight.
  const preflight = await mf.dispatchFetch(endpoint, { method: 'OPTIONS', headers: { Origin: 'http://localhost:6274' } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), 'http://localhost:6274');
  assert.equal((await post(msg, write, { Origin: 'http://localhost:6274' })).status, 200);
  assert.equal((await mf.dispatchFetch(`${origin}/api/manage/products`, { headers: { Authorization: `Bearer ${write}` } })).status, 401);

  const withConfig = (env, tok = read) => deployed.fetch(new Request(endpoint, {
    method: 'POST', headers: { ...headers, Authorization: `Bearer ${tok}` }, body: JSON.stringify(msg),
  }), env);
  assert.equal((await withConfig({})).status, 503);
  // Non-hex tokens and shared read/write token work without spurious 503.
  assert.equal((await withConfig({ MCP_READ_TOKEN: 'sk-custom-token_123', MCP_WRITE_TOKEN: 'sk-custom-token_123' }, 'sk-custom-token_123')).status, 200);
  assert.equal((await withConfig({ MCP_READ_TOKEN: write })).status, 401); // rotated key
  const readNames = ['get_annual_budget', 'get_product', 'list_holdings', 'list_products', 'list_purchases'];
  const reader = await (await withConfig({ MCP_READ_TOKEN: read })).json();
  assert.deepEqual(reader.result.tools.map(t => t.name).sort(), readNames);
  const writer = await reply('tools/list', {}, write);
  assert.deepEqual(writer.result.tools.map(t => t.name).sort(), [...readNames, 'create_product', 'record_purchase', 'record_balance', 'receive_purchase'].sort());
  for (const name of ['create_product', 'record_purchase', 'record_balance', 'receive_purchase']) {
    assert.equal((await reply('tools/call', { name, arguments: {} }, read)).error.code, -32602);
  }
});

test('stateless MCP negotiates protocol flexibly, accepts plain JSON Accept, acknowledges notifications and preserves RPC ids', async () => {
  const init = rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cloud-agent', version: '1' } });
  init.id = 0;
  const response = await post(init);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Mcp-Session-Id'), null);
  assert.equal(response.headers.get('Set-Cookie'), null);
  const body = await response.json();
  assert.equal(body.id, 0);
  assert.equal(body.result.protocolVersion, '2025-06-18');
  assert.deepEqual(body.result.capabilities, { tools: {} });
  // Minimal initialize params and newer/older protocol versions still work.
  assert.equal((await (await post(rpc('initialize', {}))).json()).result.protocolVersion, '2025-11-25');
  init.params.protocolVersion = '2099-01-01';
  assert.equal((await (await post(init, read, { 'MCP-Protocol-Version': '2099-01-01' })).json()).result.protocolVersion, '2025-11-25');
  assert.equal((await post(init, read, { Accept: 'application/json' })).status, 200);
  assert.equal((await post(init, read, { Accept: '*/*' })).status, 200);
  assert.equal((await post(init, read, { Accept: 'text/event-stream' })).status, 406);
  const notification = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notification.status, 202);
  assert.equal(await notification.text(), '');
  assert.deepEqual((await reply('ping')).result, {});
  assert.equal((await reply('manage', { path: '/products' }, write)).error.code, -32601);
  for (const method of ['GET', 'DELETE']) {
    const res = await mf.dispatchFetch(endpoint, { method, headers: { Authorization: `Bearer ${read}` } });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('Allow'), 'POST, OPTIONS');
  }
  assert.equal((await post(init, read, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post([init])).status, 400);
  const broken = await mf.dispatchFetch(endpoint, { method: 'POST', body: '{', headers: { ...headers, Authorization: `Bearer ${read}` } });
  assert.equal(broken.status, 400);
  assert.equal((await broken.json()).error.code, -32700);
  assert.equal((await post(rpc('ping', { oversized: 'x'.repeat(32 * 1024) }))).status, 413);
});

test('2025 reconciliation sets the balance, not spending, and is not carried into 2026', async () => {
  const budget = await call('get_annual_budget', { year: 2025 });
  assert.equal(budget.budgetCents, 2_000_000);
  assert.equal(budget.recordedCents, 0);
  assert.equal(budget.orderCount, 0);
  assert.equal(budget.balanceAdjustmentCents, -1_840_000);
  assert.equal(budget.remainingCents, 160_000);
  assert.equal((await getAnnualBudget(db, 'other', { year: 2025 })).remainingCents, 2_000_000);
  assert.equal((await call('get_annual_budget', { year: 2026 })).remainingCents, 2_000_000);
});

test('agent ledger: optional requestId, forgiving LLM params, updatable balance, receipt creates one holding', async () => {
  // Optional requestId deduplicates when provided (any string, not just lowercase UUID).
  const fields = { name: '手办 A', category: 'figure', requestId: 'create-fig-a-1', tags: ['初音'], interestReason: '好看', link: '' };
  const [product, replay] = await Promise.all([call('create_product', fields, write), call('create_product', fields, write)]);
  assert.deepEqual(product, replay);
  assert.deepEqual(product.tags, ['初音']);
  assert.equal(product.interestReason, '好看');
  assert.equal(product.link, null);
  await call('create_product', { ...fields, category: 'game' }, write, 'idempotency_conflict');

  // Creating without requestId works directly.
  const other = await call('create_product', { name: '手办 B', category: 'figure' }, write);
  // Uppercase UUIDs and empty/null optional params are accepted gracefully.
  assert.equal((await call('get_product', { productId: product.id.toUpperCase() })).name, fields.name);
  const all = await call('list_products', { query: '', category: null });
  assert.equal(all.products.length, 2);

  const products = await call('list_products', { query: '手办', category: 'figure', limit: 1 });
  assert.equal(products.nextOffset, 1);
  const next = await call('list_products', { query: '手办', category: 'figure', limit: 1, offset: products.nextOffset });
  assert.equal(next.nextOffset, null);
  assert.notEqual(products.products[0].id, next.products[0].id);

  const input = { requestId: 'purchase-fig-a-1', productId: product.id, kind: 'preorder', shop: '店', depositCents: 1001 };
  const [a, b] = await Promise.all([call('record_purchase', input, write), call('record_purchase', input, write)]);
  assert.deepEqual(a, b);
  assert.equal(a.totalCents, 1001);
  await call('record_purchase', { ...input, productId: other.id }, write, 'idempotency_conflict');
  await call('record_purchase', { ...input, depositCents: 2 }, write, 'idempotency_conflict');
  await call('record_purchase', { ...input, depositCents: 1.5 }, write, 'invalid_input');
  await call('record_purchase', { ...input, amountCents: 500 }, write, 'invalid_input');
  await call('record_purchase', { productId: other.id, kind: 'preorder', shop: '店', depositCents: 1001, balanceCents: 0 }, write);
  const regular = await call('record_purchase', { productId: other.id, shop: '店', kind: 'regular', amountCents: 0 }, write);
  const pending = await call('list_purchases', { status: 'pending', productId: null });
  assert.equal(pending.purchases.length, 3);
  const missing = await call('list_purchases', { missingBalanceOnly: true });
  assert.deepEqual(missing.purchases.map(p => [p.id, p.productName, p.balanceCents]), [[a.id, fields.name, null]]);

  // record_balance can record AND correct a typo while purchase is pending.
  const balance = { purchaseId: a.id, balanceCents: 2002 };
  const paid = await call('record_balance', balance, write);
  assert.equal(paid.totalCents, 3003);
  assert.deepEqual(await call('record_balance', balance, write), paid);
  const corrected = await call('record_balance', { purchaseId: a.id, balanceCents: 1999 }, write);
  assert.equal(corrected.totalCents, 3000);
  await call('record_balance', { ...balance, purchaseId: regular.id }, write, 'not_a_preorder');
  assert.deepEqual((await call('list_purchases', { missingBalanceOnly: true })).purchases, []);
  assert.deepEqual(await call('record_purchase', input, write), corrected); // original key still works after payment changed
  await call('receive_purchase', { purchaseId: a.id, receivedDate: '2026-02-31' }, write, 'invalid_input');
  const received = await call('receive_purchase', { purchaseId: a.id, receivedDate: '2026-03-01' }, write);
  assert.equal(received.status, 'received');
  assert.deepEqual(await call('receive_purchase', { purchaseId: a.id, receivedDate: '2026-03-02' }, write), received);
  assert.deepEqual((await call('list_holdings', {})).holdings.map(h => [h.purchaseId, h.receivedDate]), [[a.id, '2026-03-01']]);
  await call('record_balance', balance, write, 'purchase_closed');
});

test('annual budget rolls over at Beijing midnight without carrying balances or losing history', async () => {
  const pid = randomUUID(), foreign = randomUUID();
  for (const [id, owner] of [[pid, 'owner'], [foreign, 'other']]) {
    await db.prepare("INSERT INTO products(id, owner_id, name, category) VALUES (?, ?, '预算测试', 'game')").bind(id, owner).run();
  }
  const regular = (id, owner, product, at, cents) => db.prepare(`INSERT INTO purchases
    (id, owner_id, product_id, shop, kind, amount_cents, created_at) VALUES (?, ?, ?, '店', 'regular', ?, ?)`).bind(id, owner, product, cents, at);
  const preorder = (id, at, deposit, balance) => db.prepare(`INSERT INTO purchases
    (id, owner_id, product_id, shop, kind, deposit_cents, balance_cents, created_at) VALUES (?, 'owner', ?, '店', 'preorder', ?, ?, ?)`)
    .bind(id, pid, deposit, balance, at);
  const start = '2039-12-31T16:00:00.000Z', last = '2040-12-31T15:59:59.999Z', end = '2040-12-31T16:00:00.000Z';
  const received = randomUUID(), missing = randomUUID(), cancelled = randomUUID();
  await db.batch([
    regular(randomUUID(), 'owner', pid, '2039-12-31T15:59:59.999Z', 888),
    regular(received, 'owner', pid, start, 1_990_000),
    db.prepare("UPDATE purchases SET status = 'received', received_date = '2041-01-02' WHERE id = ?").bind(received),
    preorder(missing, last, 10_001, null), preorder(randomUUID(), last, 0, 0),
    regular(cancelled, 'owner', pid, start, 10_000),
    db.prepare("UPDATE purchases SET status = 'cancelled' WHERE id = ?").bind(cancelled),
    regular(randomUUID(), 'other', foreign, start, 123),
  ]);
  const previous = await call('get_annual_budget', { year: 2040 });
  assert.deepEqual(previous, { year: 2040, timeZone: 'UTC+08:00', from: start, toExclusive: end, basis: 'order_created_at', currency: 'CNY',
    budgetCents: 2_000_000, recordedCents: 2_000_001, balanceAdjustmentCents: 0, remainingCents: -1, orderCount: 3, missingBalanceCount: 1 });
  assert.deepEqual(await getAnnualBudget(db, 'owner', {}, Date.parse(last)), previous);
  const fresh = await getAnnualBudget(db, 'owner', {}, Date.parse(end));
  assert.equal(fresh.year, 2041);
  assert.equal(fresh.recordedCents, 0);
  assert.equal(fresh.remainingCents, 2_000_000);
  await db.batch([regular(randomUUID(), 'owner', pid, end, 100)]);
  await call('record_balance', { purchaseId: missing, balanceCents: 99 }, write);
  assert.equal((await call('get_annual_budget', { year: 2041 })).remainingCents, 1_999_900);
  const revised = await call('get_annual_budget', { year: 2040 });
  assert.equal(revised.remainingCents, -100);
  assert.equal(revised.missingBalanceCount, 0);
  assert.equal((await call('get_annual_budget', {})).budgetCents, 2_000_000);
  for (const args of [{ year: '2040' }, { year: 2040.5 }, { year: 99 }]) {
    await call('get_annual_budget', args, read, 'invalid_input');
  }
  // Extra ownerId field is ignored and still returns owner's budget, never other's.
  assert.equal((await call('get_annual_budget', { year: 2040, ownerId: 'other' })).recordedCents, 2_000_100);
});

test('tools never trust a supplied owner or allow targeting another owner by id', async () => {
  const productId = randomUUID(), purchaseId = randomUUID();
  await db.prepare("INSERT INTO products(id, owner_id, name, category) VALUES (?, 'other', 'private', 'game')").bind(productId).run();
  await db.prepare("INSERT INTO purchases(id, owner_id, product_id, kind, shop, deposit_cents) VALUES (?, 'other', ?, 'preorder', 'private', 99)").bind(purchaseId, productId).run();
  assert.deepEqual((await call('list_products', { query: 'private', ownerId: 'other' })).products, []);
  assert.deepEqual((await call('list_purchases', { productId })).purchases, []);
  await call('get_product', { productId }, read, 'not_found');
  await call('list_purchases', { limit: 51 }, read, 'invalid_input');
  await call('record_purchase', { productId, kind: 'regular', shop: '店', amountCents: 1 }, write, 'not_found');
  await call('receive_purchase', { purchaseId, receivedDate: '2026-03-01' }, write, 'not_found');
  await call('record_balance', { purchaseId, balanceCents: 0 }, write, 'not_found');
  const notify = await post({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'create_product', arguments: { name: 'not-created', category: 'game' } } }, write);
  assert.equal(notify.status, 202);
  assert.deepEqual((await call('list_products', { query: 'not-created' })).products, []);
});
