import { getAnnualBudget } from './budget.js';
import { ApiError, date, invalid, parseProduct, parsePurchase } from './input.js';
import { closePurchase, createProduct, createPurchase, viewProduct, viewPurchase } from './ledger.js';

const text = { type: 'string', minLength: 1, maxLength: 200 };
const uuid = { type: 'string', pattern: '^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$' };
const requestId = { type: 'string', minLength: 1, maxLength: 128, description: '可选幂等键；重试同一次创建时复用相同值可避免重复写入。' };
const cents = { type: 'integer', minimum: 0, maximum: 1_000_000_000_000, description: 'CNY 整数分，不是元。' };
const category = { type: 'string', enum: ['electronics', 'game', 'figure'] };
const paging = {
  limit: { type: 'integer', minimum: 1, maximum: 50, description: '默认 20。' },
  offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: '用上次返回的 nextOffset 读下一页。' },
};

async function page(db, query, bindings, { limit = 20, offset = 0 }, key, project = row => row) {
  const { results } = await db.prepare(`${query} LIMIT ? OFFSET ?`).bind(...bindings, limit + 1, offset).all();
  return { [key]: results.slice(0, limit).map(project), nextOffset: results.length > limit ? offset + limit : null };
}

function listProducts(db, owner, args) {
  const { category = null, query = '' } = args;
  return page(db, `SELECT id, name, category, target_price_cents AS targetPriceCents FROM products
    WHERE owner_id = ? AND (? IS NULL OR category = ?) AND instr(lower(name), lower(?)) > 0
    ORDER BY created_at DESC, id`, [owner, category, category, query.trim()], args, 'products');
}

function listPurchases(db, owner, args) {
  const { status = null, productId = null, missingBalanceOnly = false } = args;
  if (missingBalanceOnly && status && status !== 'pending') invalid('status');
  return page(db, `SELECT o.*, p.name FROM purchases o JOIN products p ON p.owner_id = o.owner_id AND p.id = o.product_id
    WHERE o.owner_id = ? AND (? IS NULL OR o.status = ?) AND (? IS NULL OR o.product_id = ?)
    ${missingBalanceOnly ? "AND o.kind = 'preorder' AND o.status = 'pending' AND o.balance_cents IS NULL" : ''}
    ORDER BY o.created_at DESC, o.id`, [owner, status, status, productId, productId], args, 'purchases',
  row => ({ ...viewPurchase(row), productName: row.name }));
}

async function recordBalance(db, owner, { purchaseId, balanceCents }) {
  const row = await db.prepare(`UPDATE purchases SET balance_cents = ? WHERE owner_id = ? AND id = ?
    AND kind = 'preorder' AND status = 'pending' RETURNING *`).bind(balanceCents, owner, purchaseId).first();
  if (row) return viewPurchase(row);
  const current = await db.prepare('SELECT * FROM purchases WHERE owner_id = ? AND id = ?').bind(owner, purchaseId).first();
  if (!current) throw new ApiError(404, 'not_found');
  if (current.status !== 'pending') throw new ApiError(409, 'purchase_closed');
  if (current.kind !== 'preorder') throw new ApiError(409, 'not_a_preorder');
  return viewPurchase(current);
}

function tool(name, description, properties, required, readOnly, run) {
  return { run, info: { name, description, inputSchema: { type: 'object', properties, required },
    annotations: { readOnlyHint: readOnly, idempotentHint: true, openWorldHint: false } } };
}

const tools = [
  tool('list_products', '按名称片段、分类查找商品。重名时让用户选择，不猜 ID。', {
    query: { type: 'string', maxLength: 200, description: '名称关键词，留空查全部。' }, category, ...paging,
  }, [], true, listProducts),
  tool('get_product', '按已选 ID 查看商品详情。', { productId: uuid }, ['productId'], true, async (db, owner, { productId }) => {
    const row = await db.prepare('SELECT * FROM products WHERE owner_id = ? AND id = ?').bind(owner, productId).first();
    if (!row) throw new ApiError(404, 'not_found');
    return viewProduct(row);
  }),
  tool('list_purchases', '跨商品查询购买记录，返回商品名、订单 ID、店铺、金额和状态。', {
    productId: uuid, status: { type: 'string', enum: ['pending', 'received', 'cancelled'] },
    missingBalanceOnly: { type: 'boolean', description: '仅待收货且尾款尚未登记的预订；已登记 0 分不属于此类，并非推算欠款。' }, ...paging,
  }, [], true, listPurchases),
  tool('get_annual_budget', '查年度预算、已登记金额和余额。按北京时间的订单创建年份统计，排除已取消订单；不是按付款日统计的现金支出。余额含该年的对账调整，调整不算消费；余额为负表示超预算。', {
    year: { type: 'integer', minimum: 1000, maximum: 9999, description: '四位公历年份；省略查北京时间今年。' },
  }, [], true, getAnnualBudget),
  tool('list_holdings', '查询已收货入库的持有物。', paging, [], true, (db, owner, args) => page(db,
    `SELECT h.id, h.product_id AS productId, h.purchase_id AS purchaseId, h.received_date AS receivedDate, p.name, p.category
     FROM holdings h JOIN products p ON p.owner_id = h.owner_id AND p.id = h.product_id
     WHERE h.owner_id = ? ORDER BY h.received_date DESC, h.id`, [owner], args, 'holdings')),
  tool('create_product', '先查重，再新建商品。不会向商店下单。', {
    requestId, name: text, category,
    link: { type: 'string', maxLength: 2048 },
    targetPriceCents: cents,
    tags: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 50 }, maxItems: 30 },
    interestReason: { type: 'string', maxLength: 2000 },
  }, ['name', 'category'], false, (db, owner, { requestId, ...fields }) => createProduct(db, owner, parseProduct(fields), requestId)),
  tool('record_purchase', '登记已发生的购买，不付款。regular 填 amountCents；preorder 填 depositCents，尾款未知就省略 balanceCents。', {
    requestId, productId: uuid, kind: { type: 'string', enum: ['regular', 'preorder'] }, shop: text, amountCents: cents, depositCents: cents, balanceCents: cents,
  }, ['productId', 'kind', 'shop'], false, (db, owner, { requestId, productId, ...fields }) => createPurchase(db, owner, productId, parsePurchase(fields), requestId)),
  tool('record_balance', '给选定的待收货预订登记或更正尾款，不扣款。', { purchaseId: uuid, balanceCents: cents },
    ['purchaseId', 'balanceCents'], false, recordBalance),
  tool('receive_purchase', '仅在用户确认收到选定订单后调用。需要明确订单 ID 和实际收货日期；确认后不能撤销。', {
    purchaseId: uuid, receivedDate: { type: 'string', format: 'date' },
  }, ['purchaseId', 'receivedDate'], false, (db, owner, args) => closePurchase(db, owner, args.purchaseId, 'received', date(args.receivedDate, 'receivedDate'))),
];

export function availableTools(canWrite) {
  return tools.filter(tool => canWrite || tool.info.annotations.readOnlyHint);
}

const uuidFields = new Set(['productId', 'purchaseId']);

export function runTool(tool, db, args) {
  const { properties, required } = tool.info.inputSchema;
  const requiredSet = new Set(required);
  const cleaned = {};

  for (const [key, raw] of Object.entries(args)) {
    if (!Object.hasOwn(properties, key)) continue; // Ignore extra keys; never accept caller identity.
    const field = properties[key];
    // Optional fields passed as null or blank string by LLMs are treated as omitted.
    if (raw === undefined || raw === null) continue;
    if (field.type === 'string' && typeof raw === 'string' && !raw.trim() && !requiredSet.has(key)) continue;

    if (field.type === 'integer') {
      if (!Number.isSafeInteger(raw) || raw < field.minimum || raw > field.maximum) invalid(key);
      cleaned[key] = raw;
    } else if (field.type === 'array') {
      if (!Array.isArray(raw) || raw.length > (field.maxItems ?? Infinity)) invalid(key);
      const itemMax = field.items?.maxLength ?? Infinity;
      const normalized = [];
      for (const item of raw) {
        if (typeof item !== 'string' || !item.trim() || item.trim().length > itemMax) invalid(key);
        normalized.push(item.trim());
      }
      cleaned[key] = normalized;
    } else if (field.type === 'string') {
      if (typeof raw !== 'string') invalid(key);
      const trimmed = raw.trim();
      if (!trimmed || trimmed.length > (field.maxLength ?? Infinity)) invalid(key);
      if (field.pattern && !new RegExp(field.pattern).test(trimmed)) invalid(key);
      if (field.enum && !field.enum.includes(trimmed)) invalid(key);
      cleaned[key] = uuidFields.has(key) ? trimmed.toLowerCase() : trimmed;
    } else if (typeof raw === field.type) {
      cleaned[key] = raw;
    } else {
      invalid(key);
    }
  }

  for (const key of required) if (!Object.hasOwn(cleaned, key)) invalid(key);
  return tool.run(db, 'owner', cleaned); // The deployed catalog's single owner. Never accept an identity from the caller.
}
