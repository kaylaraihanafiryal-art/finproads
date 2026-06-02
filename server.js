const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { URL } = require("node:url");
const { DatabaseSync } = require("node:sqlite");

const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(ROOT_DIR, "public");
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT_DIR, "data");
const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, "sectorseven.sqlite");
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1";

fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA foreign_keys = ON;
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
`);

const PAYMENT_METHODS = new Set(["cash", "qris_cimb", "midtrans"]);
const PAYMENT_STATUSES = new Set(["confirmed", "pending", "failed", "unconfirmed"]);
const STOCK_DIRECTIONS = new Set(["in", "out"]);
const MOVEMENT_TYPES = new Set(["purchase", "adjustment", "sale_usage", "waste", "return"]);

function initDatabase() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ingredients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sku TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      unit TEXT NOT NULL,
      current_stock REAL NOT NULL DEFAULT 0,
      minimum_stock REAL NOT NULL DEFAULT 0,
      cost_per_unit REAL NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS stock_movements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ingredient_id INTEGER NOT NULL,
      direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
      quantity REAL NOT NULL CHECK (quantity > 0),
      unit_cost REAL NOT NULL DEFAULT 0,
      movement_type TEXT NOT NULL CHECK (movement_type IN ('purchase', 'adjustment', 'sale_usage', 'waste', 'return')),
      reference_type TEXT,
      reference_id INTEGER,
      note TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (ingredient_id) REFERENCES ingredients(id) ON DELETE RESTRICT
    );

    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sku TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      category TEXT,
      selling_price REAL NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS recipes (
      product_id INTEGER NOT NULL,
      ingredient_id INTEGER NOT NULL,
      quantity_per_unit REAL NOT NULL CHECK (quantity_per_unit > 0),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (product_id, ingredient_id),
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
      FOREIGN KEY (ingredient_id) REFERENCES ingredients(id) ON DELETE RESTRICT
    );

    CREATE TABLE IF NOT EXISTS sales (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_no TEXT NOT NULL UNIQUE,
      sale_date TEXT NOT NULL,
      customer_name TEXT,
      channel TEXT,
      subtotal REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'void')),
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sale_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sale_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      quantity REAL NOT NULL CHECK (quantity > 0),
      unit_price REAL NOT NULL DEFAULT 0,
      total_price REAL NOT NULL DEFAULT 0,
      FOREIGN KEY (sale_id) REFERENCES sales(id) ON DELETE CASCADE,
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE RESTRICT
    );

    CREATE TABLE IF NOT EXISTS payment_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      sale_id INTEGER,
      invoice_no TEXT,
      method TEXT NOT NULL CHECK (method IN ('cash', 'qris_cimb', 'midtrans')),
      provider_ref TEXT,
      amount REAL NOT NULL CHECK (amount >= 0),
      status TEXT NOT NULL CHECK (status IN ('confirmed', 'pending', 'failed', 'unconfirmed')),
      paid_at TEXT,
      raw_payload TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (sale_id) REFERENCES sales(id) ON DELETE SET NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_events_provider_ref
      ON payment_events(method, provider_ref)
      WHERE provider_ref IS NOT NULL AND provider_ref != '';

    CREATE TABLE IF NOT EXISTS waste_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ingredient_id INTEGER NOT NULL,
      waste_date TEXT NOT NULL,
      quantity REAL NOT NULL CHECK (quantity > 0),
      reason TEXT NOT NULL,
      estimated_cost REAL NOT NULL DEFAULT 0,
      note TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (ingredient_id) REFERENCES ingredients(id) ON DELETE RESTRICT
    );

    CREATE INDEX IF NOT EXISTS idx_sales_sale_date ON sales(sale_date);
    CREATE INDEX IF NOT EXISTS idx_payment_events_sale ON payment_events(sale_id);
    CREATE INDEX IF NOT EXISTS idx_payment_events_invoice ON payment_events(invoice_no);
    CREATE INDEX IF NOT EXISTS idx_stock_movements_ingredient ON stock_movements(ingredient_id);
    CREATE INDEX IF NOT EXISTS idx_waste_events_date ON waste_events(waste_date);
  `);
}

initDatabase();

function nowIso() {
  return new Date().toISOString();
}

function todayStamp() {
  const now = new Date();
  return now.toISOString().slice(0, 10).replaceAll("-", "");
}

function normalizeText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeOptionalText(value) {
  const text = normalizeText(value);
  return text.length ? text : null;
}

function requiredText(value, field) {
  const text = normalizeText(value);
  if (!text) throw badRequest(`${field} wajib diisi.`);
  return text;
}

function numberValue(value, field, { min = null, allowZero = true } = {}) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) throw badRequest(`${field} harus berupa angka.`);
  if (min !== null && numeric < min) throw badRequest(`${field} minimal ${min}.`);
  if (!allowZero && numeric <= 0) throw badRequest(`${field} harus lebih dari 0.`);
  return numeric;
}

function normalizePaymentMethod(method) {
  const value = normalizeText(method).toLowerCase().replaceAll(" ", "_").replaceAll("-", "_");
  const aliases = {
    tunai: "cash",
    cash: "cash",
    qris: "qris_cimb",
    qris_cimb: "qris_cimb",
    cimb_qris: "qris_cimb",
    midtrans: "midtrans",
  };
  const normalized = aliases[value] || value;
  if (!PAYMENT_METHODS.has(normalized)) {
    throw badRequest("Metode pembayaran harus cash, QRIS CIMB, atau Midtrans.");
  }
  return normalized;
}

function normalizePaymentStatus(status) {
  const value = normalizeText(status).toLowerCase().replaceAll(" ", "_").replaceAll("-", "_");
  const aliases = {
    paid: "confirmed",
    settlement: "confirmed",
    capture: "confirmed",
    success: "confirmed",
    settled: "confirmed",
    confirmed: "confirmed",
    pending: "pending",
    challenge: "pending",
    waiting: "pending",
    failed: "failed",
    failure: "failed",
    denied: "failed",
    deny: "failed",
    cancel: "failed",
    cancelled: "failed",
    expired: "failed",
    expire: "failed",
    unconfirmed: "unconfirmed",
    unknown: "unconfirmed",
  };
  const normalized = aliases[value] || value || "unconfirmed";
  if (!PAYMENT_STATUSES.has(normalized)) {
    throw badRequest("Status pembayaran harus confirmed, pending, failed, atau unconfirmed.");
  }
  return normalized;
}

function normalizeDate(value) {
  const text = normalizeText(value);
  if (!text) return nowIso();
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? text : parsed.toISOString();
}

function badRequest(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function notFound(message) {
  const error = new Error(message);
  error.statusCode = 404;
  return error;
}

function conflict(message) {
  const error = new Error(message);
  error.statusCode = 409;
  return error;
}

function withTransaction(callback) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = callback();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function rowById(table, id) {
  return db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
}

function generateSku(prefix, table) {
  let sku;
  do {
    sku = `${prefix}-${Date.now().toString(36).toUpperCase()}-${Math.floor(Math.random() * 999)
      .toString()
      .padStart(3, "0")}`;
  } while (db.prepare(`SELECT id FROM ${table} WHERE sku = ?`).get(sku));
  return sku;
}

function generateInvoiceNo() {
  const prefix = `SS-${todayStamp()}`;
  const latest = db
    .prepare("SELECT invoice_no FROM sales WHERE invoice_no LIKE ? ORDER BY invoice_no DESC LIMIT 1")
    .get(`${prefix}-%`);
  let next = latest ? Number(latest.invoice_no.split("-").pop()) + 1 : 1;
  let invoice = `${prefix}-${String(next).padStart(4, "0")}`;
  while (db.prepare("SELECT id FROM sales WHERE invoice_no = ?").get(invoice)) {
    next += 1;
    invoice = `${prefix}-${String(next).padStart(4, "0")}`;
  }
  return invoice;
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function sendError(res, error) {
  const statusCode = error.statusCode || 500;
  sendJson(res, statusCode, {
    error: statusCode === 500 ? "Terjadi kesalahan server." : error.message,
    detail: process.env.NODE_ENV === "development" ? error.stack : undefined,
  });
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 4 * 1024 * 1024) {
        reject(badRequest("Ukuran request terlalu besar."));
        req.destroy();
      }
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

async function readJson(req) {
  const raw = await readRequestBody(req);
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw badRequest("Body request harus berupa JSON valid.");
  }
}

function serveStatic(req, res, pathname) {
  const requested = pathname === "/" ? "/index.html" : pathname;
  const safePath = path.normalize(decodeURIComponent(requested)).replace(/^(\.\.[/\\])+/, "");
  const filePath = path.resolve(PUBLIC_DIR, `.${safePath}`);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    sendJson(res, 403, { error: "Akses file tidak diizinkan." });
    return;
  }
  fs.readFile(filePath, (error, content) => {
    if (error) {
      fs.readFile(path.join(PUBLIC_DIR, "index.html"), (fallbackError, fallback) => {
        if (fallbackError) sendJson(res, 404, { error: "File tidak ditemukan." });
        else {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(fallback);
        }
      });
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const types = {
      ".html": "text/html; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".js": "application/javascript; charset=utf-8",
      ".json": "application/json; charset=utf-8",
      ".svg": "image/svg+xml",
      ".png": "image/png",
    };
    res.writeHead(200, { "Content-Type": types[ext] || "application/octet-stream" });
    res.end(content);
  });
}

function applyStockMovement({
  ingredientId,
  direction,
  quantity,
  unitCost = null,
  movementType = "adjustment",
  referenceType = null,
  referenceId = null,
  note = null,
}) {
  if (!STOCK_DIRECTIONS.has(direction)) throw badRequest("Arah stok harus in atau out.");
  if (!MOVEMENT_TYPES.has(movementType)) throw badRequest("Tipe mutasi stok tidak valid.");

  const ingredient = rowById("ingredients", ingredientId);
  if (!ingredient) throw notFound("Bahan baku tidak ditemukan.");

  const qty = numberValue(quantity, "Jumlah stok", { min: 0, allowZero: false });
  const cost = unitCost === null || unitCost === "" ? ingredient.cost_per_unit : numberValue(unitCost, "Harga per unit", { min: 0 });
  const currentStock = Number(ingredient.current_stock);

  if (direction === "out" && currentStock + 1e-9 < qty) {
    throw conflict(`Stok ${ingredient.name} tidak cukup. Tersedia ${currentStock} ${ingredient.unit}.`);
  }

  let nextStock = direction === "in" ? currentStock + qty : currentStock - qty;
  let nextCost = Number(ingredient.cost_per_unit);
  if (direction === "in" && cost > 0 && movementType === "purchase") {
    const totalValue = currentStock * nextCost + qty * cost;
    nextCost = nextStock > 0 ? totalValue / nextStock : cost;
  }

  db.prepare(`
    INSERT INTO stock_movements
      (ingredient_id, direction, quantity, unit_cost, movement_type, reference_type, reference_id, note, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(ingredientId, direction, qty, cost, movementType, referenceType, referenceId, normalizeOptionalText(note), nowIso());

  db.prepare(`
    UPDATE ingredients
    SET current_stock = ?, cost_per_unit = ?, updated_at = ?
    WHERE id = ?
  `).run(nextStock, nextCost, nowIso(), ingredientId);
}

function createIngredient(payload) {
  return withTransaction(() => {
    const sku = normalizeOptionalText(payload.sku) || generateSku("MAT", "ingredients");
    const name = requiredText(payload.name, "Nama bahan baku");
    const unit = requiredText(payload.unit, "Satuan");
    const minimumStock = numberValue(payload.minimum_stock ?? 0, "Minimum stok", { min: 0 });
    const costPerUnit = numberValue(payload.cost_per_unit ?? 0, "Harga per unit", { min: 0 });
    const initialStock = numberValue(payload.initial_stock ?? 0, "Stok awal", { min: 0 });

    const result = db.prepare(`
      INSERT INTO ingredients (sku, name, unit, current_stock, minimum_stock, cost_per_unit, created_at, updated_at)
      VALUES (?, ?, ?, 0, ?, ?, ?, ?)
    `).run(sku, name, unit, minimumStock, costPerUnit, nowIso(), nowIso());

    if (initialStock > 0) {
      applyStockMovement({
        ingredientId: Number(result.lastInsertRowid),
        direction: "in",
        quantity: initialStock,
        unitCost: costPerUnit,
        movementType: "purchase",
        referenceType: "opening_stock",
        note: "Saldo awal persediaan",
      });
    }

    return rowById("ingredients", Number(result.lastInsertRowid));
  });
}

function updateIngredient(id, payload) {
  const ingredient = rowById("ingredients", id);
  if (!ingredient) throw notFound("Bahan baku tidak ditemukan.");

  const name = requiredText(payload.name ?? ingredient.name, "Nama bahan baku");
  const unit = requiredText(payload.unit ?? ingredient.unit, "Satuan");
  const minimumStock = numberValue(payload.minimum_stock ?? ingredient.minimum_stock, "Minimum stok", { min: 0 });
  const costPerUnit = numberValue(payload.cost_per_unit ?? ingredient.cost_per_unit, "Harga per unit", { min: 0 });

  db.prepare(`
    UPDATE ingredients
    SET name = ?, unit = ?, minimum_stock = ?, cost_per_unit = ?, updated_at = ?
    WHERE id = ?
  `).run(name, unit, minimumStock, costPerUnit, nowIso(), id);

  return rowById("ingredients", id);
}

function listInventory() {
  return db.prepare(`
    SELECT *,
      CASE WHEN current_stock <= minimum_stock THEN 1 ELSE 0 END AS is_low_stock,
      ROUND(current_stock * cost_per_unit, 2) AS inventory_value
    FROM ingredients
    ORDER BY is_low_stock DESC, name ASC
  `).all();
}

function listStockMovements(limit = 100) {
  return db.prepare(`
    SELECT sm.*, i.sku, i.name AS ingredient_name, i.unit
    FROM stock_movements sm
    JOIN ingredients i ON i.id = sm.ingredient_id
    ORDER BY sm.created_at DESC, sm.id DESC
    LIMIT ?
  `).all(limit);
}

function createProduct(payload, id = null) {
  return withTransaction(() => {
    const existingProduct = id ? rowById("products", id) : null;
    const sku = normalizeOptionalText(payload.sku) || existingProduct?.sku || generateSku("PRD", "products");
    const name = requiredText(payload.name, "Nama produk");
    const category = normalizeOptionalText(payload.category);
    const sellingPrice = numberValue(payload.selling_price ?? 0, "Harga jual", { min: 0 });
    const recipe = Array.isArray(payload.recipe) ? payload.recipe : [];

    let productId = id;
    if (id) {
      if (!existingProduct) throw notFound("Produk tidak ditemukan.");
      db.prepare(`
        UPDATE products
        SET sku = ?, name = ?, category = ?, selling_price = ?, is_active = ?, updated_at = ?
        WHERE id = ?
      `).run(sku, name, category, sellingPrice, payload.is_active === false ? 0 : 1, nowIso(), id);
      db.prepare("DELETE FROM recipes WHERE product_id = ?").run(id);
    } else {
      const result = db.prepare(`
        INSERT INTO products (sku, name, category, selling_price, is_active, created_at, updated_at)
        VALUES (?, ?, ?, ?, 1, ?, ?)
      `).run(sku, name, category, sellingPrice, nowIso(), nowIso());
      productId = Number(result.lastInsertRowid);
    }

    for (const item of recipe) {
      const ingredientId = Number(item.ingredient_id);
      if (!rowById("ingredients", ingredientId)) throw badRequest("Bahan pada resep tidak ditemukan.");
      const qty = numberValue(item.quantity_per_unit, "Takaran resep", { min: 0, allowZero: false });
      db.prepare(`
        INSERT INTO recipes (product_id, ingredient_id, quantity_per_unit, created_at)
        VALUES (?, ?, ?, ?)
      `).run(productId, ingredientId, qty, nowIso());
    }

    return getProduct(productId);
  });
}

function getProduct(id) {
  const product = rowById("products", id);
  if (!product) return null;
  product.recipe = db.prepare(`
    SELECT r.ingredient_id, r.quantity_per_unit, i.name, i.unit, i.sku
    FROM recipes r
    JOIN ingredients i ON i.id = r.ingredient_id
    WHERE r.product_id = ?
    ORDER BY i.name ASC
  `).all(id);
  return product;
}

function listProducts() {
  const products = db.prepare("SELECT * FROM products ORDER BY is_active DESC, name ASC").all();
  return products.map((product) => ({
    ...product,
    recipe: db.prepare(`
      SELECT r.ingredient_id, r.quantity_per_unit, i.name, i.unit, i.sku
      FROM recipes r
      JOIN ingredients i ON i.id = r.ingredient_id
      WHERE r.product_id = ?
      ORDER BY i.name ASC
    `).all(product.id),
  }));
}

function getRecipeRequirements(items) {
  const requirements = new Map();
  for (const item of items) {
    const productId = Number(item.product_id);
    const product = rowById("products", productId);
    if (!product || !product.is_active) throw badRequest("Produk pada transaksi tidak ditemukan atau tidak aktif.");
    const quantity = numberValue(item.quantity, "Qty produk", { min: 0, allowZero: false });
    const recipeRows = db.prepare(`
      SELECT r.ingredient_id, r.quantity_per_unit, i.name, i.unit, i.current_stock, i.cost_per_unit
      FROM recipes r
      JOIN ingredients i ON i.id = r.ingredient_id
      WHERE r.product_id = ?
    `).all(productId);

    for (const recipe of recipeRows) {
      const required = Number(recipe.quantity_per_unit) * quantity;
      const existing = requirements.get(recipe.ingredient_id) || {
        ingredient_id: recipe.ingredient_id,
        name: recipe.name,
        unit: recipe.unit,
        current_stock: Number(recipe.current_stock),
        cost_per_unit: Number(recipe.cost_per_unit),
        required: 0,
      };
      existing.required += required;
      requirements.set(recipe.ingredient_id, existing);
    }
  }
  return [...requirements.values()];
}

function createSale(payload) {
  return withTransaction(() => {
    const rawItems = Array.isArray(payload.items) ? payload.items : [];
    if (!rawItems.length) throw badRequest("Transaksi wajib memiliki minimal satu produk.");

    const items = rawItems.map((item) => {
      const product = rowById("products", Number(item.product_id));
      if (!product || !product.is_active) throw badRequest("Produk pada transaksi tidak ditemukan atau tidak aktif.");
      const quantity = numberValue(item.quantity, "Qty produk", { min: 0, allowZero: false });
      const unitPrice = item.unit_price === undefined || item.unit_price === null || item.unit_price === ""
        ? Number(product.selling_price)
        : numberValue(item.unit_price, "Harga produk", { min: 0 });
      return {
        product_id: product.id,
        product_name: product.name,
        quantity,
        unit_price: unitPrice,
        total_price: quantity * unitPrice,
      };
    });

    const requirements = getRecipeRequirements(items);
    for (const requirement of requirements) {
      if (requirement.current_stock + 1e-9 < requirement.required) {
        throw conflict(`Stok ${requirement.name} tidak cukup. Butuh ${requirement.required} ${requirement.unit}, tersedia ${requirement.current_stock} ${requirement.unit}.`);
      }
    }

    const invoiceNo = normalizeOptionalText(payload.invoice_no) || generateInvoiceNo();
    const saleDate = normalizeDate(payload.sale_date);
    const subtotal = items.reduce((sum, item) => sum + item.total_price, 0);

    const saleResult = db.prepare(`
      INSERT INTO sales (invoice_no, sale_date, customer_name, channel, subtotal, status, notes, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'posted', ?, ?, ?)
    `).run(
      invoiceNo,
      saleDate,
      normalizeOptionalText(payload.customer_name),
      normalizeOptionalText(payload.channel),
      subtotal,
      normalizeOptionalText(payload.notes),
      nowIso(),
      nowIso()
    );

    const saleId = Number(saleResult.lastInsertRowid);

    for (const item of items) {
      db.prepare(`
        INSERT INTO sale_items (sale_id, product_id, quantity, unit_price, total_price)
        VALUES (?, ?, ?, ?, ?)
      `).run(saleId, item.product_id, item.quantity, item.unit_price, item.total_price);
    }

    for (const requirement of requirements) {
      applyStockMovement({
        ingredientId: requirement.ingredient_id,
        direction: "out",
        quantity: requirement.required,
        unitCost: requirement.cost_per_unit,
        movementType: "sale_usage",
        referenceType: "sale",
        referenceId: saleId,
        note: invoiceNo,
      });
    }

    db.prepare("UPDATE payment_events SET sale_id = ? WHERE sale_id IS NULL AND invoice_no = ?").run(saleId, invoiceNo);

    const payments = Array.isArray(payload.payments) ? payload.payments : [];
    for (const payment of payments) {
      const amount = numberValue(payment.amount ?? subtotal, "Nominal pembayaran", { min: 0 });
      if (amount <= 0) continue;
      insertPaymentEvent({
        sale_id: saleId,
        invoice_no: invoiceNo,
        method: payment.method,
        provider_ref: payment.provider_ref,
        amount,
        status: payment.status || (normalizePaymentMethod(payment.method) === "cash" ? "confirmed" : "unconfirmed"),
        paid_at: payment.paid_at || saleDate,
        raw_payload: payment.raw_payload,
      });
    }

    return getSale(saleId);
  });
}

function insertPaymentEvent(payload) {
  const invoiceNo = normalizeOptionalText(payload.invoice_no);
  let saleId = payload.sale_id ? Number(payload.sale_id) : null;
  if (!saleId && invoiceNo) {
    const sale = db.prepare("SELECT id FROM sales WHERE invoice_no = ?").get(invoiceNo);
    saleId = sale ? sale.id : null;
  }

  const method = normalizePaymentMethod(payload.method);
  const providerRef = normalizeOptionalText(payload.provider_ref);
  const amount = numberValue(payload.amount, "Nominal pembayaran", { min: 0 });
  const status = normalizePaymentStatus(payload.status);
  const paidAt = payload.paid_at ? normalizeDate(payload.paid_at) : null;
  const rawPayload = typeof payload.raw_payload === "object"
    ? JSON.stringify(payload.raw_payload)
    : normalizeOptionalText(payload.raw_payload);

  if (providerRef) {
    const existing = db
      .prepare("SELECT id FROM payment_events WHERE method = ? AND provider_ref = ?")
      .get(method, providerRef);
    if (existing) {
      db.prepare(`
        UPDATE payment_events
        SET sale_id = ?, invoice_no = ?, amount = ?, status = ?, paid_at = ?, raw_payload = ?, updated_at = ?
        WHERE id = ?
      `).run(saleId, invoiceNo, amount, status, paidAt, rawPayload, nowIso(), existing.id);
      return rowById("payment_events", existing.id);
    }
  }

  const result = db.prepare(`
    INSERT INTO payment_events
      (sale_id, invoice_no, method, provider_ref, amount, status, paid_at, raw_payload, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(saleId, invoiceNo, method, providerRef, amount, status, paidAt, rawPayload, nowIso(), nowIso());
  return rowById("payment_events", Number(result.lastInsertRowid));
}

function getSale(id) {
  const sale = rowById("sales", id);
  if (!sale) return null;
  sale.items = db.prepare(`
    SELECT si.*, p.name AS product_name, p.sku AS product_sku
    FROM sale_items si
    JOIN products p ON p.id = si.product_id
    WHERE si.sale_id = ?
    ORDER BY si.id ASC
  `).all(id);
  sale.payments = db.prepare(`
    SELECT * FROM payment_events
    WHERE sale_id = ?
    ORDER BY created_at DESC, id DESC
  `).all(id);
  return { ...sale, reconciliation: buildReconciliationForSale(sale.id) };
}

function listSales(limit = 100) {
  const sales = db.prepare(`
    SELECT *
    FROM sales
    ORDER BY sale_date DESC, id DESC
    LIMIT ?
  `).all(limit);
  return sales.map((sale) => getSale(sale.id));
}

function paymentSummaryRows(whereSql = "", params = [], limit = null) {
  const limitSql = limit ? "LIMIT ?" : "";
  const queryParams = limit ? [...params, limit] : params;
  return db.prepare(`
    SELECT
      s.id,
      s.invoice_no,
      s.sale_date,
      s.customer_name,
      s.channel,
      s.subtotal,
      COALESCE(SUM(CASE WHEN pe.status = 'confirmed' THEN pe.amount ELSE 0 END), 0) AS confirmed_amount,
      COALESCE(SUM(CASE WHEN pe.status IN ('pending', 'unconfirmed') THEN pe.amount ELSE 0 END), 0) AS pending_amount,
      COALESCE(SUM(CASE WHEN pe.status = 'failed' THEN pe.amount ELSE 0 END), 0) AS failed_amount,
      SUM(CASE WHEN pe.status = 'failed' THEN 1 ELSE 0 END) AS failed_count,
      COUNT(pe.id) AS payment_count
    FROM sales s
    LEFT JOIN payment_events pe ON pe.sale_id = s.id
    WHERE s.status != 'void'
      ${whereSql}
    GROUP BY s.id
    ORDER BY s.sale_date DESC, s.id DESC
    ${limitSql}
  `).all(...queryParams);
}

function enrichReconciliation(row) {
  const subtotal = Number(row.subtotal || 0);
  const confirmed = Number(row.confirmed_amount || 0);
  const pending = Number(row.pending_amount || 0);
  const failed = Number(row.failed_amount || 0);
  const outstanding = Math.max(0, subtotal - confirmed);
  const matched = Math.abs(confirmed - subtotal) <= 0.01 && subtotal > 0;
  let paymentStatus = "unpaid";
  if (matched) paymentStatus = "confirmed";
  else if (confirmed > 0) paymentStatus = "partial";
  else if (pending > 0) paymentStatus = "pending";
  else if (failed > 0) paymentStatus = "failed";

  let reconciliationStatus = "unreconciled";
  if (matched) reconciliationStatus = "matched";
  else if (confirmed > 0 || failed > 0) reconciliationStatus = "mismatch";
  else if (pending > 0) reconciliationStatus = "pending";

  return {
    ...row,
    confirmed_amount: confirmed,
    pending_amount: pending,
    failed_amount: failed,
    outstanding_amount: outstanding,
    payment_status: paymentStatus,
    reconciliation_status: reconciliationStatus,
  };
}

function buildReconciliationForSale(saleId) {
  const rows = paymentSummaryRows("AND s.id = ?", [saleId], 1);
  return rows.length ? enrichReconciliation(rows[0]) : null;
}

function listReconciliation(limit = 200) {
  const sales = paymentSummaryRows("", [], limit).map(enrichReconciliation);
  const unmatchedPayments = db.prepare(`
    SELECT *
    FROM payment_events
    WHERE sale_id IS NULL
    ORDER BY created_at DESC, id DESC
    LIMIT 100
  `).all();
  return { sales, unmatched_payments: unmatchedPayments };
}

function linkPaymentEvent(id, payload) {
  const payment = rowById("payment_events", id);
  if (!payment) throw notFound("Payment event tidak ditemukan.");
  const invoiceNo = requiredText(payload.invoice_no, "Nomor invoice");
  const sale = db.prepare("SELECT id FROM sales WHERE invoice_no = ?").get(invoiceNo);
  if (!sale) throw notFound("Invoice tidak ditemukan.");
  db.prepare(`
    UPDATE payment_events
    SET sale_id = ?, invoice_no = ?, updated_at = ?
    WHERE id = ?
  `).run(sale.id, invoiceNo, nowIso(), id);
  return rowById("payment_events", id);
}

function createWaste(payload) {
  return withTransaction(() => {
    const ingredientId = Number(payload.ingredient_id);
    const ingredient = rowById("ingredients", ingredientId);
    if (!ingredient) throw notFound("Bahan baku tidak ditemukan.");
    const quantity = numberValue(payload.quantity, "Jumlah waste", { min: 0, allowZero: false });
    if (Number(ingredient.current_stock) + 1e-9 < quantity) {
      throw conflict(`Stok ${ingredient.name} tidak cukup untuk dicatat sebagai waste.`);
    }
    const reason = requiredText(payload.reason, "Alasan waste");
    const wasteDate = normalizeDate(payload.waste_date);
    const estimatedCost = quantity * Number(ingredient.cost_per_unit || 0);

    const result = db.prepare(`
      INSERT INTO waste_events (ingredient_id, waste_date, quantity, reason, estimated_cost, note, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(ingredientId, wasteDate, quantity, reason, estimatedCost, normalizeOptionalText(payload.note), nowIso());

    applyStockMovement({
      ingredientId,
      direction: "out",
      quantity,
      unitCost: ingredient.cost_per_unit,
      movementType: "waste",
      referenceType: "waste",
      referenceId: Number(result.lastInsertRowid),
      note: reason,
    });

    return rowById("waste_events", Number(result.lastInsertRowid));
  });
}

function listWaste(limit = 100) {
  return db.prepare(`
    SELECT we.*, i.name AS ingredient_name, i.unit, i.sku
    FROM waste_events we
    JOIN ingredients i ON i.id = we.ingredient_id
    ORDER BY we.waste_date DESC, we.id DESC
    LIMIT ?
  `).all(limit);
}

function parseCsv(text) {
  const rows = [];
  let current = "";
  let row = [];
  let quoted = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];
    if (char === '"' && quoted && next === '"') {
      current += '"';
      index += 1;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (char === "," && !quoted) {
      row.push(current.trim());
      current = "";
    } else if ((char === "\n" || char === "\r") && !quoted) {
      if (char === "\r" && next === "\n") index += 1;
      row.push(current.trim());
      if (row.some((cell) => cell !== "")) rows.push(row);
      row = [];
      current = "";
    } else {
      current += char;
    }
  }

  row.push(current.trim());
  if (row.some((cell) => cell !== "")) rows.push(row);
  if (!rows.length) return [];

  const headers = rows.shift().map((header) => header.trim().toLowerCase());
  return rows.map((cells) => {
    const record = {};
    headers.forEach((header, index) => {
      record[header] = cells[index] || "";
    });
    return record;
  });
}

function importPaymentCsv(payload) {
  const csv = requiredText(payload.csv, "CSV pembayaran");
  const records = parseCsv(csv);
  const result = { imported: 0, matched: 0, unlinked: 0, errors: [] };

  withTransaction(() => {
    records.forEach((record, index) => {
      try {
        const payment = insertPaymentEvent({
          invoice_no: record.invoice_no || record.invoice || record.order_id,
          method: record.method || record.payment_method || payload.method,
          provider_ref: record.provider_ref || record.transaction_id || record.reference,
          amount: record.amount || record.gross_amount || record.nominal,
          status: record.status || record.transaction_status || payload.status,
          paid_at: record.paid_at || record.transaction_time || record.date,
          raw_payload: JSON.stringify(record),
        });
        result.imported += 1;
        if (payment.sale_id) result.matched += 1;
        else result.unlinked += 1;
      } catch (error) {
        result.errors.push({ row: index + 2, message: error.message });
      }
    });
  });

  return result;
}

function dateWhere(query, alias, field) {
  const where = [];
  const params = [];
  const start = query.searchParams.get("start");
  const end = query.searchParams.get("end");
  if (start) {
    where.push(`AND ${alias}.${field} >= ?`);
    params.push(new Date(`${start}T00:00:00`).toISOString());
  }
  if (end) {
    where.push(`AND ${alias}.${field} <= ?`);
    params.push(new Date(`${end}T23:59:59`).toISOString());
  }
  return { sql: where.join(" "), params };
}

function getDashboard() {
  const reconciliation = listReconciliation(500).sales;
  const inventory = listInventory();
  const lowStock = inventory.filter((item) => item.is_low_stock);
  const currentMonth = new Date().toISOString().slice(0, 7);
  const wasteMonth = db.prepare(`
    SELECT COALESCE(SUM(estimated_cost), 0) AS cost, COALESCE(SUM(quantity), 0) AS quantity, COUNT(*) AS count
    FROM waste_events
    WHERE substr(waste_date, 1, 7) = ?
  `).get(currentMonth);
  const paymentMethods = db.prepare(`
    SELECT method, status, COUNT(*) AS count, COALESCE(SUM(amount), 0) AS amount
    FROM payment_events
    GROUP BY method, status
    ORDER BY method, status
  `).all();
  const topProducts = db.prepare(`
    SELECT p.name, p.sku, COALESCE(SUM(si.quantity), 0) AS quantity, COALESCE(SUM(si.total_price), 0) AS revenue
    FROM sale_items si
    JOIN products p ON p.id = si.product_id
    JOIN sales s ON s.id = si.sale_id
    WHERE s.status != 'void'
    GROUP BY p.id
    ORDER BY quantity DESC, revenue DESC
    LIMIT 5
  `).all();

  const totalSales = reconciliation.reduce((sum, item) => sum + Number(item.subtotal || 0), 0);
  const confirmedCollections = reconciliation.reduce((sum, item) => sum + Number(item.confirmed_amount || 0), 0);
  const outstanding = reconciliation.reduce((sum, item) => sum + Number(item.outstanding_amount || 0), 0);
  const needsVerification = reconciliation.filter((item) => item.reconciliation_status !== "matched");
  const unmatchedPayments = db.prepare(`
    SELECT *
    FROM payment_events
    WHERE sale_id IS NULL
    ORDER BY created_at DESC, id DESC
    LIMIT 10
  `).all();

  return {
    generated_at: nowIso(),
    metrics: {
      total_sales: totalSales,
      confirmed_collections: confirmedCollections,
      outstanding_amount: outstanding,
      reconciliation_need_action: needsVerification.length,
      low_stock_count: lowStock.length,
      inventory_value: inventory.reduce((sum, item) => sum + Number(item.inventory_value || 0), 0),
      waste_cost_this_month: Number(wasteMonth.cost || 0),
      waste_quantity_this_month: Number(wasteMonth.quantity || 0),
    },
    reconciliation_attention: needsVerification.slice(0, 10),
    low_stock: lowStock.slice(0, 10),
    waste_this_month: wasteMonth,
    payment_methods: paymentMethods,
    top_products: topProducts,
    unmatched_payments: unmatchedPayments,
  };
}

function getFinanceReport(query) {
  const range = dateWhere(query, "s", "sale_date");
  const reconciliation = paymentSummaryRows(range.sql, range.params, null).map(enrichReconciliation);
  const paymentRange = dateWhere(query, "pe", "paid_at");

  const cogs = db.prepare(`
    SELECT COALESCE(SUM(sm.quantity * sm.unit_cost), 0) AS amount
    FROM stock_movements sm
    JOIN sales s ON s.id = sm.reference_id AND sm.reference_type = 'sale'
    WHERE sm.movement_type = 'sale_usage'
      ${range.sql}
  `).get(...range.params);

  const byMethod = db.prepare(`
    SELECT pe.method, pe.status, COUNT(*) AS count, COALESCE(SUM(pe.amount), 0) AS amount
    FROM payment_events pe
    WHERE 1 = 1
      ${paymentRange.sql}
    GROUP BY pe.method, pe.status
    ORDER BY pe.method, pe.status
  `).all(...paymentRange.params);

  const totalSales = reconciliation.reduce((sum, item) => sum + item.subtotal, 0);
  const confirmedCollections = reconciliation.reduce((sum, item) => sum + item.confirmed_amount, 0);
  const outstanding = reconciliation.reduce((sum, item) => sum + item.outstanding_amount, 0);
  const cogsAmount = Number(cogs.amount || 0);

  return {
    generated_at: nowIso(),
    total_sales: totalSales,
    confirmed_collections: confirmedCollections,
    outstanding_amount: outstanding,
    cogs: cogsAmount,
    gross_margin: totalSales - cogsAmount,
    by_method: byMethod,
    reconciliation,
  };
}

function getOperationsReport(query) {
  const range = dateWhere(query, "s", "sale_date");
  const sales = db.prepare(`
    SELECT COUNT(*) AS count, COALESCE(SUM(subtotal), 0) AS total
    FROM sales s
    WHERE s.status != 'void'
      ${range.sql}
  `).get(...range.params);

  const units = db.prepare(`
    SELECT COALESCE(SUM(si.quantity), 0) AS quantity
    FROM sale_items si
    JOIN sales s ON s.id = si.sale_id
    WHERE s.status != 'void'
      ${range.sql}
  `).get(...range.params);

  const topProducts = db.prepare(`
    SELECT p.name, p.sku, COALESCE(SUM(si.quantity), 0) AS quantity, COALESCE(SUM(si.total_price), 0) AS revenue
    FROM sale_items si
    JOIN products p ON p.id = si.product_id
    JOIN sales s ON s.id = si.sale_id
    WHERE s.status != 'void'
      ${range.sql}
    GROUP BY p.id
    ORDER BY quantity DESC, revenue DESC
    LIMIT 10
  `).all(...range.params);

  const wasteRange = dateWhere(query, "we", "waste_date");
  const waste = db.prepare(`
    SELECT COUNT(*) AS count, COALESCE(SUM(quantity), 0) AS quantity, COALESCE(SUM(estimated_cost), 0) AS cost
    FROM waste_events we
    WHERE 1 = 1
      ${wasteRange.sql}
  `).get(...wasteRange.params);

  const movementCount = db.prepare("SELECT COUNT(*) AS count FROM stock_movements").get();
  const inventory = listInventory();

  return {
    generated_at: nowIso(),
    sales_count: Number(sales.count || 0),
    sales_total: Number(sales.total || 0),
    units_sold: Number(units.quantity || 0),
    average_ticket: Number(sales.count || 0) ? Number(sales.total || 0) / Number(sales.count) : 0,
    waste,
    stock_movement_count: Number(movementCount.count || 0),
    low_stock_count: inventory.filter((item) => item.is_low_stock).length,
    top_products: topProducts,
  };
}

async function handleApi(req, res, parsedUrl) {
  const parts = parsedUrl.pathname.split("/").filter(Boolean);
  const resource = parts[1];
  const id = parts[2] ? Number(parts[2]) : null;

  if (resource === "health" && req.method === "GET") {
    sendJson(res, 200, { ok: true, database: DB_PATH, generated_at: nowIso() });
    return;
  }

  if (resource === "meta" && req.method === "GET") {
    sendJson(res, 200, {
      payment_methods: ["cash", "qris_cimb", "midtrans"],
      payment_statuses: ["confirmed", "pending", "failed", "unconfirmed"],
      database_path: DB_PATH,
    });
    return;
  }

  if (resource === "dashboard" && req.method === "GET") {
    sendJson(res, 200, getDashboard());
    return;
  }

  if (resource === "inventory") {
    if (req.method === "GET") {
      sendJson(res, 200, listInventory());
      return;
    }
    if (req.method === "POST") {
      sendJson(res, 201, createIngredient(await readJson(req)));
      return;
    }
    if (req.method === "PUT" && id) {
      sendJson(res, 200, updateIngredient(id, await readJson(req)));
      return;
    }
  }

  if (resource === "stock-movements") {
    if (req.method === "GET") {
      sendJson(res, 200, listStockMovements());
      return;
    }
    if (req.method === "POST") {
      const payload = await readJson(req);
      const movement = withTransaction(() => {
        applyStockMovement({
          ingredientId: Number(payload.ingredient_id),
          direction: requiredText(payload.direction, "Arah stok"),
          quantity: payload.quantity,
          unitCost: payload.unit_cost,
          movementType: payload.movement_type || (payload.direction === "in" ? "purchase" : "adjustment"),
          referenceType: normalizeOptionalText(payload.reference_type),
          note: normalizeOptionalText(payload.note),
        });
        return listStockMovements(1)[0];
      });
      sendJson(res, 201, movement);
      return;
    }
  }

  if (resource === "products") {
    if (req.method === "GET") {
      sendJson(res, 200, listProducts());
      return;
    }
    if (req.method === "POST") {
      sendJson(res, 201, createProduct(await readJson(req)));
      return;
    }
    if (req.method === "PUT" && id) {
      sendJson(res, 200, createProduct(await readJson(req), id));
      return;
    }
  }

  if (resource === "sales") {
    if (req.method === "GET") {
      sendJson(res, 200, listSales());
      return;
    }
    if (req.method === "POST") {
      sendJson(res, 201, createSale(await readJson(req)));
      return;
    }
  }

  if (resource === "payment-events") {
    if (req.method === "GET") {
      sendJson(res, 200, db.prepare(`
        SELECT *
        FROM payment_events
        ORDER BY created_at DESC, id DESC
        LIMIT 200
      `).all());
      return;
    }
    if (req.method === "POST" && id && parts[3] === "link") {
      sendJson(res, 200, linkPaymentEvent(id, await readJson(req)));
      return;
    }
    if (req.method === "POST") {
      const payload = await readJson(req);
      sendJson(res, 201, withTransaction(() => insertPaymentEvent(payload)));
      return;
    }
  }

  if (resource === "reconciliation" && req.method === "GET") {
    sendJson(res, 200, listReconciliation());
    return;
  }

  if (resource === "waste") {
    if (req.method === "GET") {
      sendJson(res, 200, listWaste());
      return;
    }
    if (req.method === "POST") {
      sendJson(res, 201, createWaste(await readJson(req)));
      return;
    }
  }

  if (resource === "reports" && req.method === "GET") {
    if (parts[2] === "finance") {
      sendJson(res, 200, getFinanceReport(parsedUrl));
      return;
    }
    if (parts[2] === "operations") {
      sendJson(res, 200, getOperationsReport(parsedUrl));
      return;
    }
  }

  if (resource === "import" && req.method === "POST" && parts[2] === "payments") {
    sendJson(res, 200, importPaymentCsv(await readJson(req)));
    return;
  }

  sendJson(res, 404, { error: "Endpoint tidak ditemukan." });
}

const server = http.createServer(async (req, res) => {
  try {
    const parsedUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    if (parsedUrl.pathname.startsWith("/api/")) {
      await handleApi(req, res, parsedUrl);
      return;
    }
    if (req.method === "GET") {
      serveStatic(req, res, parsedUrl.pathname);
      return;
    }
    sendJson(res, 405, { error: "Metode tidak didukung." });
  } catch (error) {
    sendError(res, error);
  }
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`Sector Seven system ready at http://${HOST}:${PORT}`);
    console.log(`SQLite database: ${DB_PATH}`);
  });
}

module.exports = { server, db, DB_PATH };
