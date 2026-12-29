import { calculateCrossMarginPosition } from "./cross-margin.js";
import { marketQuote, tradeReserveLock } from "./reserve-risk.js";

import { summarizeOpenTradePnl } from "./trading-performance.js";
import { collectLirtakHedgeHoldingFees } from "./lirtak-live.js";
import { ensureD1Column } from "./d1-schema.js";
export { MarketStream } from "./market-stream.js";

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      "referrer-policy": "strict-origin-when-cross-origin",
      "permissions-policy": "camera=(self), microphone=(), geolocation=()",
      ...headers
    }
  });

const publishMarketPrice = async (env, update) => {
  if (!env.MARKET_STREAM) return false;
  try {
    const id = env.MARKET_STREAM.idFromName("market");
    const stub = env.MARKET_STREAM.get(id);
    const response = await stub.fetch("https://market-stream.internal/publish", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(update)
    });
    if (!response.ok) throw new Error(`stream publish failed: ${response.status}`);
    return true;
  } catch (error) {
    console.error("SYR_TRADER_MARKET_STREAM_PUBLISH_ERROR", error instanceof Error ? error.message : String(error));
    return false;
  }
};

const PBKDF2_ITERATIONS = 100000;
const SESSION_DAYS = 7;
const COOKIE_NAME = "syr_session";

const base64url = (bytes) => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
};

const fromBase64url = (value) => {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
};

const randomToken = (size = 32) => {
  const bytes = crypto.getRandomValues(new Uint8Array(size));
  return base64url(bytes);
};

const sha256 = async (value) => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return base64url(new Uint8Array(digest));
};

const passwordHash = async (password, salt = crypto.getRandomValues(new Uint8Array(16))) => {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations: PBKDF2_ITERATIONS },
    key,
    256
  );
  return `pbkdf2$${PBKDF2_ITERATIONS}$${base64url(salt)}$${base64url(new Uint8Array(bits))}`;
};

const verifyPassword = async (password, stored) => {
  const [algorithm, iterationsText, saltText, expectedText] = String(stored).split("$");
  if (algorithm !== "pbkdf2" || !iterationsText || !saltText || !expectedText) return false;
  const iterations = Number(iterationsText);
  if (!Number.isInteger(iterations) || iterations < 100000 || iterations > 100000) return false;
  const actual = await passwordHashWithParams(password, fromBase64url(saltText), iterations);
  const actualBytes = fromBase64url(actual.split("$")[3]);
  const expectedBytes = fromBase64url(expectedText);
  if (actualBytes.length !== expectedBytes.length) return false;
  let difference = 0;
  for (let i = 0; i < actualBytes.length; i++) difference |= actualBytes[i] ^ expectedBytes[i];
  return difference === 0;
};

const passwordHashWithParams = async (password, salt, iterations) => {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256
  );
  return `pbkdf2$${iterations}$${base64url(salt)}$${base64url(new Uint8Array(bits))}`;
};

const getCookie = (request, name) => {
  const cookie = request.headers.get("Cookie") || "";
  const entry = cookie.split(";").map((part) => part.trim()).find((part) => part.startsWith(name + "="));
  return entry ? entry.slice(name.length + 1) : null;
};

const sessionCookie = (token, maxAge) =>
  `${COOKIE_NAME}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;

const readJson = async (request) => {
  if (!request.headers.get("content-type")?.toLowerCase().includes("application/json")) {
    throw new Error("CONTENT_TYPE");
  }
  const length = Number(request.headers.get("content-length") || 0);
  if (length > 8192) throw new Error("TOO_LARGE");
  return request.json();
};

const createSession = async (db, userId) => {
  const token = randomToken();
  const tokenHash = await sha256(token);
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
  await db.prepare("DELETE FROM sessions WHERE user_id=? AND expires_at<=?").bind(userId,new Date().toISOString()).run();
  await db.prepare(
    "INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)"
  ).bind(crypto.randomUUID(), userId, tokenHash, expiresAt).run();
  return token;
};

const currentUser = async (request, db) => {
  const authorization = String(request.headers.get("Authorization") || "");
  const bearer = authorization.match(/^Bearer\s+(.+)$/i)?.[1]?.trim() || "";
  const token = getCookie(request, COOKIE_NAME) || bearer;
  if (!token || token.length > 128) return null;
  const tokenHash = await sha256(token);
  const result = await db.prepare(
    `SELECT u.id, u.email, u.display_name, u.role, u.status
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = ? AND s.expires_at > ? LIMIT 1`
  ).bind(tokenHash, new Date().toISOString()).first();
  return result || null;
};


const requireSameOrigin = (request, url) => {
  // Enforce browser Origin/Referer when supplied. Keep compatibility with native
  // WebView clients that may omit both headers; session cookies are SameSite=Strict.
  const origin = request.headers.get("Origin");
  if (origin) {
    try { return new URL(origin).origin === url.origin; } catch { return false; }
  }
  const referer = request.headers.get("Referer");
  if (referer) {
    try { return new URL(referer).origin === url.origin; } catch { return false; }
  }
  return true;
};


const ensurePaperSchema = async (db) => {
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS market_instruments (
      id TEXT PRIMARY KEY, symbol TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      quote_symbol TEXT NOT NULL DEFAULT 'USD', is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0,1)),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS market_prices (
      instrument_id TEXT PRIMARY KEY REFERENCES market_instruments(id) ON DELETE CASCADE,
      price_micro INTEGER NOT NULL CHECK(price_micro > 0),
      updated_by TEXT REFERENCES users(id), updated_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS paper_accounts (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      cash_cents INTEGER NOT NULL DEFAULT 1000000 CHECK(cash_cents >= 0),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS paper_positions (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      instrument_id TEXT NOT NULL REFERENCES market_instruments(id) ON DELETE RESTRICT,
      quantity_micro INTEGER NOT NULL DEFAULT 0 CHECK(quantity_micro >= 0),
      PRIMARY KEY(user_id,instrument_id)
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS paper_orders (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      instrument_id TEXT NOT NULL REFERENCES market_instruments(id) ON DELETE RESTRICT,
      side TEXT NOT NULL CHECK(side IN ('buy','sell')), quantity_micro INTEGER NOT NULL CHECK(quantity_micro > 0),
      price_micro INTEGER NOT NULL CHECK(price_micro > 0), total_cents INTEGER NOT NULL CHECK(total_cents > 0),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_paper_orders_user_created ON paper_orders(user_id,created_at)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS paper_trades (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      instrument_id TEXT NOT NULL REFERENCES market_instruments(id) ON DELETE RESTRICT,
      direction TEXT NOT NULL CHECK(direction IN ('long','short')),
      quantity_micro INTEGER NOT NULL CHECK(quantity_micro>0),
      entry_price_micro INTEGER NOT NULL CHECK(entry_price_micro>0),
      leverage INTEGER NOT NULL DEFAULT 1 CHECK(leverage BETWEEN 1 AND 20),
      margin_cents INTEGER NOT NULL CHECK(margin_cents>0),
      margin_asset_symbol TEXT NOT NULL DEFAULT 'SYP' CHECK(margin_asset_symbol IN ('SYP','USD')),
      liquidation_price_micro INTEGER NOT NULL DEFAULT 1 CHECK(liquidation_price_micro>0),
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed','liquidated')),
      opened_at TEXT NOT NULL, closed_at TEXT, exit_price_micro INTEGER, pnl_cents INTEGER
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_paper_trades_user_status ON paper_trades(user_id,status,opened_at)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS paper_limit_orders (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      instrument_id TEXT NOT NULL REFERENCES market_instruments(id) ON DELETE RESTRICT,
      direction TEXT NOT NULL CHECK(direction IN ('long','short')),
      margin_minor INTEGER NOT NULL CHECK(margin_minor>0),
      margin_asset_symbol TEXT NOT NULL CHECK(margin_asset_symbol IN ('SYP','USD')),
      leverage INTEGER NOT NULL CHECK(leverage BETWEEN 1 AND 20),
      limit_price_micro INTEGER NOT NULL CHECK(limit_price_micro>0),
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','filled','cancelled')),
      trade_id TEXT, created_at TEXT NOT NULL, filled_at TEXT, cancelled_at TEXT
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_paper_limit_orders_user_status ON paper_limit_orders(user_id,status,created_at)"),
    db.prepare(`CREATE TABLE IF NOT EXISTS paper_ledger (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      order_id TEXT NOT NULL UNIQUE REFERENCES paper_orders(id) ON DELETE RESTRICT,
      entry_type TEXT NOT NULL CHECK(entry_type IN ('buy','sell')),
      cash_delta_cents INTEGER NOT NULL, quantity_delta_micro INTEGER NOT NULL,
      instrument_id TEXT NOT NULL REFERENCES market_instruments(id) ON DELETE RESTRICT,
      price_micro INTEGER NOT NULL, created_at TEXT NOT NULL
    )`),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_paper_ledger_user_created ON paper_ledger(user_id,created_at)"),
    db.prepare("CREATE TABLE IF NOT EXISTS market_bots (instrument_id TEXT PRIMARY KEY REFERENCES market_instruments(id) ON DELETE CASCADE, enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)), volatility_bps INTEGER NOT NULL DEFAULT 80 CHECK(volatility_bps BETWEEN 1 AND 2000), drift_bps INTEGER NOT NULL DEFAULT 0 CHECK(drift_bps BETWEEN -500 AND 500), last_tick_at TEXT, updated_by TEXT REFERENCES users(id), updated_at TEXT NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS market_price_history (id TEXT PRIMARY KEY, instrument_id TEXT NOT NULL REFERENCES market_instruments(id) ON DELETE CASCADE, price_micro INTEGER NOT NULL CHECK(price_micro > 0), source TEXT NOT NULL CHECK(source IN ('manual','bot')), created_at TEXT NOT NULL)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_market_history_instrument_time ON market_price_history(instrument_id,created_at)")
  ]);
  const tradeTable=await db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='paper_trades'").first();
  if(String(tradeTable?.sql||"").includes("CHECK(leverage=20)")){
    await db.batch([
      db.prepare("ALTER TABLE paper_trades RENAME TO paper_trades_legacy"),
      db.prepare(`CREATE TABLE paper_trades (
        id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        instrument_id TEXT NOT NULL REFERENCES market_instruments(id) ON DELETE RESTRICT,
        direction TEXT NOT NULL CHECK(direction IN ('long','short')),quantity_micro INTEGER NOT NULL CHECK(quantity_micro>0),
        entry_price_micro INTEGER NOT NULL CHECK(entry_price_micro>0),leverage INTEGER NOT NULL DEFAULT 1 CHECK(leverage BETWEEN 1 AND 20),
        margin_cents INTEGER NOT NULL CHECK(margin_cents>0),
        margin_asset_symbol TEXT NOT NULL DEFAULT 'SYP' CHECK(margin_asset_symbol IN ('SYP','USD')),
        liquidation_price_micro INTEGER NOT NULL DEFAULT 1 CHECK(liquidation_price_micro>0),
        status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed','liquidated')),
        opened_at TEXT NOT NULL,closed_at TEXT,exit_price_micro INTEGER,pnl_cents INTEGER
      )`),
      db.prepare("UPDATE paper_accounts SET cash_cents=cash_cents+COALESCE((SELECT SUM(margin_cents) FROM paper_trades_legacy WHERE user_id=paper_accounts.user_id AND status='open'),0) WHERE EXISTS(SELECT 1 FROM paper_trades_legacy WHERE user_id=paper_accounts.user_id AND status='open')"),
      db.prepare("INSERT INTO paper_trades(id,user_id,instrument_id,direction,quantity_micro,entry_price_micro,leverage,margin_cents,status,opened_at,closed_at,exit_price_micro,pnl_cents) SELECT id,user_id,instrument_id,direction,quantity_micro,entry_price_micro,CASE WHEN leverage BETWEEN 1 AND 20 THEN leverage ELSE 1 END,margin_cents,CASE WHEN status='open' THEN 'closed' ELSE status END,opened_at,CASE WHEN status='open' THEN strftime('%Y-%m-%dT%H:%M:%fZ','now') ELSE closed_at END,CASE WHEN status='open' THEN entry_price_micro ELSE exit_price_micro END,CASE WHEN status='open' THEN 0 ELSE pnl_cents END FROM paper_trades_legacy"),
      db.prepare("DROP TABLE paper_trades_legacy"),
      db.prepare("CREATE INDEX IF NOT EXISTS idx_paper_trades_user_status ON paper_trades(user_id,status,opened_at)")
    ]);
  }
  const tradeColumns=await db.prepare("PRAGMA table_info(paper_trades)").all();
  if(!(tradeColumns.results||[]).some(c=>c.name==="margin_asset_symbol")){
    await db.prepare("UPDATE paper_accounts SET cash_cents=cash_cents+COALESCE((SELECT SUM(margin_cents) FROM paper_trades WHERE user_id=paper_accounts.user_id AND status='open'),0) WHERE EXISTS(SELECT 1 FROM paper_trades WHERE user_id=paper_accounts.user_id AND status='open')").run();
    await db.prepare("UPDATE paper_trades SET status='closed',closed_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),exit_price_micro=entry_price_micro,pnl_cents=0 WHERE status='open'").run();
    await db.prepare("ALTER TABLE paper_trades ADD COLUMN margin_asset_symbol TEXT NOT NULL DEFAULT 'SYP'").run();
  }
  if(!(tradeColumns.results||[]).some(c=>c.name==="liquidation_price_micro"))await db.prepare("ALTER TABLE paper_trades ADD COLUMN liquidation_price_micro INTEGER NOT NULL DEFAULT 1").run();
};

const ensureFinanceSchema = async (db) => {
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS member_codes (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, code TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))"),
    db.prepare("CREATE TABLE IF NOT EXISTS deposit_requests (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT, amount_minor INTEGER NOT NULL CHECK(amount_minor>0), asset_symbol TEXT NOT NULL DEFAULT 'SYP' CHECK(asset_symbol IN ('SYP','USD')), proof_base64 TEXT NOT NULL, proof_mime TEXT NOT NULL, proof_name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')), reviewed_by TEXT REFERENCES users(id), reviewed_at TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_deposit_requests_status_created ON deposit_requests(status,created_at)"),
    db.prepare("CREATE TABLE IF NOT EXISTS withdrawal_requests (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT, amount_minor INTEGER NOT NULL CHECK(amount_minor>0), payout_details TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')), reviewed_by TEXT REFERENCES users(id), reviewed_at TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_withdrawal_requests_status_created ON withdrawal_requests(status,created_at)"),
    db.prepare("CREATE TABLE IF NOT EXISTS internal_transfers (id TEXT PRIMARY KEY, sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT, recipient_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT, amount_minor INTEGER NOT NULL CHECK(amount_minor>0), created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), CHECK(sender_id<>recipient_id))"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_internal_transfers_sender_created ON internal_transfers(sender_id,created_at)"),
    db.prepare("CREATE INDEX IF NOT EXISTS idx_internal_transfers_recipient_created ON internal_transfers(recipient_id,created_at)"),
    db.prepare("CREATE TABLE IF NOT EXISTS platform_reserve_balances (asset_symbol TEXT PRIMARY KEY CHECK(asset_symbol IN ('SYP','USD')), balance_minor INTEGER NOT NULL DEFAULT 0 CHECK(balance_minor>=0), reserved_minor INTEGER NOT NULL DEFAULT 0 CHECK(reserved_minor>=0 AND reserved_minor<=balance_minor), updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))"),
    db.prepare("CREATE TABLE IF NOT EXISTS platform_reserve_movements (id TEXT PRIMARY KEY, asset_symbol TEXT NOT NULL CHECK(asset_symbol IN ('SYP','USD')), amount_minor INTEGER NOT NULL CHECK(amount_minor>0), external_reference TEXT NOT NULL, note TEXT NOT NULL, created_by TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), UNIQUE(asset_symbol,external_reference))"),
    db.prepare("INSERT OR IGNORE INTO platform_reserve_balances(asset_symbol,balance_minor,reserved_minor) VALUES('SYP',0,0),('USD',0,0)"),
    db.prepare("CREATE TABLE IF NOT EXISTS platform_reserve_ledger (id TEXT PRIMARY KEY, asset_symbol TEXT NOT NULL CHECK(asset_symbol IN ('SYP','USD')), event_type TEXT NOT NULL CHECK(event_type IN ('funding','trade_payout','trade_gain','liquidation_gain')), amount_minor INTEGER NOT NULL, reference_id TEXT NOT NULL, note TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(event_type,reference_id))")
  ]);
  // Multiple API requests can initialize the schema concurrently on first load.
  // Re-check after ALTER errors so a concurrent request adding the same column
  // does not turn an otherwise successful request into an HTTP 500.
  await ensureD1Column(db,"platform_reserve_balances","required_minor","INTEGER NOT NULL DEFAULT 0");
  await ensureD1Column(db,"platform_reserve_balances","deficit_minor","INTEGER NOT NULL DEFAULT 0");
  await ensureD1Column(db,"deposit_requests","asset_symbol","TEXT NOT NULL DEFAULT 'SYP'");
  await ensureD1Column(db,"internal_transfers","asset_symbol","TEXT NOT NULL DEFAULT 'SYP'");
  const missing=await db.prepare("SELECT u.id FROM users u LEFT JOIN member_codes m ON m.user_id=u.id WHERE m.user_id IS NULL").all();
  for(const row of (missing.results||[])){
    for(let attempt=0;attempt<8;attempt++){
      const bytes=crypto.getRandomValues(new Uint32Array(1));
      const code=String(1000000000+(bytes[0]%9000000000)).slice(0,10);
      try{const result=await db.prepare("INSERT OR IGNORE INTO member_codes(user_id,code) VALUES(?,?)").bind(row.id,code).run();if(Number(result.meta?.changes||0)>0)break;}catch{}
    }
  }
};

const ensurePlatformReserveSchema = async (db) => {
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS platform_reserve_balances (asset_symbol TEXT PRIMARY KEY CHECK(asset_symbol IN ('SYP','USD')), balance_minor INTEGER NOT NULL DEFAULT 0 CHECK(balance_minor>=0), reserved_minor INTEGER NOT NULL DEFAULT 0 CHECK(reserved_minor>=0 AND reserved_minor<=balance_minor), updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))"),
    db.prepare("CREATE TABLE IF NOT EXISTS platform_reserve_movements (id TEXT PRIMARY KEY, asset_symbol TEXT NOT NULL CHECK(asset_symbol IN ('SYP','USD')), amount_minor INTEGER NOT NULL CHECK(amount_minor>0), external_reference TEXT NOT NULL, note TEXT NOT NULL, created_by TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), UNIQUE(asset_symbol,external_reference))"),
    db.prepare("CREATE TABLE IF NOT EXISTS platform_reserve_ledger (id TEXT PRIMARY KEY, asset_symbol TEXT NOT NULL CHECK(asset_symbol IN ('SYP','USD')), event_type TEXT NOT NULL CHECK(event_type IN ('funding','trade_payout','trade_gain','liquidation_gain')), amount_minor INTEGER NOT NULL, reference_id TEXT NOT NULL, note TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(event_type,reference_id))"),
    db.prepare("INSERT OR IGNORE INTO platform_reserve_balances(asset_symbol,balance_minor,reserved_minor) VALUES('SYP',0,0),('USD',0,0)")
  ]);
  await ensureD1Column(db,"platform_reserve_balances","required_minor","INTEGER NOT NULL DEFAULT 0");
  await ensureD1Column(db,"platform_reserve_balances","deficit_minor","INTEGER NOT NULL DEFAULT 0");
};

const ensureSypMarket = async (db) => {
  await ensurePaperSchema(db);
  await db.prepare("INSERT OR IGNORE INTO market_instruments(id,symbol,name,quote_symbol,is_active) VALUES('syr-usd-syp','USD/SYP','الدولار مقابل الليرة','SYP',1)").run();
  const rate=await db.prepare("SELECT rate FROM exchange_rates WHERE base_symbol='USD' AND quote_symbol='SYP' LIMIT 1").first();
  if(rate&&Number(rate.rate)>0){
    const priceMicro=Math.round(Number(rate.rate)*1000000);
    if(Number.isSafeInteger(priceMicro)&&priceMicro>0){
      const now=new Date().toISOString();
      const existing=await db.prepare("SELECT price_micro AS priceMicro FROM market_prices WHERE instrument_id='syr-usd-syp'").first();
      if(!existing)await db.batch([
        db.prepare("INSERT INTO market_prices(instrument_id,price_micro,updated_at) VALUES('syr-usd-syp',?,?)").bind(priceMicro,now),
        db.prepare("INSERT INTO market_price_history(id,instrument_id,price_micro,source,created_at) VALUES(?,'syr-usd-syp',?,'manual',?)").bind(crypto.randomUUID(),priceMicro,now)
      ]);
      await db.prepare("INSERT INTO market_bots(instrument_id,enabled,volatility_bps,drift_bps,updated_at) VALUES('syr-usd-syp',1,80,0,?) ON CONFLICT(instrument_id) DO UPDATE SET enabled=1,updated_at=excluded.updated_at").bind(now).run();
    }
  }
};

const bytesToBase64 = (bytes) => {
  let binary="";
  for(let i=0;i<bytes.length;i+=0x8000)binary+=String.fromCharCode(...bytes.subarray(i,Math.min(i+0x8000,bytes.length)));
  return btoa(binary);
};


const runScheduledMarketBots = async (db, env) => {
  // USD/SYP is an admin-set fixed quote. Scheduled jobs must not randomize
  // or gradually transition the price; they only process pending orders.
  await ensurePaperSchema(db);
  await ensurePlatformReserveSchema(db);
  await processPendingLimitOrders(db);
  await settleLiquidatedTrades(db);
  return {checked:0,changed:0};
};


const getReserveReferenceBounds = async (db, targetOverride = null) => {
  const row=await db.prepare("SELECT price_micro AS priceMicro FROM market_prices WHERE instrument_id='syr-usd-syp'").first();
  const fallback=Number((await db.prepare("SELECT CAST(ROUND(rate*1000000) AS INTEGER) AS price FROM exchange_rates WHERE base_symbol='USD' AND quote_symbol='SYP' LIMIT 1").first())?.price||0);
  const reference=targetOverride===null?Number(row?.priceMicro||fallback):Number(targetOverride);
  if(!Number.isSafeInteger(reference)||reference<=0){
    const open=await db.prepare("SELECT COUNT(*) AS count FROM paper_trades WHERE status='open'").first();
    if(Number(open?.count||0)>0)throw new Error("تعذر تحديد السعر المرجعي لصفقات مفتوحة");
    return {minReference:1,maxReference:1};
  }
  return {minReference:reference,maxReference:reference};
};

const reserveRequirements = async (db, bounds) => {
  const rows=await db.prepare("SELECT direction,quantity_micro AS quantityMicro,entry_price_micro AS entryPriceMicro,margin_asset_symbol AS assetSymbol FROM paper_trades WHERE status='open' AND instrument_id='syr-usd-syp'").all();
  const totals={SYP:0n,USD:0n};
  for(const trade of rows.results||[]){
    const asset=trade.assetSymbol==="USD"?"USD":"SYP";
    totals[asset]+=tradeReserveLock(trade.direction,trade.quantityMicro,trade.entryPriceMicro,bounds);
  }
  return {SYP:totals.SYP,USD:totals.USD};
};

const syncPlatformReserve = async (db, bounds=null) => {
  const refBounds=bounds||await getReserveReferenceBounds(db);
  const required=await reserveRequirements(db,refBounds);
  const now=new Date().toISOString();
  const updates=["SYP","USD"].map(asset=>{
    const amount=Number(required[asset]);
    if(!Number.isSafeInteger(amount)||amount<0)throw new Error("قيمة التغطية المطلوبة خارج النطاق");
    return db.prepare("UPDATE platform_reserve_balances SET required_minor=?,reserved_minor=MIN(balance_minor,?),updated_at=? WHERE asset_symbol=?")
      .bind(amount,amount,now,asset);
  });
  await db.batch(updates);
  return required;
};

const reserveSettlementStatements = (db, asset, tradeId, lockMinor, customerPnl, eventType, now, walletGuardId=null) => {
  const pnl=BigInt(customerPnl),payout=pnl>0n?pnl:0n,gain=pnl<0n?-pnl:0n;
  const requestedRelease=BigInt(lockMinor),release=requestedRelease>BigInt(Number.MAX_SAFE_INTEGER)?BigInt(Number.MAX_SAFE_INTEGER):requestedRelease;
  const walletGuard=walletGuardId?" AND EXISTS(SELECT 1 FROM wallets WHERE id=? AND balance_minor=0)":"";
  const guardBinds=walletGuardId?[walletGuardId]:[];
  return [
    db.prepare("UPDATE platform_reserve_balances SET balance_minor=CASE WHEN ?>0 THEN balance_minor+MAX(0,?-deficit_minor) WHEN balance_minor>=? THEN balance_minor-? ELSE 0 END,deficit_minor=CASE WHEN ?>0 THEN MAX(0,deficit_minor-?) ELSE deficit_minor+CASE WHEN balance_minor<? THEN ?-balance_minor ELSE 0 END END,reserved_minor=MAX(0,reserved_minor-MIN(reserved_minor,?)),required_minor=MAX(0,required_minor-?),updated_at=? WHERE asset_symbol=? AND EXISTS(SELECT 1 FROM paper_trades WHERE id=? AND status='open')"+walletGuard)
      .bind(Number(gain),Number(gain),Number(payout),Number(payout),Number(gain),Number(gain),Number(payout),Number(payout),Number(release),Number(release),now,asset,tradeId,...guardBinds),
    db.prepare("INSERT INTO platform_reserve_ledger(id,asset_symbol,event_type,amount_minor,reference_id,note,created_at) SELECT ?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM paper_trades WHERE id=? AND status='open')"+walletGuard)
      .bind(crypto.randomUUID(),asset,eventType,Number(gain-payout),tradeId,eventType==="liquidation_gain"?"ربح المنصة من تصفية الصفقة":pnl>0n?"دفع ربح الصفقة":"ربح المنصة من خسارة الصفقة",now,tradeId,...guardBinds)
  ];
};

const processPendingLimitOrders = async (db) => {
  try { await syncPlatformReserve(db); } catch (error) { console.error("SYR_TRADER_RESERVE_LIMIT_SYNC",String(error)); return 0; }
  const pending = await db.prepare("SELECT o.id,o.user_id AS userId,o.instrument_id AS instrumentId,o.direction,o.margin_minor AS marginMinor,o.margin_asset_symbol AS marginAssetSymbol,o.leverage,o.limit_price_micro AS limitPriceMicro,p.price_micro AS currentPriceMicro FROM paper_limit_orders o JOIN market_prices p ON p.instrument_id=o.instrument_id WHERE o.status='pending'").all();
  let filled = 0;
  for (const order of (pending.results || [])) {
    const current = BigInt(order.currentPriceMicro), limit = BigInt(order.limitPriceMicro);
    const triggered = order.direction === "long" ? current <= limit : current >= limit;
    if (!triggered) continue;
    const entry = marketQuote(current, order.direction === "long" ? "ask" : "bid"), leverage = BigInt(order.leverage), margin = BigInt(order.marginMinor);
    const quantity = order.direction === "long" ? (margin * leverage * 1000000000000n + entry / 2n) / entry : margin * leverage * 10000n;
    if (quantity <= 0n || quantity > 9007199254740991n) continue;
    const liquidation = order.direction === "long" ? (entry * BigInt(order.leverage - 1) / leverage) || 1n : entry * BigInt(order.leverage + 1) / leverage;
    const bounds=await getReserveReferenceBounds(db),lock=tradeReserveLock(order.direction,quantity,entry,bounds);
    if(lock<0n||lock>9007199254740991n)continue;
    const reserve=await db.prepare("SELECT balance_minor AS balanceMinor,required_minor AS requiredMinor,reserved_minor AS reservedMinor,deficit_minor AS deficitMinor FROM platform_reserve_balances WHERE asset_symbol=?").bind(order.marginAssetSymbol).first();
    const required=BigInt(reserve?.requiredMinor||0),reserved=BigInt(reserve?.reservedMinor||0),balance=BigInt(reserve?.balanceMinor||0);
    if(required+lock>balance||reserved!== (required<balance?required:balance)||BigInt(reserve?.deficitMinor||0)>0n)continue;
    const tradeId = crypto.randomUUID(), now = new Date().toISOString();
    const result = await db.batch([
      db.prepare("UPDATE platform_reserve_balances SET required_minor=required_minor+?,reserved_minor=reserved_minor+?,updated_at=? WHERE asset_symbol=? AND required_minor=? AND reserved_minor=? AND balance_minor-reserved_minor>=? AND EXISTS(SELECT 1 FROM paper_limit_orders WHERE id=? AND status='pending')").bind(Number(lock),Number(lock),now,order.marginAssetSymbol,Number(required),Number(reserved),Number(lock),order.id),
      db.prepare("INSERT INTO paper_trades(id,user_id,instrument_id,direction,quantity_micro,entry_price_micro,leverage,margin_cents,margin_asset_symbol,liquidation_price_micro,status,opened_at) SELECT ?,?,?,?,?,?,?,?,?,?,'open',? FROM paper_limit_orders o WHERE o.id=? AND o.status='pending' AND changes()=1 AND EXISTS(SELECT 1 FROM market_prices p WHERE p.instrument_id=o.instrument_id AND p.price_micro=? AND ((o.direction='long' AND p.price_micro<=o.limit_price_micro) OR (o.direction='short' AND p.price_micro>=o.limit_price_micro)))")
        .bind(tradeId,order.userId,order.instrumentId,order.direction,Number(quantity),Number(entry),order.leverage,Number(margin),order.marginAssetSymbol,Number(liquidation),now,order.id,Number(order.currentPriceMicro)),
      db.prepare("UPDATE paper_limit_orders SET status='filled',trade_id=?,filled_at=? WHERE id=? AND status='pending' AND EXISTS(SELECT 1 FROM paper_trades WHERE id=?)").bind(tradeId,now,order.id,tradeId)
    ]);
    if (Number(result?.[0]?.meta?.changes || 0) > 0 && Number(result?.[1]?.meta?.changes || 0) > 0 && Number(result?.[2]?.meta?.changes || 0) > 0) { filled++; await repriceCrossMarginTrades(db,order.userId,order.marginAssetSymbol); }
    else await syncPlatformReserve(db);
  }
  return filled;
};

const repriceCrossMarginTrades = async (db,userId,assetSymbol) => {
  const [wallet,trades]=await Promise.all([
    db.prepare("SELECT w.balance_minor AS balanceMinor FROM wallets w JOIN assets a ON a.id=w.asset_id WHERE w.user_id=? AND a.symbol=? LIMIT 1").bind(userId,assetSymbol).first(),
    db.prepare("SELECT id,direction,quantity_micro AS quantityMicro,entry_price_micro AS entryPriceMicro,margin_cents AS marginMinor,leverage FROM paper_trades WHERE user_id=? AND margin_asset_symbol=? AND status='open' ORDER BY opened_at,id").bind(userId,assetSymbol).all()
  ]);
  const rows=trades.results||[];if(!rows.length)return [];
  const equity=BigInt(wallet?.balanceMinor||0)+rows.reduce((sum,t)=>sum+BigInt(t.marginMinor),0n);
  const cross=calculateCrossMarginPosition(rows.map(t=>({direction:t.direction,entryPriceMicro:t.entryPriceMicro,quantityMicro:t.quantityMicro})),equity);
  await db.batch(rows.map(t=>db.prepare("UPDATE paper_trades SET liquidation_price_micro=? WHERE id=? AND status='open'").bind(cross.liquidationPriceMicro,t.id)));
  return rows.map(t=>({id:t.id,...cross}));
};

const settleLiquidatedTrades = async (db) => {
  let bounds=null;
  try { await syncPlatformReserve(db); bounds=await getReserveReferenceBounds(db); }
  catch (error) { console.error("SYR_TRADER_RESERVE_LIQUIDATION_SYNC",String(error)); bounds=await getReserveReferenceBounds(db); }
  const rowsResult=await db.prepare(`SELECT t.id,t.user_id AS userId,t.direction,t.quantity_micro AS quantityMicro,t.entry_price_micro AS entryPriceMicro,
    t.margin_cents AS marginMinor,t.margin_asset_symbol AS assetSymbol,t.leverage,w.id AS walletId,w.balance_minor AS walletBalanceMinor,
    p.price_micro AS currentPriceMicro FROM paper_trades t JOIN market_prices p ON p.instrument_id=t.instrument_id
    JOIN wallets w ON w.user_id=t.user_id JOIN assets a ON a.id=w.asset_id AND a.symbol=t.margin_asset_symbol WHERE t.status='open'
    ORDER BY t.user_id,t.margin_asset_symbol,t.opened_at,t.id`).all();
  const groups=new Map();
  for(const trade of rowsResult.results||[]){
    const key=trade.userId+"|"+trade.assetSymbol;
    if(!groups.has(key))groups.set(key,{userId:trade.userId,assetSymbol:trade.assetSymbol,walletId:trade.walletId,walletBalanceMinor:BigInt(trade.walletBalanceMinor||0),rows:[]});
    groups.get(key).rows.push(trade);
  }
  let liquidated=0;
  for(const group of groups.values()){
    const positions=group.rows.map(t=>({direction:t.direction,entryPriceMicro:t.entryPriceMicro,quantityMicro:t.quantityMicro}));
    const equity=group.walletBalanceMinor+group.rows.reduce((sum,t)=>sum+BigInt(t.marginMinor),0n);
    if(equity<=0n)continue;
    const cross=calculateCrossMarginPosition(positions,equity);
    const mark=BigInt(group.rows[0].currentPriceMicro||0);
    if(mark<=0n)continue;
    const executable=marketQuote(mark,cross.direction==="long"?"bid":"ask");
    const triggered=cross.direction==="long"?executable<=BigInt(cross.liquidationPriceMicro):executable>=BigInt(cross.liquidationPriceMicro);
    if(!triggered)continue;
    const freeBalance=group.walletBalanceMinor;
    if(freeBalance<0n||freeBalance>BigInt(Number.MAX_SAFE_INTEGER))continue;
    const now=new Date().toISOString();
    const statements=[db.prepare("UPDATE wallets SET balance_minor=0,updated_at=? WHERE id=? AND balance_minor=?").bind(now,group.walletId,Number(freeBalance))];
    const totalMargin=group.rows.reduce((sum,trade)=>sum+BigInt(trade.marginMinor),0n);
    let remainingFree=freeBalance;
    for(let index=0;index<group.rows.length;index++){
      const trade=group.rows[index],margin=BigInt(trade.marginMinor);
      const freeShare=index===group.rows.length-1?remainingFree:(totalMargin>0n?freeBalance*margin/totalMargin:0n);
      remainingFree-=freeShare;
      const totalLoss=margin+freeShare;
      const lock=tradeReserveLock(trade.direction,trade.quantityMicro,trade.entryPriceMicro,bounds);
      if(lock<0n||lock>BigInt(Number.MAX_SAFE_INTEGER)||totalLoss>BigInt(Number.MAX_SAFE_INTEGER))throw new Error("Invalid cross-margin settlement amount");
      statements.push(...reserveSettlementStatements(db,trade.assetSymbol,trade.id,lock,-totalLoss,"liquidation_gain",now,group.walletId));
      statements.push(db.prepare("UPDATE paper_trades SET status='liquidated',closed_at=?,exit_price_micro=?,pnl_cents=-? WHERE id=? AND user_id=? AND status='open' AND EXISTS(SELECT 1 FROM wallets WHERE id=? AND balance_minor=0)")
        .bind(now,Number(executable),Number(totalLoss),trade.id,trade.userId,group.walletId));
    }
    statements.push(db.prepare("INSERT INTO ledger_entries(id,wallet_id,entry_type,amount_minor,idempotency_key,created_by,note) SELECT ?,?,'debit',?,?,?,? WHERE EXISTS(SELECT 1 FROM wallets WHERE id=? AND balance_minor=0) AND ?>0")
      .bind(crypto.randomUUID(),group.walletId,Number(freeBalance),"cross-margin:"+group.userId+":"+group.assetSymbol+":"+now,group.userId,"استهلاك الرصيد المتاح عند تصفية كامل محفظة الهامش المتقاطع",group.walletId,Number(freeBalance)));
    const result=await db.batch(statements);
    for(let i=0;i<group.rows.length;i++){
      const tradeUpdate=result?.[3+i*3];
      if(Number(tradeUpdate?.meta?.changes||0)>0)liquidated++;
    }
  }
  try { await syncPlatformReserve(db,bounds); } catch (error) { console.error("SYR_TRADER_RESERVE_POST_LIQUIDATION_SYNC",String(error)); }
  return liquidated;
};

const walletApi = async (request, env, url) => {
  const user = await currentUser(request, env.DB);
  if (!user || user.status !== "active") return json({ ok: false, error: "غير مسجل الدخول" }, 401);
  if(url.pathname==="/api/admin/telegram-test"&&request.method==="POST"){
    if(user.role!=="admin")return json({ok:false,error:"غير مصرح"},403);
    if(!requireSameOrigin(request,url))return json({ok:false,error:"طلب غير موثوق"},403);
    if(!env.MARKET_STREAM)return json({ok:false,error:"خدمة بث الأسعار غير متاحة"},503);
    try{
      const id=env.MARKET_STREAM.idFromName("market");
      const response=await env.MARKET_STREAM.get(id).fetch("https://market-stream.internal/telegram-test",{method:"POST"});
      let result;try{result=await response.json();}catch{result={ok:false,error:"تعذر قراءة استجابة خدمة تيليجرام"};}
      return json(result,response.status);
    }catch(error){
      const detail=error instanceof Error?error.message:String(error);
      console.error("LIRTAK_TELEGRAM_TEST_ROUTE_ERROR",detail);
      return json({ok:false,error:"تعذر الاتصال بخدمة تيليجرام",detail},502);
    }
  }
  if (url.pathname === "/api/market/stream") {
    if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return json({ok:false,error:"WebSocket upgrade required"},426);
    }
    if (!requireSameOrigin(request,url)) return json({ok:false,error:"طلب غير موثوق"},403);
    if (!env.MARKET_STREAM) return json({ok:false,error:"خدمة الأسعار اللحظية غير متاحة"},503);
    const id=env.MARKET_STREAM.idFromName("market");
    return env.MARKET_STREAM.get(id).fetch(request);
  }

  if (url.pathname === "/api/market/quotes" && request.method === "GET") {
    await Promise.all([repriceCrossMarginTrades(env.DB,user.id,"SYP"),repriceCrossMarginTrades(env.DB,user.id,"USD")]);
    const [rows,marketRows]=await Promise.all([
      env.DB.prepare(`SELECT t.id,t.instrument_id AS instrumentId,t.direction,t.quantity_micro AS quantityMicro,
        t.entry_price_micro AS entryPriceMicro,t.margin_asset_symbol AS marginAssetSymbol,
        t.liquidation_price_micro AS liquidationPriceMicro,
        p.price_micro AS midPriceMicro,p.updated_at AS priceUpdatedAt
        FROM paper_trades t
        JOIN market_prices p ON p.instrument_id=t.instrument_id
        WHERE t.user_id=? AND t.status='open'
        ORDER BY t.opened_at DESC LIMIT 100`).bind(user.id).all(),
      env.DB.prepare(`SELECT i.id,i.symbol,p.price_micro AS priceMicro,p.updated_at AS updatedAt,
        COALESCE(b.enabled,0) AS botEnabled
        FROM market_instruments i
        JOIN market_prices p ON p.instrument_id=i.id
        LEFT JOIN market_bots b ON b.instrument_id=i.id
        WHERE i.is_active=1 AND i.symbol='USD/SYP'`).all()
    ]);
    const openTrades=(rows.results||[]).map(t=>({
      id:t.id,direction:t.direction,quantityMicro:t.quantityMicro,
      entryPriceMicro:t.entryPriceMicro,liquidationPriceMicro:t.liquidationPriceMicro,
      marginAssetSymbol:t.marginAssetSymbol,
      currentPriceMicro:Number(marketQuote(t.midPriceMicro,t.direction==="long"?"bid":"ask")),
      priceUpdatedAt:t.priceUpdatedAt
    }));
    const market=(marketRows.results||[]).map(item=>({
      id:item.id,symbol:item.symbol,priceMicro:item.priceMicro,
      updatedAt:item.updatedAt,botEnabled:Boolean(item.botEnabled)
    }));
    return json({ok:true,market,openTrades});
  }

  await ensureFinanceSchema(env.DB);
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS kyc_requests (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','verified','rejected')),
    front_key TEXT, back_key TEXT, front_mime TEXT, back_mime TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    reviewed_at TEXT, reviewed_by TEXT REFERENCES users(id), rejection_reason TEXT
  )`).run();

  if (url.pathname === "/api/kyc/status" && request.method === "GET") {
    const row = await env.DB.prepare("SELECT status,created_at AS createdAt,reviewed_at AS reviewedAt,rejection_reason AS rejectionReason FROM kyc_requests WHERE user_id=? ORDER BY created_at DESC LIMIT 1").bind(user.id).first();
    return json({ok:true,request:row||null});
  }

  if (url.pathname === "/api/kyc/submit" && request.method === "POST") {
    if (!requireSameOrigin(request,url)) return json({ok:false,error:"طلب غير موثوق"},403);
    if (!env.KYC_STORE) return json({ok:false,error:"مخزن صور التوثيق غير مربوط بعد"},503);
    let form;
    try { form = await request.formData(); } catch { return json({ok:false,error:"تعذر قراءة ملفات الهوية"},400); }
    const front=form.get("front"), back=form.get("back");
    const allowed=new Set(["image/jpeg","image/png","image/webp"]);
    if (!(front instanceof File) || !(back instanceof File) || !allowed.has(front.type) || !allowed.has(back.type)) return json({ok:false,error:"ارفق صورة الوجه الأمامي والخلفي بصيغة JPG أو PNG أو WEBP"},400);
    if (front.size<1 || back.size<1 || front.size>2*1024*1024 || back.size>2*1024*1024) return json({ok:false,error:"الحد الأقصى لكل صورة هو 2 ميغابايت"},413);
    const pending=await env.DB.prepare("SELECT id,front_key AS frontKey,back_key AS backKey FROM kyc_requests WHERE user_id=? AND status='pending' LIMIT 1").bind(user.id).first();
    if (pending) {
      const [existingFront,existingBack]=await Promise.all([
        pending.frontKey?env.KYC_STORE.get(pending.frontKey,"arrayBuffer"):null,
        pending.backKey?env.KYC_STORE.get(pending.backKey,"arrayBuffer"):null
      ]);
      if (existingFront && existingBack) return json({ok:false,error:"لديك طلب توثيق قيد المراجعة بالفعل"},409);
    }
    const id=pending?.id||crypto.randomUUID(), frontKey="kyc/"+id+"/front", backKey="kyc/"+id+"/back";
    try {
      await env.KYC_STORE.put(frontKey,await front.arrayBuffer(),{expirationTtl:2592000,metadata:{mime:front.type}});
      await env.KYC_STORE.put(backKey,await back.arrayBuffer(),{expirationTtl:2592000,metadata:{mime:back.type}});
      if (pending) await env.DB.prepare("UPDATE kyc_requests SET front_key=?,back_key=?,front_mime=?,back_mime=?,created_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=? AND status='pending'").bind(frontKey,backKey,front.type,back.type,id).run();
      else await env.DB.prepare("INSERT INTO kyc_requests(id,user_id,status,front_key,back_key,front_mime,back_mime) VALUES(?,?,'pending',?,?,?,?)").bind(id,user.id,frontKey,backKey,front.type,back.type).run();
      return json({ok:true,message:"تم إرسال صور الهوية للمراجعة"});
    } catch (error) {
      try { await env.KYC_STORE.delete(frontKey); } catch {}
      try { await env.KYC_STORE.delete(backKey); } catch {}
      console.error("LIRTAK_KYC_SUBMIT_ERROR",error instanceof Error?error.message:String(error));
      return json({ok:false,error:"تعذر حفظ طلب التوثيق بأمان، حاول مجدداً"},503);
    }
  }

  if (url.pathname === "/api/admin/kyc-requests" && request.method === "GET") {
    if (user.role!=="admin") return json({ok:false,error:"غير مصرح"},403);
    const rows=await env.DB.prepare("SELECT k.id,k.created_at AS createdAt,u.display_name AS displayName,u.email FROM kyc_requests k JOIN users u ON u.id=k.user_id WHERE k.status='pending' ORDER BY k.created_at ASC LIMIT 100").all();
    return json({ok:true,requests:rows.results||[]});
  }

  if (url.pathname === "/api/admin/kyc-image" && request.method === "GET") {
    if (user.role!=="admin") return json({ok:false,error:"غير مصرح"},403);
    if (!env.KYC_STORE) return json({ok:false,error:"مخزن صور التوثيق غير متاح"},503);
    const id=String(url.searchParams.get("id")||""), side=String(url.searchParams.get("side")||"");
    if (!/^[0-9a-f-]{36}$/i.test(id) || !["front","back"].includes(side)) return json({ok:false,error:"طلب صورة غير صالح"},400);
    const row=await env.DB.prepare("SELECT front_key,back_key,front_mime,back_mime,status FROM kyc_requests WHERE id=? LIMIT 1").bind(id).first();
    if (!row || row.status!=="pending") return json({ok:false,error:"الصورة غير متاحة"},404);
    const key=side==="front"?row.front_key:row.back_key, mime=side==="front"?row.front_mime:row.back_mime;
    if (!key) return json({ok:false,error:"تم حذف الصورة"},404);
    const bytes=await env.KYC_STORE.get(key,"arrayBuffer");
    if (!bytes) return json({ok:false,error:"انتهت صلاحية الصورة أو لم تعد متاحة"},404);
    return new Response(bytes,{status:200,headers:{"content-type":mime||"application/octet-stream","cache-control":"no-store, private, max-age=0","x-content-type-options":"nosniff","content-disposition":"inline","cross-origin-resource-policy":"same-origin"}});
  }

  if (url.pathname === "/api/admin/kyc-review" && request.method === "POST") {
    if (user.role!=="admin") return json({ok:false,error:"غير مصرح"},403);
    if (!requireSameOrigin(request,url)) return json({ok:false,error:"طلب غير موثوق"},403);
    if (!env.KYC_STORE) return json({ok:false,error:"مخزن صور التوثيق غير متاح"},503);
    let body; try { body=await readJson(request); } catch { return json({ok:false,error:"بيانات الطلب غير صحيحة"},400); }
    const id=String(body.requestId||""), decision=String(body.decision||""), reason=String(body.reason||"").trim().slice(0,240);
    if (!/^[0-9a-f-]{36}$/i.test(id) || !["verified","rejected"].includes(decision)) return json({ok:false,error:"بيانات المراجعة غير صحيحة"},400);
    const row=await env.DB.prepare("SELECT front_key,back_key,status FROM kyc_requests WHERE id=? LIMIT 1").bind(id).first();
    if (!row || row.status!=="pending") return json({ok:false,error:"طلب التوثيق غير موجود أو تمت مراجعته"},404);
    try {
      if (row.front_key) await env.KYC_STORE.delete(row.front_key);
      if (row.back_key) await env.KYC_STORE.delete(row.back_key);
    } catch (error) {
      console.error("LIRTAK_KYC_DELETE_ERROR",error instanceof Error?error.message:String(error));
      return json({ok:false,error:"تعذر حذف صور الهوية؛ بقي الطلب قيد المراجعة ولم يُعتمد القرار"},503);
    }
    const now=new Date().toISOString();
    const updated=await env.DB.prepare("UPDATE kyc_requests SET status=?,reviewed_at=?,reviewed_by=?,rejection_reason=?,front_key=NULL,back_key=NULL,front_mime=NULL,back_mime=NULL WHERE id=? AND status='pending'").bind(decision,now,user.id,decision==="rejected"?reason:null,id).run();
    if (Number(updated.meta?.changes||0)!==1) return json({ok:false,error:"حُذفت الصور لكن تعذر تثبيت قرار المراجعة؛ يرجى تحديث قائمة الطلبات"},409);
    return json({ok:true,status:decision,imagesDeleted:true});
  }

  if (url.pathname.startsWith("/api/market/") || url.pathname.startsWith("/api/paper/") ||
      url.pathname.startsWith("/api/admin/market-")) {
    await ensureSypMarket(env.DB);
    await env.DB.prepare("INSERT OR IGNORE INTO paper_accounts (user_id,cash_cents) VALUES (?,1000000)").bind(user.id).run();
  }

  if (url.pathname === "/api/admin/users" && request.method === "GET") {
    if (user.role !== "admin") return json({ ok: false, error: "غير مصرح" }, 403);
    const rows = await env.DB.prepare(
      `SELECT u.id, u.email, u.display_name AS displayName, u.role, u.status, u.created_at AS createdAt,
              (SELECT m.code FROM member_codes m WHERE m.user_id=u.id LIMIT 1) AS memberCode
       FROM users u ORDER BY u.created_at DESC LIMIT 500`
    ).all();
    return json({ ok: true, users: rows.results || [] });
  }

  if (url.pathname === "/api/admin/user-status" && request.method === "POST") {
    if (user.role !== "admin") return json({ ok: false, error: "غير مصرح" }, 403);
    if (!requireSameOrigin(request, url)) return json({ ok: false, error: "طلب غير موثوق" }, 403);
    let body;
    try { body = await readJson(request); } catch { return json({ ok: false, error: "بيانات الطلب غير صحيحة" }, 400); }
    const userId = String(body.userId || "");
    const status = String(body.status || "");
    if (!userId || userId.length > 80 || !["active", "suspended"].includes(status)) {
      return json({ ok: false, error: "بيانات المستخدم غير صحيحة" }, 400);
    }
    if (userId === user.id && status === "suspended") {
      return json({ ok: false, error: "لا يمكنك إيقاف حسابك الحالي" }, 400);
    }
    const target = await env.DB.prepare(
      "SELECT id, role, status FROM users WHERE id = ? LIMIT 1"
    ).bind(userId).first();
    if (!target) return json({ ok: false, error: "المستخدم غير موجود" }, 404);
    if (target.role === "admin" && target.status === "active" && status === "suspended") {
      const admins = await env.DB.prepare(
        "SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND status = 'active'"
      ).first();
      if (Number(admins?.count || 0) <= 1) {
        return json({ ok: false, error: "لا يمكن إيقاف المدير النشط الأخير" }, 409);
      }
    }
    await env.DB.prepare("UPDATE users SET status = ? WHERE id = ?").bind(status, userId).run();
    if (status === "suspended") {
      await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(userId).run();
    }
    return json({ ok: true, userId, status });
  }


  if (url.pathname === "/api/market/chart" && request.method === "GET") {
    const rows=await env.DB.prepare("SELECT price_micro AS priceMicro,created_at AS createdAt,source FROM market_price_history WHERE instrument_id='syr-usd-syp' ORDER BY created_at DESC LIMIT 1440").all();
    return json({ok:true,points:(rows.results||[]).reverse()});
  }
  if (url.pathname === "/api/market/board" && request.method === "GET") {
    await processPendingLimitOrders(env.DB);
    await settleLiquidatedTrades(env.DB);
    const [market, account, positions, orders, limitOrders] = await Promise.all([
      env.DB.prepare(`SELECT i.id,i.symbol,i.name,i.quote_symbol AS quoteSymbol,p.price_micro AS priceMicro,p.updated_at AS updatedAt,COALESCE(b.enabled,0) AS botEnabled
        FROM market_instruments i LEFT JOIN market_prices p ON p.instrument_id=i.id LEFT JOIN market_bots b ON b.instrument_id=i.id
        WHERE i.is_active=1 AND i.symbol='USD/SYP' ORDER BY i.symbol`).all(),
      env.DB.prepare("SELECT cash_cents AS cashCents FROM paper_accounts WHERE user_id=?").bind(user.id).first(),
      env.DB.prepare(`SELECT pp.instrument_id AS instrumentId,pp.quantity_micro AS quantityMicro,i.symbol
        FROM paper_positions pp JOIN market_instruments i ON i.id=pp.instrument_id
        WHERE pp.user_id=? AND pp.quantity_micro>0 AND i.symbol='USD/SYP'`).bind(user.id).all(),
      env.DB.prepare(`SELECT o.id,o.side,o.quantity_micro AS quantityMicro,o.price_micro AS priceMicro,
        o.total_cents AS totalCents,o.created_at AS createdAt,i.symbol
        FROM paper_orders o JOIN market_instruments i ON i.id=o.instrument_id
        WHERE o.user_id=? AND i.symbol='USD/SYP' ORDER BY o.created_at DESC LIMIT 50`).bind(user.id).all(),
      env.DB.prepare("SELECT o.id,o.direction,o.margin_minor AS marginMinor,o.margin_asset_symbol AS marginAssetSymbol,o.leverage,o.limit_price_micro AS limitPriceMicro,o.created_at AS createdAt,i.symbol FROM paper_limit_orders o JOIN market_instruments i ON i.id=o.instrument_id WHERE o.user_id=? AND o.status='pending' ORDER BY o.created_at DESC LIMIT 100").bind(user.id).all()
    ]);
    const [openTrades,closedTrades,walletRows,tradeStats,openTradeRows]=await Promise.all([
      env.DB.prepare(`SELECT t.id,t.instrument_id AS instrumentId,t.direction,t.quantity_micro AS quantityMicro,t.entry_price_micro AS entryPriceMicro,
        t.leverage,t.margin_cents AS marginCents,t.margin_asset_symbol AS marginAssetSymbol,
        t.liquidation_price_micro AS liquidationPriceMicro,t.opened_at AS openedAt,i.symbol,p.price_micro AS midPriceMicro
        FROM paper_trades t JOIN market_instruments i ON i.id=t.instrument_id JOIN market_prices p ON p.instrument_id=t.instrument_id
        WHERE t.user_id=? AND t.status='open' ORDER BY t.opened_at DESC LIMIT 100`).bind(user.id).all(),
      env.DB.prepare(`SELECT t.id,t.direction,t.quantity_micro AS quantityMicro,t.entry_price_micro AS entryPriceMicro,
        t.exit_price_micro AS exitPriceMicro,t.leverage,t.margin_cents AS marginCents,t.margin_asset_symbol AS marginAssetSymbol,
        t.liquidation_price_micro AS liquidationPriceMicro,t.pnl_cents AS pnlCents,t.status,t.opened_at AS openedAt,
        t.closed_at AS closedAt,i.symbol FROM paper_trades t JOIN market_instruments i ON i.id=t.instrument_id
        WHERE t.user_id=? AND t.status IN ('closed','liquidated') ORDER BY t.closed_at DESC LIMIT 50`).bind(user.id).all(),
      env.DB.prepare(`SELECT a.symbol,w.balance_minor AS balanceMinor FROM wallets w JOIN assets a ON a.id=w.asset_id
        WHERE w.user_id=? AND a.symbol IN ('SYP','USD')`).bind(user.id).all(),
      env.DB.prepare(`SELECT margin_asset_symbol AS marginAssetSymbol,COUNT(*) AS closedCount,
        SUM(CASE WHEN pnl_cents>0 THEN 1 ELSE 0 END) AS wins,
        SUM(CASE WHEN pnl_cents<0 THEN 1 ELSE 0 END) AS losses,
        COALESCE(SUM(pnl_cents),0) AS realizedPnlCents
        FROM paper_trades WHERE user_id=? AND status IN ('closed','liquidated')
        GROUP BY margin_asset_symbol`).bind(user.id).all(),
      env.DB.prepare(`SELECT t.instrument_id AS instrumentId,t.direction,t.quantity_micro AS quantityMicro,
        t.entry_price_micro AS entryPriceMicro,t.margin_asset_symbol AS marginAssetSymbol,
        p.price_micro AS midPriceMicro
        FROM paper_trades t LEFT JOIN market_prices p ON p.instrument_id=t.instrument_id
        WHERE t.user_id=? AND t.status='open'`).bind(user.id).all()
    ]);
    const pricedOpenTrades=(openTrades.results||[]).map(t=>({...t,currentPriceMicro:Number(marketQuote(t.midPriceMicro,t.direction==="long"?"bid":"ask"))}));
    const unrealizedPnl=summarizeOpenTradePnl((openTradeRows.results||[]).map(t=>({
      ...t,
      currentPriceMicro:Number(t.midPriceMicro)>0
        ? Number(marketQuote(t.midPriceMicro,t.direction==="long"?"bid":"ask"))
        : 0
    })));
    return json({ok:true,market:market.results||[],cashCents:account?.cashCents??0,wallets:walletRows.results||[],
      positions:positions.results||[],orders:orders.results||[],limitOrders:limitOrders.results||[],openTrades:pricedOpenTrades,
      closedTrades:closedTrades.results||[],tradeStats:tradeStats.results||[],unrealizedPnl});
  }

  if (url.pathname === "/api/admin/market-bot" && request.method === "POST") {
    if(user.role!=="admin")return json({ok:false,error:"غير مصرح"},403);
    if(!requireSameOrigin(request,url))return json({ok:false,error:"طلب غير موثوق"},403);
    let body;try{body=await readJson(request);}catch{return json({ok:false,error:"بيانات الطلب غير صحيحة"},400);}
    const id=String(body.instrumentId||""), enabled=body.enabled, volatility=Number(body.volatilityBps), drift=Number(body.driftBps||0);
    if(!id||id.length>80||typeof enabled!=="boolean"||!Number.isInteger(volatility)||volatility<1||volatility>2000||!Number.isInteger(drift)||drift< -500||drift>500)return json({ok:false,error:"إعدادات البوت غير صحيحة"},400);
    if(!enabled)return json({ok:false,error:"بوت السوق يعمل دائماً ولا يمكن إيقافه"},409);
    const instrument=await env.DB.prepare("SELECT id FROM market_instruments WHERE id=? AND is_active=1").bind(id).first();
    if(!instrument)return json({ok:false,error:"الأداة غير موجودة أو موقوفة"},404);
    if(id==="syr-usd-syp")return json({ok:false,error:"سعر الدولار مقابل الليرة يُعتمد مباشرة من بطاقة تحديد سعر الصرف."},409);
    await env.DB.prepare("INSERT INTO market_bots (instrument_id,enabled,volatility_bps,drift_bps,last_tick_at,updated_by,updated_at) VALUES (?,?,?,?,NULL,?,?) ON CONFLICT(instrument_id) DO UPDATE SET enabled=excluded.enabled,volatility_bps=excluded.volatility_bps,drift_bps=excluded.drift_bps,last_tick_at=NULL,updated_by=excluded.updated_by,updated_at=excluded.updated_at").bind(id,enabled?1:0,volatility,drift,user.id,new Date().toISOString()).run();
    return json({ok:true,instrumentId:id,enabled,volatilityBps:volatility,driftBps:drift});
  }
  if (url.pathname === "/api/admin/market-instruments" && request.method === "GET") {
    if (user.role !== "admin") return json({ok:false,error:"غير مصرح"},403);
    const rows=await env.DB.prepare(`SELECT i.id,i.symbol,i.name,i.is_active AS isActive,
      p.price_micro AS priceMicro,p.updated_at AS updatedAt,COALESCE(b.enabled,0) AS botEnabled,
      COALESCE(b.volatility_bps,80) AS volatilityBps,COALESCE(b.drift_bps,0) AS driftBps
      FROM market_instruments i LEFT JOIN market_prices p ON p.instrument_id=i.id
      LEFT JOIN market_bots b ON b.instrument_id=i.id ORDER BY i.symbol`).all();
    return json({ok:true,instruments:rows.results||[]});
  }

  if (url.pathname === "/api/admin/market-instrument-status" && request.method === "POST") {
    if (user.role !== "admin") return json({ok:false,error:"غير مصرح"},403);
    if (!requireSameOrigin(request,url)) return json({ok:false,error:"طلب غير موثوق"},403);
    let body; try { body=await readJson(request); } catch { return json({ok:false,error:"بيانات الطلب غير صحيحة"},400); }
    const instrumentId=String(body.instrumentId||"");
    const isActive=body.isActive;
    if(!instrumentId||instrumentId.length>80||typeof isActive!=="boolean")
      return json({ok:false,error:"بيانات الأداة غير صحيحة"},400);
    const result=await env.DB.prepare(`UPDATE market_instruments SET is_active=?
      WHERE id=? AND (?=1 OR NOT EXISTS(
        SELECT 1 FROM paper_positions p
        WHERE p.instrument_id=market_instruments.id AND p.quantity_micro>0
      ))`).bind(isActive?1:0,instrumentId,isActive?1:0).run();
    if(!result.meta?.changes){
      const instrument=await env.DB.prepare("SELECT id FROM market_instruments WHERE id=?").bind(instrumentId).first();
      if(!instrument)return json({ok:false,error:"الأداة غير موجودة"},404);
      if(!isActive)return json({ok:false,error:"لا يمكن إيقاف الأداة لأن هناك مستخدمين يملكون كميات مفتوحة منها؛ يجب إغلاق المراكز أولاً"},409);
      return json({ok:false,error:"تعذر تحديث حالة الأداة"},409);
    }
    return json({ok:true,instrumentId,isActive});
  }

  if (url.pathname === "/api/admin/market-instrument" && request.method === "POST") {
    if (user.role !== "admin") return json({ok:false,error:"غير مصرح"},403);
    if (!requireSameOrigin(request,url)) return json({ok:false,error:"طلب غير موثوق"},403);
    let body; try { body=await readJson(request); } catch { return json({ok:false,error:"بيانات الطلب غير صحيحة"},400); }
    const symbol=String(body.symbol||"").trim().toUpperCase();
    const name=String(body.name||"").trim();
    if (!/^[A-Z0-9._-]{2,20}$/.test(symbol)||name.length<2||name.length>60)
      return json({ok:false,error:"رمز السوق أو الاسم غير صحيح"},400);
    try {
      await env.DB.prepare("INSERT INTO market_instruments (id,symbol,name,quote_symbol) VALUES (?,?,?,'USD')")
        .bind(crypto.randomUUID(),symbol,name).run();
    } catch { return json({ok:false,error:"الرمز موجود مسبقاً أو تعذر إنشاء الأداة"},409); }
    return json({ok:true});
  }

  if (url.pathname === "/api/admin/market-price" && request.method === "POST") {
    if (user.role !== "admin") return json({ok:false,error:"غير مصرح"},403);
    if (!requireSameOrigin(request,url)) return json({ok:false,error:"طلب غير موثوق"},403);
    let body; try { body=await readJson(request); } catch { return json({ok:false,error:"بيانات الطلب غير صحيحة"},400); }
    const instrumentId=String(body.instrumentId||"");
    const price=Number(body.price);
    if (!instrumentId||instrumentId.length>80||!Number.isFinite(price)||price<=0||price>1000000000)
      return json({ok:false,error:"السعر غير صحيح"},400);
    const priceMicro=Math.round(price*1000000);
    if (!Number.isSafeInteger(priceMicro)||priceMicro<=0) return json({ok:false,error:"دقة السعر غير مقبولة"},400);
    const exists=await env.DB.prepare("SELECT id,symbol FROM market_instruments WHERE id=? AND is_active=1").bind(instrumentId).first();
    if(!exists)return json({ok:false,error:"الأداة غير موجودة"},404);
    if(exists.symbol==="USD/SYP")
      return json({ok:false,error:"استخدم بطاقة تحديد سعر الصرف لتعديل سعر الدولار مقابل الليرة."},409);
    const previousRow=await env.DB.prepare("SELECT price_micro AS priceMicro FROM market_prices WHERE instrument_id=?").bind(instrumentId).first();
    const previousPriceMicro=Number(previousRow?.priceMicro||0);
    const updatedAt=new Date().toISOString();
    await env.DB.prepare(`INSERT INTO market_prices (instrument_id,price_micro,updated_by,updated_at)
      VALUES (?,?,?,?) ON CONFLICT(instrument_id) DO UPDATE SET price_micro=excluded.price_micro,
      updated_by=excluded.updated_by,updated_at=excluded.updated_at`)
      .bind(instrumentId,priceMicro,user.id,updatedAt).run();
    await env.DB.prepare("INSERT INTO market_price_history (id,instrument_id,price_micro,source,created_at) VALUES (?,?,?,'manual',?)").bind(crypto.randomUUID(),instrumentId,priceMicro,updatedAt).run();
    await publishMarketPrice(env,{instrumentId,priceMicro,updatedAt});
    if(exists.symbol==="USD/SYP"&&previousPriceMicro>0)await notifyTelegramPriceChange(env,previousPriceMicro,priceMicro).catch(error=>console.error("SYR_TRADER_TELEGRAM_STATE_ERROR",error instanceof Error?error.message:String(error)));
    return json({ok:true,priceMicro});
  }


  if (url.pathname === "/api/paper/history" && request.method === "GET") {
    const rows=await env.DB.prepare(`SELECT l.id,l.order_id AS orderId,l.entry_type AS side,
      l.cash_delta_cents AS cashDeltaCents,l.quantity_delta_micro AS quantityDeltaMicro,
      l.price_micro AS priceMicro,l.created_at AS createdAt,i.symbol,i.name
      FROM paper_ledger l JOIN market_instruments i ON i.id=l.instrument_id
      WHERE l.user_id=? AND i.symbol='USD/SYP' ORDER BY l.created_at DESC LIMIT 100`).bind(user.id).all();
    return json({ok:true,entries:rows.results||[]});
  }


  if (url.pathname === "/api/paper/trade-open" && request.method === "POST") {
    if (!requireSameOrigin(request,url)) return json({ok:false,error:"طلب غير موثوق"},403);
    let body;try{body=await readJson(request);}catch{return json({ok:false,error:"بيانات الطلب غير صحيحة"},400);}
    const instrumentId=String(body.instrumentId||""),direction=String(body.direction||"");
    const marginAmount=Number(body.margin),leverage=Number(body.leverage);
    if(!instrumentId||instrumentId.length>80||!["long","short"].includes(direction)||!Number.isFinite(marginAmount)||marginAmount<=0||marginAmount>1000000000000||!Number.isInteger(leverage)||leverage<1||leverage>20)
      return json({ok:false,error:"أدخل مبلغ الهامش بشكل صحيح وحدد رافعة من 1x إلى 20x"},400);
    const hasValidPrecision=direction==="long"?Number.isSafeInteger(marginAmount):Math.abs(marginAmount*100-Math.round(marginAmount*100))<=1e-8;
    if(!hasValidPrecision)return json({ok:false,error:direction==="long"?"هامش الشراء بالليرة يجب أن يكون عدداً صحيحاً":"هامش البيع بالدولار يقبل منزلتين عشريتين كحد أقصى"},400);
    const [instrument,boundsResult]=await Promise.all([
      env.DB.prepare("SELECT i.id,p.price_micro AS priceMicro FROM market_instruments i JOIN market_prices p ON p.instrument_id=i.id WHERE i.id=? AND i.is_active=1 AND i.symbol='USD/SYP'").bind(instrumentId).first(),
      getReserveReferenceBounds(env.DB).then(value=>({value})).catch(error=>({error}))
    ]);
    if(!instrument)return json({ok:false,error:"السعر غير متاح حالياً"},409);
    if(!boundsResult.value)throw boundsResult.error;
    const referenceBounds=boundsResult.value;
    const marginAssetSymbol=direction==="long"?"SYP":"USD";
    const marginMinor=BigInt(Math.round(marginAmount*(direction==="long"?1:100)));
    const entry=marketQuote(instrument.priceMicro,direction==="long"?"ask":"bid"),lev=BigInt(leverage);
    const quantityBig=direction==="long"?(marginMinor*lev*1000000000000n+entry/2n)/entry:marginMinor*lev*10000n;
    if(marginMinor<=0n||marginMinor>9007199254740991n||quantityBig<=0n||quantityBig>9007199254740991n)
      return json({ok:false,error:"قيمة الهامش أو حجم الصفقة خارج النطاق"},400);
    const lock=tradeReserveLock(direction,quantityBig,entry,referenceBounds);
    if(lock<0n||lock>9007199254740991n)return json({ok:false,error:"تعذر حساب تغطية الصفقة"},409);
    await syncPlatformReserve(env.DB);
    const reserve=await env.DB.prepare("SELECT balance_minor AS balanceMinor,required_minor AS requiredMinor,reserved_minor AS reservedMinor,deficit_minor AS deficitMinor FROM platform_reserve_balances WHERE asset_symbol=?").bind(marginAssetSymbol).first();
    const balance=BigInt(reserve?.balanceMinor||0),required=BigInt(reserve?.requiredMinor||0),reserved=BigInt(reserve?.reservedMinor||0);
    if(required+lock>balance||reserved!==(required<balance?required:balance)||BigInt(reserve?.deficitMinor||0)>0n)
      return json({ok:false,error:"لا يمكن فتح الصفقة حالياً: احتياطي المنصة غير كافٍ لتغطية أقصى ربح محتمل ضمن نطاق السعر ±0.5 ليرة. يلزم تمويل الاحتياطي أولاً."},409);
    const quantityMicro=Number(quantityBig),marginCents=Number(marginMinor),reserveLock=Number(lock);
    const liquidationPriceMicro=Number((direction==="long"?entry*BigInt(leverage-1)/BigInt(leverage):entry*BigInt(leverage+1)/BigInt(leverage))||1n);
    const now=new Date().toISOString(),tradeId=crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO assets(id,symbol,name,is_active) VALUES('syr-lira','SYP','ليرة',1),('usd-dollar','USD','دولار أمريكي',1)"),
      env.DB.prepare("INSERT OR IGNORE INTO wallets(id,user_id,asset_id,balance_minor) SELECT lower(hex(randomblob(16))),?,a.id,0 FROM assets a WHERE a.symbol IN ('SYP','USD') AND NOT EXISTS(SELECT 1 FROM wallets w WHERE w.user_id=? AND w.asset_id=a.id)").bind(user.id,user.id)
    ]);
    const wallet=await env.DB.prepare("SELECT w.id FROM wallets w JOIN assets a ON a.id=w.asset_id WHERE w.user_id=? AND a.symbol=?").bind(user.id,marginAssetSymbol).first();
    if(!wallet)return json({ok:false,error:"محفظة العملة المطلوبة غير موجودة"},409);
    const results=await env.DB.batch([
      env.DB.prepare("UPDATE platform_reserve_balances SET required_minor=required_minor+?,reserved_minor=reserved_minor+?,updated_at=? WHERE asset_symbol=? AND required_minor=? AND reserved_minor=? AND balance_minor-reserved_minor>=?").bind(reserveLock,reserveLock,now,marginAssetSymbol,Number(required),Number(reserved),reserveLock),
      env.DB.prepare("UPDATE wallets SET balance_minor=balance_minor-?,updated_at=? WHERE id=? AND balance_minor>=? AND changes()=1").bind(marginCents,now,wallet.id,marginCents),
      env.DB.prepare("INSERT INTO paper_trades(id,user_id,instrument_id,direction,quantity_micro,entry_price_micro,leverage,margin_cents,margin_asset_symbol,liquidation_price_micro,status,opened_at) SELECT ?,?,?,?,?,?,?,?,?,?, 'open',? WHERE changes()=1").bind(tradeId,user.id,instrumentId,direction,quantityMicro,Number(entry),leverage,marginCents,marginAssetSymbol,liquidationPriceMicro,now),
      env.DB.prepare("INSERT INTO ledger_entries(id,wallet_id,entry_type,amount_minor,idempotency_key,created_by,note) SELECT ?,?,'debit',?,?,?,? WHERE changes()=1").bind(crypto.randomUUID(),wallet.id,marginCents,"paper-trade:"+tradeId+":margin",user.id,"حجز هامش صفقة "+(direction==="long"?"شراء":"بيع"))
    ]);
    if(!results?.[2]?.meta?.changes){
      await syncPlatformReserve(env.DB);
      if(!results?.[0]?.meta?.changes)return json({ok:false,error:"احتياطي المنصة غير كافٍ أو تغيرت التغطية المطلوبة. لا يمكن فتح صفقة جديدة حالياً."},409);
      return json({ok:false,error:"رصيد "+(marginAssetSymbol==="SYP"?"الليرة":"الدولار")+" غير كافٍ للهامش"},409);
    }
    const crossPositions=await repriceCrossMarginTrades(env.DB,user.id,marginAssetSymbol);
    const crossPosition=crossPositions.find(item=>item.id===tradeId);
    const crossLiquidationPriceMicro=crossPosition?.liquidationPriceMicro||liquidationPriceMicro;
    return json({ok:true,tradeId,direction,marginAmount,quantity:Number(quantityMicro)/1000000,leverage,marginCents,marginAssetSymbol,entryPriceMicro:Number(entry),liquidationPriceMicro:crossLiquidationPriceMicro,crossMargin:true,reserveLockedMinor:reserveLock});
  }

  if (url.pathname === "/api/paper/limit-order" && request.method === "POST") {
    if (!requireSameOrigin(request,url)) return json({ok:false,error:"طلب غير موثوق"},403);
    let body;try{body=await readJson(request);}catch{return json({ok:false,error:"بيانات الطلب غير صحيحة"},400);}
    const instrumentId=String(body.instrumentId||""),direction=String(body.direction||"");
    const marginAmount=Number(body.margin),leverage=Number(body.leverage),limitPrice=Number(body.limitPrice);
    if(!instrumentId||instrumentId.length>80||!["long","short"].includes(direction)||!Number.isFinite(marginAmount)||marginAmount<=0||marginAmount>1000000000000||!Number.isInteger(leverage)||leverage<1||leverage>20||!Number.isFinite(limitPrice)||limitPrice<=0||limitPrice>1000000000000)
      return json({ok:false,error:"تحقق من مبلغ الهامش والرافعة والسعر المحدد"},400);
    const validPrecision=direction==="long"?Number.isSafeInteger(marginAmount):Math.abs(marginAmount*100-Math.round(marginAmount*100))<=1e-8;
    if(!validPrecision)return json({ok:false,error:direction==="long"?"هامش الشراء بالليرة يجب أن يكون عدداً صحيحاً":"هامش البيع بالدولار يقبل منزلتين عشريتين كحد أقصى"},400);
    const instrument=await env.DB.prepare("SELECT i.id FROM market_instruments i JOIN market_prices p ON p.instrument_id=i.id WHERE i.id=? AND i.is_active=1 AND i.symbol='USD/SYP'").bind(instrumentId).first();
    if(!instrument)return json({ok:false,error:"السعر غير متاح حالياً"},409);
    const limitPriceMicro=Math.round(limitPrice*1000000);
    if(!Number.isSafeInteger(limitPriceMicro)||limitPriceMicro<=0)return json({ok:false,error:"السعر المحدد خارج النطاق"},400);
    const marginAssetSymbol=direction==="long"?"SYP":"USD";
    const marginMinor=Math.round(marginAmount*(direction==="long"?1:100));
    if(!Number.isSafeInteger(marginMinor)||marginMinor<=0)return json({ok:false,error:"قيمة الهامش خارج النطاق"},400);
    const wallet=await env.DB.prepare("SELECT w.id FROM wallets w JOIN assets a ON a.id=w.asset_id WHERE w.user_id=? AND a.symbol=?").bind(user.id,marginAssetSymbol).first();
    if(!wallet)return json({ok:false,error:"محفظة العملة المطلوبة غير موجودة"},409);
    const orderId=crypto.randomUUID(),now=new Date().toISOString();
    const result=await env.DB.batch([
      env.DB.prepare("UPDATE wallets SET balance_minor=balance_minor-?,updated_at=? WHERE id=? AND balance_minor>=?").bind(marginMinor,now,wallet.id,marginMinor),
      env.DB.prepare("INSERT INTO paper_limit_orders(id,user_id,instrument_id,direction,margin_minor,margin_asset_symbol,leverage,limit_price_micro,status,created_at) SELECT ?,?,?,?,?,?,?,?,'pending',? WHERE changes()=1").bind(orderId,user.id,instrumentId,direction,marginMinor,marginAssetSymbol,leverage,limitPriceMicro,now),
      env.DB.prepare("INSERT INTO ledger_entries(id,wallet_id,entry_type,amount_minor,idempotency_key,created_by,note) SELECT ?,?,'debit',?,?,?,? WHERE changes()=1").bind(crypto.randomUUID(),wallet.id,marginMinor,"paper-limit:"+orderId+":reserve",user.id,"حجز هامش أمر "+(direction==="long"?"شراء":"بيع")+" محدد")
    ]);
    if(!Number(result?.[1]?.meta?.changes||0))return json({ok:false,error:"رصيد "+(marginAssetSymbol==="SYP"?"الليرة":"الدولار")+" غير كافٍ للهامش"},409);
    await processPendingLimitOrders(env.DB);
    const saved=await env.DB.prepare("SELECT status,trade_id AS tradeId FROM paper_limit_orders WHERE id=? AND user_id=?").bind(orderId,user.id).first();
    return json({ok:true,orderId,status:saved?.status||"pending",tradeId:saved?.tradeId||null,limitPriceMicro,marginMinor,marginAssetSymbol});
  }

  if (url.pathname === "/api/paper/limit-order-cancel" && request.method === "POST") {
    if (!requireSameOrigin(request,url)) return json({ok:false,error:"طلب غير موثوق"},403);
    let body;try{body=await readJson(request);}catch{return json({ok:false,error:"بيانات الطلب غير صحيحة"},400);}
    const orderId=String(body.orderId||"");
    if(!orderId||orderId.length>80)return json({ok:false,error:"رقم الأمر غير صحيح"},400);
    const order=await env.DB.prepare("SELECT margin_minor AS marginMinor,margin_asset_symbol AS marginAssetSymbol FROM paper_limit_orders WHERE id=? AND user_id=? AND status='pending'").bind(orderId,user.id).first();
    if(!order)return json({ok:false,error:"الأمر لم يعد معلّقاً أو غير موجود"},409);
    const wallet=await env.DB.prepare("SELECT w.id FROM wallets w JOIN assets a ON a.id=w.asset_id WHERE w.user_id=? AND a.symbol=?").bind(user.id,order.marginAssetSymbol).first();
    if(!wallet)return json({ok:false,error:"محفظة الأمر غير موجودة"},409);
    const now=new Date().toISOString(),amount=Number(order.marginMinor);
    const result=await env.DB.batch([
      env.DB.prepare("UPDATE paper_limit_orders SET status='cancelled',cancelled_at=? WHERE id=? AND user_id=? AND status='pending' AND EXISTS(SELECT 1 FROM wallets WHERE id=? AND balance_minor<=9007199254740991-?)").bind(now,orderId,user.id,wallet.id,amount),
      env.DB.prepare("UPDATE wallets SET balance_minor=balance_minor+?,updated_at=? WHERE id=? AND changes()=1").bind(amount,now,wallet.id,amount),
      env.DB.prepare("INSERT INTO ledger_entries(id,wallet_id,entry_type,amount_minor,idempotency_key,created_by,note) SELECT ?,?,'credit',?,?,?,? WHERE changes()=1").bind(crypto.randomUUID(),wallet.id,amount,"paper-limit:"+orderId+":refund",user.id,"إعادة هامش أمر معلّق ملغى",orderId)
    ]);
    if(!Number(result?.[0]?.meta?.changes||0))return json({ok:false,error:"تم تنفيذ الأمر أو إلغاؤه مسبقاً"},409);
    if(!Number(result?.[1]?.meta?.changes||0))return json({ok:false,error:"تعذر إعادة الهامش تلقائياً؛ يرجى مراجعة المدير"},500);
    return json({ok:true,orderId,refundedMinor:amount,marginAssetSymbol:order.marginAssetSymbol});
  }

  if (url.pathname === "/api/paper/trade-close" && request.method === "POST") {
    if (!requireSameOrigin(request,url)) return json({ok:false,error:"طلب غير موثوق"},403);
    let body;try{body=await readJson(request);}catch{return json({ok:false,error:"بيانات الطلب غير صحيحة"},400);}
    const tradeId=String(body.tradeId||"");
    if(!tradeId||tradeId.length>80)return json({ok:false,error:"رقم الصفقة غير صحيح"},400);
    const trade=await env.DB.prepare("SELECT id,instrument_id,direction,quantity_micro AS quantityMicro,entry_price_micro AS entryPriceMicro,margin_cents AS marginCents,margin_asset_symbol AS marginAssetSymbol FROM paper_trades WHERE id=? AND user_id=? AND status='open'").bind(tradeId,user.id).first();
    if(!trade)return json({ok:false,error:"الصفقة مغلقة أو تمت تصفيتها أو غير موجودة"},404);
    const [price,reserveState,wallet,boundsResult]=await Promise.all([
      env.DB.prepare("SELECT price_micro AS priceMicro FROM market_prices WHERE instrument_id=?").bind(trade.instrument_id).first(),
      env.DB.prepare("SELECT reserved_minor AS reservedMinor FROM platform_reserve_balances WHERE asset_symbol=?").bind(trade.marginAssetSymbol).first(),
      env.DB.prepare("SELECT w.id,w.balance_minor AS balanceMinor FROM wallets w JOIN assets a ON a.id=w.asset_id WHERE w.user_id=? AND a.symbol=?").bind(user.id,trade.marginAssetSymbol).first(),
      getReserveReferenceBounds(env.DB).then(value=>({value})).catch(error=>({error}))
    ]);
    if(!price)return json({ok:false,error:"السعر الحالي غير متاح"},409);
    let bounds=null,lock=0n;
    if(boundsResult.value){
      bounds=boundsResult.value;
      lock=tradeReserveLock(trade.direction,trade.quantityMicro,trade.entryPriceMicro,bounds);
    }else{
      console.error("SYR_TRADER_RESERVE_CLOSE_SYNC",String(boundsResult.error));
    }
    const maxRelease=BigInt(Math.max(0,Number(reserveState?.reservedMinor||0)));
    const release=lock<maxRelease?lock:maxRelease;
    const exitPrice=marketQuote(price.priceMicro,trade.direction==="long"?"bid":"ask"),delta=exitPrice-BigInt(trade.entryPriceMicro);
    const rawPnl=trade.direction==="long"?delta*BigInt(trade.quantityMicro)/1000000000000n:BigInt(trade.quantityMicro)*(-delta)*100n/(BigInt(trade.entryPriceMicro)*1000000n);
    const margin=BigInt(trade.marginCents),walletBalance=BigInt(wallet?.balanceMinor||0);
    if(walletBalance<0n||walletBalance+margin>9007199254740991n)return json({ok:false,error:"رصيد الهامش المتقاطع خارج النطاق الآمن"},409);
    const maxLoss=margin+walletBalance,maxProfit=9007199254740991n-margin;
    const pnl=rawPnl < -maxLoss ? -maxLoss : rawPnl > maxProfit ? maxProfit : rawPnl;
    const pnlCents=Number(pnl),releaseCents=Number(margin+pnl),now=new Date().toISOString();
    if(!wallet)return json({ok:false,error:"محفظة الصفقة غير موجودة"},409);
    const reservePnl=BigInt(pnlCents),payout=reservePnl>0n?reservePnl:0n,gain=reservePnl<0n?-reservePnl:0n;
    const results=await env.DB.batch([
      env.DB.prepare("UPDATE wallets SET balance_minor=balance_minor+?,updated_at=? WHERE id=? AND balance_minor+?>=0 AND balance_minor<=9007199254740991-? AND EXISTS(SELECT 1 FROM paper_trades WHERE id=? AND user_id=? AND status='open')").bind(releaseCents,now,wallet.id,releaseCents,releaseCents,tradeId,user.id),
      env.DB.prepare("UPDATE platform_reserve_balances SET balance_minor=CASE WHEN ?>0 THEN balance_minor+MAX(0,?-deficit_minor) WHEN balance_minor>=? THEN balance_minor-? ELSE 0 END,deficit_minor=CASE WHEN ?>0 THEN MAX(0,deficit_minor-?) ELSE deficit_minor+MAX(0,?-balance_minor) END,reserved_minor=MIN(CASE WHEN ?>0 THEN balance_minor+MAX(0,?-deficit_minor) WHEN balance_minor>=? THEN balance_minor-? ELSE 0 END,MAX(0,reserved_minor-MIN(reserved_minor,?))),required_minor=MAX(0,required_minor-?),updated_at=? WHERE asset_symbol=? AND changes()=1 AND EXISTS(SELECT 1 FROM paper_trades WHERE id=? AND user_id=? AND status='open')")
        .bind(Number(gain),Number(gain),Number(payout),Number(payout),Number(gain),Number(gain),Number(payout),Number(gain),Number(gain),Number(payout),Number(payout),Number(release),Number(release),now,trade.marginAssetSymbol,tradeId,user.id),
      env.DB.prepare("UPDATE paper_trades SET status='closed',closed_at=?,exit_price_micro=?,pnl_cents=? WHERE id=? AND user_id=? AND status='open' AND changes()=1").bind(now,Number(exitPrice),pnlCents,tradeId,user.id),
      env.DB.prepare("INSERT INTO platform_reserve_ledger(id,asset_symbol,event_type,amount_minor,reference_id,note,created_at) SELECT ?,?,?,?,?,?,? WHERE changes()=1")
        .bind(crypto.randomUUID(),trade.marginAssetSymbol,pnlCents>0?"trade_payout":"trade_gain",Number(gain-payout),tradeId,pnlCents>0?"دفع ربح الصفقة":"تسجيل نتيجة الصفقة لصالح الاحتياطي",now),
      env.DB.prepare("INSERT INTO ledger_entries(id,wallet_id,entry_type,amount_minor,idempotency_key,created_by,note) SELECT ?,?,CASE WHEN ?>0 THEN 'credit' ELSE 'debit' END,ABS(?),?,?,? WHERE EXISTS(SELECT 1 FROM paper_trades WHERE id=? AND user_id=? AND status='closed') AND ?<>0")
        .bind(crypto.randomUUID(),wallet.id,releaseCents,releaseCents,"paper-trade:"+tradeId+":settlement",user.id,"تسوية صفقة مغلقة ضمن الهامش المتقاطع",tradeId,user.id,releaseCents)
    ]);
    if(!results?.[2]?.meta?.changes)return json({ok:false,error:"تعذر إغلاق الصفقة؛ حدّث الصفحة وحاول مجدداً"},409);
    try { await syncPlatformReserve(env.DB,bounds); } catch (error) { console.error("SYR_TRADER_RESERVE_POST_CLOSE_SYNC",String(error)); }
    await repriceCrossMarginTrades(env.DB,user.id,trade.marginAssetSymbol);
    return json({ok:true,tradeId,pnlCents,releaseCents,marginAssetSymbol:trade.marginAssetSymbol,exitPriceMicro:Number(exitPrice),reserveLockedReleased:Number(release),crossMargin:true});
  }

  if (url.pathname === "/api/paper/order" && request.method === "POST") {
    if (!requireSameOrigin(request,url)) return json({ok:false,error:"طلب غير موثوق"},403);
    let body; try { body=await readJson(request); } catch { return json({ok:false,error:"بيانات الطلب غير صحيحة"},400); }
    const instrumentId=String(body.instrumentId||"");
    const side=String(body.side||"");
    const quantity=Number(body.quantity);
    if(!instrumentId||instrumentId.length>80||!["buy","sell"].includes(side)||
      !Number.isFinite(quantity)||quantity<=0||quantity>1000000)
      return json({ok:false,error:"تحقق من الأداة والاتجاه والكمية"},400);
    const quantityMicro=Math.round(quantity*1000000);
    if(!Number.isSafeInteger(quantityMicro)||quantityMicro<=0)
      return json({ok:false,error:"الكمية بدقة غير مقبولة"},400);
    const instrument=await env.DB.prepare(`SELECT i.id,i.symbol,p.price_micro AS priceMicro
      FROM market_instruments i JOIN market_prices p ON p.instrument_id=i.id
      WHERE i.id=? AND i.is_active=1 AND i.symbol='USD/SYP'`).bind(instrumentId).first();
    if(!instrument)return json({ok:false,error:"لا يوجد سعر معتمد لهذه الأداة حالياً"},409);
    const notional=BigInt(instrument.priceMicro)*BigInt(quantityMicro);
    const totalBig=side==="buy"?(notional+9999999999n)/10000000000n:notional/10000000000n;
    if(totalBig<=0n||totalBig>9007199254740991n)return json({ok:false,error:"قيمة الصفقة أقل من سنت أو خارج النطاق"},400);
    const totalCents=Number(totalBig);
    const account=await env.DB.prepare("SELECT cash_cents AS cashCents FROM paper_accounts WHERE user_id=?").bind(user.id).first();
    const position=await env.DB.prepare("SELECT quantity_micro AS quantityMicro FROM paper_positions WHERE user_id=? AND instrument_id=?")
      .bind(user.id,instrumentId).first();
    if(side==="buy"&&Number(account?.cashCents||0)<totalCents)
      return json({ok:false,error:"رصيد التداول التجريبي غير كافٍ"},409);
    if(side==="sell"&&Number(position?.quantityMicro||0)<quantityMicro)
      return json({ok:false,error:"الكمية المملوكة تجريبياً غير كافية للبيع"},409);
    const now=new Date().toISOString(),orderId=crypto.randomUUID();
    const orderInsert=env.DB.prepare(`INSERT INTO paper_orders (id,user_id,instrument_id,side,quantity_micro,price_micro,total_cents)
      SELECT ?,?,?,?,?,?,? WHERE changes()=1`).bind(orderId,user.id,instrumentId,side,quantityMicro,instrument.priceMicro,totalCents);
    const ledgerInsert=env.DB.prepare(`INSERT INTO paper_ledger
      (id,user_id,order_id,entry_type,cash_delta_cents,quantity_delta_micro,instrument_id,price_micro,created_at)
      SELECT ?,?,?,?,?,?,?,?,? WHERE changes()=1`).bind(crypto.randomUUID(),user.id,orderId,side,
        side==="buy"?-totalCents:totalCents,side==="buy"?quantityMicro:-quantityMicro,
        instrumentId,instrument.priceMicro,now);
    const statements=side==="buy"?[
      env.DB.prepare(`UPDATE paper_accounts SET cash_cents=cash_cents-?,updated_at=?
        WHERE user_id=? AND cash_cents>=?
          AND EXISTS(SELECT 1 FROM market_instruments WHERE id=? AND is_active=1)
          AND NOT EXISTS(SELECT 1 FROM paper_positions
            WHERE user_id=? AND instrument_id=? AND quantity_micro>9007199254740991-?)`)
        .bind(totalCents,now,user.id,totalCents,instrumentId,user.id,instrumentId,quantityMicro),
      env.DB.prepare(`INSERT INTO paper_positions (user_id,instrument_id,quantity_micro)
        SELECT ?,?,? WHERE changes()=1
        ON CONFLICT(user_id,instrument_id) DO UPDATE SET quantity_micro=quantity_micro+excluded.quantity_micro
        WHERE quantity_micro<=9007199254740991-excluded.quantity_micro`)
        .bind(user.id,instrumentId,quantityMicro),
      orderInsert,
      ledgerInsert
    ]:[
      env.DB.prepare(`UPDATE paper_positions SET quantity_micro=quantity_micro-?
        WHERE user_id=? AND instrument_id=? AND quantity_micro>=?
          AND EXISTS(SELECT 1 FROM paper_accounts WHERE user_id=? AND cash_cents<=9007199254740991-?)
          AND EXISTS(SELECT 1 FROM market_instruments WHERE id=? AND is_active=1)`)
        .bind(quantityMicro,user.id,instrumentId,quantityMicro,user.id,totalCents,instrumentId),
      env.DB.prepare("UPDATE paper_accounts SET cash_cents=cash_cents+?,updated_at=? WHERE user_id=? AND cash_cents<=9007199254740991-? AND changes()=1")
        .bind(totalCents,now,user.id,totalCents),
      orderInsert,
      ledgerInsert
    ];
    let results;
    try { results=await env.DB.batch(statements); }
    catch { return json({ok:false,error:"تعذر تنفيذ الأمر التجريبي؛ لم يتم اعتماد العملية"},409); }
    if(!results?.[results.length-1]?.meta?.changes)
      return json({ok:false,error:side==="buy"?"رصيد التداول التجريبي غير كافٍ":"الكمية المملوكة تجريبياً غير كافية"},409);
    return json({ok:true,orderId,side,symbol:instrument.symbol,quantity,price:Number(instrument.priceMicro)/1000000,totalCents});
  }

  if (url.pathname === "/api/market/rate" && request.method === "GET") {
    const rate = await env.DB.prepare(
      "SELECT base_symbol AS baseSymbol, quote_symbol AS quoteSymbol, rate AS rate, updated_at AS updatedAt FROM exchange_rates WHERE base_symbol='USD' AND quote_symbol='SYP' LIMIT 1"
    ).first();
    return json({ ok: true, rate: rate || null });
  }

  if (url.pathname === "/api/admin/exchange-rate" && request.method === "POST") {
    if (user.role !== "admin") return json({ ok: false, error: "غير مصرح" }, 403);
    if (!requireSameOrigin(request, url)) return json({ ok: false, error: "طلب غير موثوق" }, 403);
    let body;
    try { body = await readJson(request); } catch { return json({ ok: false, error: "بيانات الطلب غير صحيحة" }, 400); }
    const rate=Number(body.rate);
    if(!Number.isFinite(rate)||rate<=0||rate>1000000000)
      return json({ok:false,error:"سعر الصرف غير صحيح"},400);
    const priceMicro=Math.round(rate*1000000),now=new Date().toISOString();
    if(!Number.isSafeInteger(priceMicro)||priceMicro<=0)
      return json({ok:false,error:"سعر الصرف خارج النطاق المقبول"},400);
    await ensureSypMarket(env.DB);
    const current=await env.DB.prepare("SELECT price_micro AS priceMicro FROM market_prices WHERE instrument_id='syr-usd-syp'").first();
    const previousPriceMicro=Number(current?.priceMicro||priceMicro);
    if(!Number.isSafeInteger(previousPriceMicro)||previousPriceMicro<=0)
      return json({ok:false,error:"تعذر قراءة السعر الحالي"},409);
    const required=await reserveRequirements(env.DB,{minReference:priceMicro,maxReference:priceMicro});
    const requiredSyp=Number(required.SYP),requiredUsd=Number(required.USD);
    if(!Number.isSafeInteger(requiredSyp)||!Number.isSafeInteger(requiredUsd))
      return json({ok:false,error:"التغطية المطلوبة تتجاوز النطاق المحاسبي"},409);
    const changes=await env.DB.batch([
      env.DB.prepare("UPDATE platform_reserve_balances SET required_minor=CASE asset_symbol WHEN 'SYP' THEN ? ELSE ? END,reserved_minor=CASE asset_symbol WHEN 'SYP' THEN ? ELSE ? END,updated_at=? WHERE asset_symbol IN ('SYP','USD') AND (SELECT COUNT(*) FROM platform_reserve_balances WHERE deficit_minor=0 AND ((asset_symbol='SYP' AND balance_minor>=?) OR (asset_symbol='USD' AND balance_minor>=?)))=2")
        .bind(requiredSyp,requiredUsd,requiredSyp,requiredUsd,now,requiredSyp,requiredUsd),
      env.DB.prepare("UPDATE market_prices SET price_micro=?,updated_by=?,updated_at=? WHERE instrument_id='syr-usd-syp' AND changes()=2")
        .bind(priceMicro,user.id,now),
      env.DB.prepare("INSERT INTO market_price_history(id,instrument_id,price_micro,source,created_at) SELECT ?,'syr-usd-syp',?,'manual',? WHERE changes()=1")
        .bind(crypto.randomUUID(),priceMicro,now),
      env.DB.prepare("INSERT INTO exchange_rates(id,base_symbol,quote_symbol,rate,updated_by,updated_at) SELECT 'usd-syp','USD','SYP',?,?,? WHERE changes()=1 ON CONFLICT(base_symbol,quote_symbol) DO UPDATE SET rate=excluded.rate,updated_by=excluded.updated_by,updated_at=excluded.updated_at")
        .bind(rate,user.id,now),
      env.DB.prepare("INSERT INTO market_bots(instrument_id,enabled,volatility_bps,drift_bps,updated_by,updated_at) SELECT 'syr-usd-syp',0,80,0,?,? WHERE changes()=1 ON CONFLICT(instrument_id) DO UPDATE SET enabled=0,updated_by=excluded.updated_by,updated_at=excluded.updated_at")
        .bind(user.id,now)
    ]);
    if(!changes?.[1]?.meta?.changes)
      return json({ok:false,error:"تعذر اعتماد السعر: الاحتياطي الحالي لا يغطي متطلبات الصفقات المفتوحة عند السعر الجديد."},409);
    const update={instrumentId:"syr-usd-syp",priceMicro,updatedAt:now};
    await publishMarketPrice(env,update);
    if(previousPriceMicro!==priceMicro)
      await notifyTelegramPriceChange(env,previousPriceMicro,priceMicro).catch(error=>console.error("SYR_TRADER_TELEGRAM_STATE_ERROR",error instanceof Error?error.message:String(error)));
    return json({ok:true,rate,priceMicro,updatedAt:now,appliedImmediately:true,botEnabled:false});
  }

  if (url.pathname === "/api/wallet/member-code" && request.method === "GET") {
    const row=await env.DB.prepare("SELECT code FROM member_codes WHERE user_id=?").bind(user.id).first();
    return json({ok:true,memberCode:row?.code||null});
  }
  if (url.pathname === "/api/wallet/deposit" && request.method === "POST") {
    if(!requireSameOrigin(request,url))return json({ok:false,error:"طلب غير موثوق"},403);
    if(Number(request.headers.get("content-length")||0)>1200000)return json({ok:false,error:"حجم الطلب أكبر من المسموح"},413);
    let form;try{form=await request.formData();}catch{return json({ok:false,error:"تعذر قراءة بيانات الإيداع"},400);}
    const amountText=String(form.get("amount")||"");
    const amount=Number(amountText),file=form.get("proof");
    const amountMinor=Math.round(amount*100);
    if(!/^\d+(\.\d{1,2})?$/.test(amountText)||!Number.isFinite(amount)||amount<=0||amount>10000000||!Number.isSafeInteger(amountMinor)||amountMinor<=0)return json({ok:false,error:"المبلغ غير مسموح. أدخل مبلغاً بالدولار بين 0.01 و10,000,000 وبحد أقصى منزلتين عشريتين."},400);
    if(!file||typeof file.arrayBuffer!=="function"||file.size<1||file.size>850000)return json({ok:false,error:"أرفق صورة بحجم لا يتجاوز 850 كيلوبايت"},400);
    const mime=String(file.type||"").toLowerCase();
    if(!["image/jpeg","image/png","image/webp"].includes(mime))return json({ok:false,error:"الصورة يجب أن تكون JPG أو PNG أو WEBP"},400);
    const bytes=new Uint8Array(await file.arrayBuffer());
    const jpeg=bytes[0]===255&&bytes[1]===216&&bytes[2]===255,png=bytes[0]===137&&bytes[1]===80&&bytes[2]===78&&bytes[3]===71,webp=String.fromCharCode(...bytes.subarray(0,4))==="RIFF"&&String.fromCharCode(...bytes.subarray(8,12))==="WEBP";
    if(!(mime==="image/jpeg"&&jpeg)&&!(mime==="image/png"&&png)&&!(mime==="image/webp"&&webp))return json({ok:false,error:"محتوى الصورة لا يطابق نوع الملف"},400);
    const wallet=await env.DB.prepare("SELECT w.id FROM wallets w JOIN assets a ON a.id=w.asset_id WHERE w.user_id=? AND a.symbol='USD'").bind(user.id).first();
    if(!wallet)return json({ok:false,error:"محفظة الدولار غير موجودة"},409);
    const id=crypto.randomUUID();
    await env.DB.prepare("INSERT INTO deposit_requests(id,user_id,amount_minor,asset_symbol,proof_base64,proof_mime,proof_name) VALUES(?,?,?,'USD',?,?,?)").bind(id,user.id,amountMinor,bytesToBase64(bytes),mime,String(file.name||"proof").slice(0,120)).run();
    return json({ok:true,requestId:id,status:"pending"});
  }
  if (url.pathname === "/api/wallet/withdrawal" && request.method === "POST") {
    if(!requireSameOrigin(request,url))return json({ok:false,error:"طلب غير موثوق"},403);
    let body;try{body=await readJson(request);}catch{return json({ok:false,error:"بيانات الطلب غير صحيحة"},400);}
    const amount=Number(body.amount),details=String(body.payoutDetails||"").trim();
    if(!Number.isSafeInteger(amount)||amount<=0||amount>1000000000||details.length<5||details.length>300)return json({ok:false,error:"تحقق من مبلغ السحب وبيانات الاستلام"},400);
    const wallet=await env.DB.prepare("SELECT w.id FROM wallets w JOIN assets a ON a.id=w.asset_id WHERE w.user_id=? AND a.symbol='SYP'").bind(user.id).first();
    if(!wallet)return json({ok:false,error:"محفظة الليرة غير موجودة"},409);
    const id=crypto.randomUUID(),now=new Date().toISOString();
    const result=await env.DB.batch([
      env.DB.prepare("UPDATE wallets SET balance_minor=balance_minor-?,updated_at=? WHERE id=? AND balance_minor>=?").bind(amount,now,wallet.id,amount),
      env.DB.prepare("INSERT INTO withdrawal_requests(id,user_id,amount_minor,payout_details) SELECT ?,?,?,? WHERE changes()=1").bind(id,user.id,amount,details),
      env.DB.prepare("INSERT INTO ledger_entries(id,wallet_id,entry_type,amount_minor,idempotency_key,created_by,note) SELECT ?,?,'debit',?,?,?,'حجز مبلغ طلب سحب بانتظار مراجعة المدير' WHERE EXISTS(SELECT 1 FROM withdrawal_requests WHERE id=?)").bind(crypto.randomUUID(),wallet.id,amount,"withdrawal:"+id,user.id,id)
    ]);
    if(!result?.[0]?.meta?.changes)return json({ok:false,error:"رصيد الليرة غير كافٍ"},409);
    return json({ok:true,requestId:id,status:"pending"});
  }
  if (url.pathname === "/api/wallet/exchange" && request.method === "POST") {
    if(!requireSameOrigin(request,url))return json({ok:false,error:"طلب غير موثوق"},403);
    let body;try{body=await readJson(request);}catch{return json({ok:false,error:"بيانات الطلب غير صحيحة"},400);}
    const direction=String(body.direction||"");
    const amount=Number(body.amount);
    if(!["USD_TO_SYP","SYP_TO_USD"].includes(direction)||!Number.isFinite(amount)||amount<=0||amount>10000000000){
      return json({ok:false,error:"تحقق من اتجاه التحويل والمبلغ"},400);
    }
    const sourceSymbol=direction==="USD_TO_SYP"?"USD":"SYP";
    const targetSymbol=direction==="USD_TO_SYP"?"SYP":"USD";
    if((sourceSymbol==="SYP"&&!Number.isSafeInteger(amount))||(sourceSymbol==="USD"&&Math.abs(amount*100-Math.round(amount*100))>1e-8)){
      return json({ok:false,error:"مبلغ الدولار يجب أن يحتوي منزلتين عشريتين كحد أقصى، والليرة أعداد صحيحة"},400);
    }
    const sourceMinor=sourceSymbol==="USD"?Math.round(amount*100):amount;
    if(!Number.isSafeInteger(sourceMinor)||sourceMinor<=0)return json({ok:false,error:"المبلغ خارج النطاق المقبول"},400);
    const rateRow=await env.DB.prepare("SELECT rate FROM exchange_rates WHERE base_symbol='USD' AND quote_symbol='SYP' LIMIT 1").first();
    const rate=Number(rateRow?.rate||0);
    if(!Number.isFinite(rate)||rate<=0)return json({ok:false,error:"سعر الصرف غير محدد من الإدارة بعد"},409);
    const targetMinor=direction==="USD_TO_SYP"?Math.round(sourceMinor*rate/100):Math.round(sourceMinor/rate*100);
    if(!Number.isSafeInteger(targetMinor)||targetMinor<=0||targetMinor>9007199254740991)return json({ok:false,error:"الناتج خارج النطاق المقبول"},400);
    const [source,target]=await Promise.all([
      env.DB.prepare("SELECT w.id AS id,w.balance_minor AS balanceMinor FROM wallets w JOIN assets a ON a.id=w.asset_id WHERE w.user_id=? AND a.symbol=?").bind(user.id,sourceSymbol).first(),
      env.DB.prepare("SELECT w.id AS id,w.balance_minor AS balanceMinor FROM wallets w JOIN assets a ON a.id=w.asset_id WHERE w.user_id=? AND a.symbol=?").bind(user.id,targetSymbol).first()
    ]);
    if(!source||!target)return json({ok:false,error:"إحدى المحافظ غير موجودة"},409);
    if(Number(target.balanceMinor)>9007199254740991-targetMinor)return json({ok:false,error:"رصيد المحفظة المستقبلة تجاوز الحد المسموح"},409);
    const id=crypto.randomUUID(),now=new Date().toISOString();
    const sourceLabel=sourceSymbol==="USD"?"دولار":"ليرة",targetLabel=targetSymbol==="USD"?"دولار":"ليرة";
    const rateNote="تحويل عملة بسعر 1 دولار = "+rate+" ليرة";
    const batch=await env.DB.batch([
      env.DB.prepare("UPDATE wallets SET balance_minor=balance_minor-?,updated_at=? WHERE id=? AND balance_minor>=? AND EXISTS(SELECT 1 FROM wallets WHERE id=? AND balance_minor<=9007199254740991-?)").bind(sourceMinor,now,source.id,sourceMinor,target.id,targetMinor),
      env.DB.prepare("UPDATE wallets SET balance_minor=balance_minor+?,updated_at=? WHERE id=? AND changes()=1 AND balance_minor<=9007199254740991-?").bind(targetMinor,now,target.id,targetMinor),
      env.DB.prepare("INSERT INTO ledger_entries(id,wallet_id,entry_type,amount_minor,idempotency_key,created_by,note) SELECT ?,?,'debit',?,?,?,? WHERE changes()=1").bind(crypto.randomUUID(),source.id,sourceMinor,"exchange:"+id+":out",user.id,rateNote),
      env.DB.prepare("INSERT INTO ledger_entries(id,wallet_id,entry_type,amount_minor,idempotency_key,created_by,note) SELECT ?,?,'credit',?,?,?,? WHERE changes()=1").bind(crypto.randomUUID(),target.id,targetMinor,"exchange:"+id+":in",user.id,rateNote)
    ]);
    if(!batch?.[0]?.meta?.changes)return json({ok:false,error:"رصيد "+sourceLabel+" غير كافٍ"},409);
    if(!batch?.[1]?.meta?.changes)return json({ok:false,error:"تعذر إضافة المبلغ إلى محفظة "+targetLabel},409);
    return json({ok:true,sourceSymbol,targetSymbol,sourceMinor,targetMinor,rate});
  }
  if (url.pathname === "/api/wallet/member" && request.method === "GET") {
    if(!requireSameOrigin(request,url))return json({ok:false,error:"طلب غير موثوق"},403);
    const code=String(url.searchParams.get("code")||"").trim();
    if(!/^[0-9]{10}$/.test(code))return json({ok:false,error:"رقم الحساب غير صحيح"},400);
    const recipient=await env.DB.prepare("SELECT u.id,u.display_name AS displayName,m.code AS memberCode FROM member_codes m JOIN users u ON u.id=m.user_id WHERE m.code=? AND u.status='active'").bind(code).first();
    if(!recipient)return json({ok:false,error:"الحساب غير موجود أو غير نشط"},404);
    if(recipient.id===user.id)return json({ok:false,error:"لا يمكنك التحويل إلى حسابك نفسه"},400);
    return json({ok:true,displayName:recipient.displayName,memberCode:recipient.memberCode});
  }
  if (url.pathname === "/api/wallet/transfer" && request.method === "POST") {
    if(!requireSameOrigin(request,url))return json({ok:false,error:"طلب غير موثوق"},403);
    let body;try{body=await readJson(request);}catch{return json({ok:false,error:"بيانات الطلب غير صحيحة"},400);}
    const code=String(body.memberCode||"").trim(),assetSymbol=String(body.assetSymbol||"").toUpperCase(),amountMinor=Number(body.amountMinor);
    if(!/^[0-9]{10}$/.test(code)||!["SYP","USD"].includes(assetSymbol)||!Number.isSafeInteger(amountMinor)||amountMinor<=0||amountMinor>1000000000000||(assetSymbol==="SYP"&&amountMinor>1000000000))return json({ok:false,error:"أدخل رقم العضو والعملة والمبلغ بشكل صحيح"},400);
    const assetId=assetSymbol==="USD"?"usd-dollar":"syr-lira";
    const recipient=await env.DB.prepare("SELECT u.id,u.display_name AS displayName FROM member_codes m JOIN users u ON u.id=m.user_id WHERE m.code=? AND u.status='active'").bind(code).first();
    if(!recipient)return json({ok:false,error:"رقم العضو غير موجود أو حسابه غير نشط"},404);
    if(recipient.id===user.id)return json({ok:false,error:"لا يمكنك التحويل إلى حسابك نفسه"},400);
    const [sw,rw]=await Promise.all([
      env.DB.prepare("SELECT id FROM wallets WHERE user_id=? AND asset_id=?").bind(user.id,assetId).first(),
      env.DB.prepare("SELECT id FROM wallets WHERE user_id=? AND asset_id=?").bind(recipient.id,assetId).first()
    ]);
    if(!sw||!rw)return json({ok:false,error:"محفظة العملة غير موجودة لدى أحد الطرفين"},409);
    const id=crypto.randomUUID(),now=new Date().toISOString();
    const result=await env.DB.batch([
      env.DB.prepare("UPDATE wallets SET balance_minor=balance_minor-?,updated_at=? WHERE id=? AND balance_minor>=? AND EXISTS(SELECT 1 FROM wallets WHERE id=? AND balance_minor<=9007199254740991-?)").bind(amountMinor,now,sw.id,amountMinor,rw.id,amountMinor),
      env.DB.prepare("UPDATE wallets SET balance_minor=balance_minor+?,updated_at=? WHERE id=? AND changes()=1 AND balance_minor<=9007199254740991-?").bind(amountMinor,now,rw.id,amountMinor),
      env.DB.prepare("INSERT INTO internal_transfers(id,sender_id,recipient_id,amount_minor,asset_symbol) SELECT ?,?,?,?,? WHERE changes()=1").bind(id,user.id,recipient.id,amountMinor,assetSymbol),
      env.DB.prepare("INSERT INTO ledger_entries(id,wallet_id,entry_type,amount_minor,idempotency_key,created_by,note) SELECT ?,?,'debit',?,?,?,? WHERE EXISTS(SELECT 1 FROM internal_transfers WHERE id=?)").bind(crypto.randomUUID(),sw.id,amountMinor,"transfer:"+id+":out",user.id,"تحويل صادر إلى عضو داخل المنصة ("+assetSymbol+")",id),
      env.DB.prepare("INSERT INTO ledger_entries(id,wallet_id,entry_type,amount_minor,idempotency_key,created_by,note) SELECT ?,?,'credit',?,?,?,? WHERE EXISTS(SELECT 1 FROM internal_transfers WHERE id=?)").bind(crypto.randomUUID(),rw.id,amountMinor,"transfer:"+id+":in",user.id,"تحويل وارد من عضو داخل المنصة ("+assetSymbol+")",id)
    ]);
    if(!result?.[0]?.meta?.changes||!result?.[1]?.meta?.changes)return json({ok:false,error:"تعذر التحويل؛ تحقق من الرصيد"},409);
    return json({ok:true,transferId:id,recipientName:recipient.displayName,amountMinor,assetSymbol});
  }
  if (url.pathname === "/api/wallet/finance-requests" && request.method === "GET") {
    const [deposits,withdrawals,transfers]=await Promise.all([
      env.DB.prepare("SELECT id,amount_minor AS amount,asset_symbol AS assetSymbol,status,created_at AS createdAt FROM deposit_requests WHERE user_id=? ORDER BY created_at DESC LIMIT 30").bind(user.id).all(),
      env.DB.prepare("SELECT id,amount_minor AS amount,status,payout_details AS payoutDetails,created_at AS createdAt FROM withdrawal_requests WHERE user_id=? ORDER BY created_at DESC LIMIT 30").bind(user.id).all(),
      env.DB.prepare("SELECT t.id,t.amount_minor AS amount,t.asset_symbol AS assetSymbol,t.created_at AS createdAt,CASE WHEN t.sender_id=? THEN 'out' ELSE 'in' END AS direction,CASE WHEN t.sender_id=? THEN ur.display_name ELSE us.display_name END AS otherName,CASE WHEN t.sender_id=? THEN mr.code ELSE ms.code END AS otherCode FROM internal_transfers t JOIN users us ON us.id=t.sender_id JOIN users ur ON ur.id=t.recipient_id JOIN member_codes ms ON ms.user_id=us.id JOIN member_codes mr ON mr.user_id=ur.id WHERE t.sender_id=? OR t.recipient_id=? ORDER BY t.created_at DESC LIMIT 30").bind(user.id,user.id,user.id,user.id,user.id).all()
    ]);
    return json({ok:true,deposits:deposits.results||[],withdrawals:withdrawals.results||[],transfers:transfers.results||[]});
  }

  if (url.pathname === "/api/admin/platform-reserve" && request.method === "GET") {
    if(user.role!=="admin")return json({ok:false,error:"غير مصرح"},403);
    const [balances,movements,ledger]=await Promise.all([
      env.DB.prepare("SELECT asset_symbol AS assetSymbol,balance_minor AS balanceMinor,reserved_minor AS reservedMinor,required_minor AS requiredMinor,deficit_minor AS deficitMinor,(balance_minor-reserved_minor) AS availableMinor FROM platform_reserve_balances ORDER BY asset_symbol").all(),
      env.DB.prepare("SELECT m.id,m.asset_symbol AS assetSymbol,m.amount_minor AS amountMinor,m.external_reference AS externalReference,m.note,m.created_at AS createdAt,u.display_name AS createdBy FROM platform_reserve_movements m JOIN users u ON u.id=m.created_by ORDER BY m.created_at DESC LIMIT 50").all(),
      env.DB.prepare("SELECT id,asset_symbol AS assetSymbol,event_type AS eventType,amount_minor AS amountMinor,reference_id AS referenceId,note,created_at AS createdAt FROM platform_reserve_ledger ORDER BY created_at DESC LIMIT 50").all()
    ]);
    return json({ok:true,balances:balances.results||[],movements:movements.results||[],ledger:ledger.results||[]});
  }
  if (url.pathname === "/api/admin/platform-reserve/topup" && request.method === "POST") {
    if(user.role!=="admin")return json({ok:false,error:"غير مصرح"},403);
    if(!requireSameOrigin(request,url))return json({ok:false,error:"طلب غير موثوق"},403);
    let body;try{body=await readJson(request);}catch{return json({ok:false,error:"بيانات الطلب غير صحيحة"},400);}
    const assetSymbol=String(body.assetSymbol||""),amountMinor=Number(body.amountMinor);
    const externalReference=String(body.externalReference||"").trim(),note=String(body.note||"").trim();
    if(body.confirmedExternalFunding!==true||!["SYP","USD"].includes(assetSymbol)||!Number.isSafeInteger(amountMinor)||amountMinor<=0||amountMinor>1000000000000000||externalReference.length<3||externalReference.length>120||note.length<3||note.length>240)
      return json({ok:false,error:"أدخل العملة والمبلغ ومرجع التمويل والملاحظة بشكل صحيح"},400);
    const id=crypto.randomUUID(),now=new Date().toISOString();
    let result;
    try {
      result=await env.DB.batch([
        env.DB.prepare("UPDATE platform_reserve_balances SET balance_minor=balance_minor+MAX(0,?-deficit_minor),deficit_minor=MAX(0,deficit_minor-?),updated_at=? WHERE asset_symbol=? AND balance_minor<=9007199254740991-MAX(0,?-deficit_minor)").bind(amountMinor,amountMinor,now,assetSymbol,amountMinor),
        env.DB.prepare("INSERT INTO platform_reserve_movements(id,asset_symbol,amount_minor,external_reference,note,created_by,created_at) SELECT ?,?,?,?,?,?,? WHERE changes()=1").bind(id,assetSymbol,amountMinor,externalReference,note,user.id,now),
        env.DB.prepare("INSERT INTO platform_reserve_ledger(id,asset_symbol,event_type,amount_minor,reference_id,note,created_at) SELECT ?,?,'funding',?,?,?,? WHERE changes()=1").bind(crypto.randomUUID(),assetSymbol,amountMinor,assetSymbol+":"+externalReference,"تمويل خارجي أضافه المدير: "+note,now)
      ]);
    } catch {
      const duplicate=await env.DB.prepare("SELECT id FROM platform_reserve_movements WHERE asset_symbol=? AND external_reference=?").bind(assetSymbol,externalReference).first();
      if(duplicate)return json({ok:false,error:"مرجع التمويل مسجل مسبقاً لهذه العملة"},409);
      throw new Error("تعذر تسجيل تمويل الاحتياطي");
    }
    if(!result?.[0]?.meta?.changes||!result?.[1]?.meta?.changes||!result?.[2]?.meta?.changes)return json({ok:false,error:"تعذر إضافة المبلغ؛ تحقق من الرصيد أو المرجع"},409);
    let coverageSynced=true;
    try { await syncPlatformReserve(env.DB); } catch (error) { coverageSynced=false; console.error("SYR_TRADER_RESERVE_POST_FUNDING_SYNC",String(error)); }
    const balance=await env.DB.prepare("SELECT balance_minor AS balanceMinor,reserved_minor AS reservedMinor,required_minor AS requiredMinor,deficit_minor AS deficitMinor FROM platform_reserve_balances WHERE asset_symbol=?").bind(assetSymbol).first();
    return json({ok:true,assetSymbol,amountMinor,balance,coverageSynced});
  }

  if (url.pathname === "/api/admin/finance-requests" && request.method === "GET") {
    if(user.role!=="admin")return json({ok:false,error:"غير مصرح"},403);
    const [deposits,withdrawals]=await Promise.all([
      env.DB.prepare("SELECT d.id,d.amount_minor AS amount,d.asset_symbol AS assetSymbol,d.status,d.created_at AS createdAt,u.display_name AS displayName,u.email,m.code AS memberCode,d.proof_mime AS proofMime FROM deposit_requests d JOIN users u ON u.id=d.user_id JOIN member_codes m ON m.user_id=u.id ORDER BY CASE d.status WHEN 'pending' THEN 0 ELSE 1 END,d.created_at DESC LIMIT 100").all(),
      env.DB.prepare("SELECT w.id,w.amount_minor AS amount,w.status,w.payout_details AS payoutDetails,w.created_at AS createdAt,u.display_name AS displayName,u.email,m.code AS memberCode FROM withdrawal_requests w JOIN users u ON u.id=w.user_id JOIN member_codes m ON m.user_id=u.id ORDER BY CASE w.status WHEN 'pending' THEN 0 ELSE 1 END,w.created_at DESC LIMIT 100").all()
    ]);
    return json({ok:true,deposits:deposits.results||[],withdrawals:withdrawals.results||[]});
  }
  if (url.pathname === "/api/admin/deposit-proof" && request.method === "GET") {
    if(user.role!=="admin")return json({ok:false,error:"غير مصرح"},403);
    const proof=await env.DB.prepare("SELECT proof_base64 AS data,proof_mime AS mime FROM deposit_requests WHERE id=?").bind(String(url.searchParams.get("id")||"")).first();
    if(!proof)return json({ok:false,error:"إثبات الإيداع غير موجود"},404);
    const binary=atob(proof.data),bytes=new Uint8Array(binary.length);for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);
    return new Response(bytes,{headers:{"content-type":proof.mime,"cache-control":"private, no-store","x-content-type-options":"nosniff","content-disposition":"inline"}});
  }
  if (url.pathname === "/api/admin/deposit-review" && request.method === "POST") {
    if(user.role!=="admin")return json({ok:false,error:"غير مصرح"},403);
    if(!requireSameOrigin(request,url))return json({ok:false,error:"طلب غير موثوق"},403);
    let body;try{body=await readJson(request);}catch{return json({ok:false,error:"بيانات الطلب غير صحيحة"},400);}
    const id=String(body.requestId||""),decision=String(body.decision||"");
    if(!id||!["approve","reject"].includes(decision))return json({ok:false,error:"بيانات المراجعة غير صحيحة"},400);
    const row=await env.DB.prepare("SELECT user_id AS userId,amount_minor AS amount,asset_symbol AS assetSymbol FROM deposit_requests WHERE id=? AND status='pending'").bind(id).first();
    if(!row)return json({ok:false,error:"طلب الإيداع غير موجود أو تمت مراجعته"},409);
    if(decision==="reject"){
      const r=await env.DB.prepare("UPDATE deposit_requests SET status='rejected',reviewed_by=?,reviewed_at=? WHERE id=? AND status='pending'").bind(user.id,new Date().toISOString(),id).run();
      if(!r.meta?.changes)return json({ok:false,error:"تمت مراجعة الطلب مسبقاً"},409);
      return json({ok:true,status:"rejected"});
    }
    const assetId=row.assetSymbol==="USD"?"usd-dollar":"syr-lira";
    const wallet=await env.DB.prepare("SELECT id FROM wallets WHERE user_id=? AND asset_id=?").bind(row.userId,assetId).first();
    if(!wallet)return json({ok:false,error:"محفظة العضو غير موجودة"},409);
    const now=new Date().toISOString();
    const r=await env.DB.batch([
      env.DB.prepare("UPDATE wallets SET balance_minor=balance_minor+?,updated_at=? WHERE id=? AND balance_minor<=9007199254740991-? AND EXISTS(SELECT 1 FROM deposit_requests WHERE id=? AND status='pending')").bind(row.amount,now,wallet.id,row.amount,id),
      env.DB.prepare("UPDATE deposit_requests SET status='approved',reviewed_by=?,reviewed_at=? WHERE id=? AND status='pending' AND changes()=1").bind(user.id,now,id),
      env.DB.prepare("INSERT INTO ledger_entries(id,wallet_id,entry_type,amount_minor,idempotency_key,created_by,note) SELECT ?,?,'credit',?,?,?,'إيداع معتمد من المدير' WHERE changes()=1").bind(crypto.randomUUID(),wallet.id,row.amount,"deposit:"+id,user.id)
    ]);
    if(!r?.[0]?.meta?.changes||!r?.[1]?.meta?.changes)return json({ok:false,error:"تعذر اعتماد الإيداع؛ لم يتغير الرصيد"},409);
    return json({ok:true,status:"approved"});
  }
  if (url.pathname === "/api/admin/withdrawal-review" && request.method === "POST") {
    if(user.role!=="admin")return json({ok:false,error:"غير مصرح"},403);
    if(!requireSameOrigin(request,url))return json({ok:false,error:"طلب غير موثوق"},403);
    let body;try{body=await readJson(request);}catch{return json({ok:false,error:"بيانات الطلب غير صحيحة"},400);}
    const id=String(body.requestId||""),decision=String(body.decision||"");
    if(!id||!["approve","reject"].includes(decision))return json({ok:false,error:"بيانات المراجعة غير صحيحة"},400);
    const row=await env.DB.prepare("SELECT user_id AS userId,amount_minor AS amount FROM withdrawal_requests WHERE id=? AND status='pending'").bind(id).first();
    if(!row)return json({ok:false,error:"طلب السحب غير موجود أو تمت مراجعته"},409);
    if(decision==="approve"){
      const r=await env.DB.prepare("UPDATE withdrawal_requests SET status='approved',reviewed_by=?,reviewed_at=? WHERE id=? AND status='pending'").bind(user.id,new Date().toISOString(),id).run();
      if(!r.meta?.changes)return json({ok:false,error:"تمت مراجعة الطلب مسبقاً"},409);
      return json({ok:true,status:"approved"});
    }
    const wallet=await env.DB.prepare("SELECT id FROM wallets WHERE user_id=? AND asset_id='syr-lira'").bind(row.userId).first();
    if(!wallet)return json({ok:false,error:"محفظة العضو غير موجودة"},409);
    const now=new Date().toISOString();
    const r=await env.DB.batch([
      env.DB.prepare("UPDATE wallets SET balance_minor=balance_minor+?,updated_at=? WHERE id=? AND balance_minor<=9007199254740991-? AND EXISTS(SELECT 1 FROM withdrawal_requests WHERE id=? AND status='pending')").bind(row.amount,now,wallet.id,row.amount,id),
      env.DB.prepare("UPDATE withdrawal_requests SET status='rejected',reviewed_by=?,reviewed_at=? WHERE id=? AND status='pending' AND changes()=1").bind(user.id,now,id),
      env.DB.prepare("INSERT INTO ledger_entries(id,wallet_id,entry_type,amount_minor,idempotency_key,created_by,note) SELECT ?,?,'credit',?,?,?,'إعادة مبلغ طلب السحب المرفوض' WHERE changes()=1").bind(crypto.randomUUID(),wallet.id,row.amount,"withdrawal-refund:"+id,user.id)
    ]);
    if(!r?.[0]?.meta?.changes||!r?.[1]?.meta?.changes)return json({ok:false,error:"تعذر رفض السحب وإعادة الرصيد"},409);
    return json({ok:true,status:"rejected"});
  }

  if (url.pathname === "/api/admin/wallets" && request.method === "GET") {
    if (user.role !== "admin") return json({ ok: false, error: "غير مصرح" }, 403);
    await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO assets (id, symbol, name, is_active) VALUES ('syr-lira','SYP','ليرة',1)"),
      env.DB.prepare("INSERT OR IGNORE INTO assets (id, symbol, name, is_active) VALUES ('usd-dollar','USD','دولار أمريكي',1)"),
      env.DB.prepare("INSERT OR IGNORE INTO wallets (id,user_id,asset_id,balance_minor) SELECT lower(hex(randomblob(16))),u.id,a.id,0 FROM users u CROSS JOIN assets a WHERE a.symbol IN ('SYP','USD') AND NOT EXISTS (SELECT 1 FROM wallets w WHERE w.user_id=u.id AND w.asset_id=a.id)"),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS exchange_rates (
        id TEXT PRIMARY KEY, base_symbol TEXT NOT NULL, quote_symbol TEXT NOT NULL,
        rate REAL NOT NULL CHECK(rate > 0), updated_by TEXT REFERENCES users(id),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        UNIQUE(base_symbol, quote_symbol)
      )`),
    ]);
    const rows = await env.DB.prepare(
      `SELECT w.id AS walletId, u.email, u.display_name AS displayName,
              a.name AS assetName, a.symbol, w.balance_minor AS balanceMinor
       FROM wallets w
       JOIN users u ON u.id = w.user_id
       JOIN assets a ON a.id = w.asset_id
       ORDER BY u.created_at DESC LIMIT 500`
    ).all();
    return json({ ok: true, wallets: rows.results || [] });
  }

  if (url.pathname === "/api/wallet/ledger" && request.method === "GET") {
    const rows = await env.DB.prepare(
      `SELECT le.id, le.entry_type AS type, le.amount_minor AS amountMinor,
              le.reference, le.note, le.created_at AS createdAt, a.symbol
       FROM ledger_entries le
       JOIN wallets w ON w.id = le.wallet_id
       JOIN assets a ON a.id = w.asset_id
       WHERE w.user_id = ?
       ORDER BY le.created_at DESC, le.id DESC LIMIT 100`
    ).bind(user.id).all();
    return json({ ok: true, entries: rows.results || [] });
  }

  if (url.pathname === "/api/admin/wallet-adjust" && request.method === "POST") {
    if (user.role !== "admin") return json({ ok: false, error: "غير مصرح" }, 403);
    if (!requireSameOrigin(request, url)) return json({ ok: false, error: "طلب غير موثوق" }, 403);
    let body;
    try { body = await readJson(request); } catch { return json({ ok: false, error: "بيانات الطلب غير صحيحة" }, 400); }
    const walletId = String(body.walletId || "");
    const type = String(body.type || "");
    const amountMinor = Number(body.amountMinor);
    const note = String(body.note || "").trim();
    const idempotencyKey = String(body.idempotencyKey || "");
    if (!walletId || walletId.length > 80 ||
        !["credit", "debit"].includes(type) ||
        !Number.isSafeInteger(amountMinor) || amountMinor <= 0 ||
        amountMinor > 1000000000000 ||
        !/^[0-9a-f-]{36}$/i.test(idempotencyKey) ||
        note.length > 240) {
      return json({ ok: false, error: "تحقق من نوع الحركة والمبلغ والبيانات" }, 400);
    }

    const existing = await env.DB.prepare(
      "SELECT id FROM ledger_entries WHERE idempotency_key = ? LIMIT 1"
    ).bind(idempotencyKey).first();
    if (existing) return json({ ok: false, error: "هذه الحركة مسجلة مسبقاً" }, 409);

    const entryId = crypto.randomUUID();
    const updateSql = type === "credit"
      ? "UPDATE wallets SET balance_minor = balance_minor + ?, updated_at = ? WHERE id = ? AND balance_minor <= 9007199254740991 - ?"
      : "UPDATE wallets SET balance_minor = balance_minor - ?, updated_at = ? WHERE id = ? AND balance_minor >= ?";
    let results;
    try {
      results = await env.DB.batch([
        env.DB.prepare(updateSql).bind(amountMinor, new Date().toISOString(), walletId, amountMinor),
        env.DB.prepare(
          `INSERT INTO ledger_entries
            (id, wallet_id, entry_type, amount_minor, idempotency_key, created_by, note)
           SELECT ?, ?, ?, ?, ?, ?, ?
           WHERE changes() = 1`
        ).bind(entryId, walletId, type, amountMinor, idempotencyKey, user.id, note || null)
      ]);
    } catch (error) {
      const duplicate = await env.DB.prepare(
        "SELECT id FROM ledger_entries WHERE idempotency_key = ? LIMIT 1"
      ).bind(idempotencyKey).first();
      if (duplicate) return json({ ok: false, error: "هذه الحركة مسجلة مسبقاً" }, 409);
      throw error;
    }
    if (!results?.[0]?.meta?.changes) {
      return json({ ok: false, error: "المحفظة غير موجودة أو الرصيد غير كافٍ" }, 409);
    }
    if (!results?.[1]?.meta?.changes) {
      return json({ ok: false, error: "تعذر تسجيل الحركة" }, 409);
    }
    const wallet = await env.DB.prepare(
      "SELECT balance_minor AS balanceMinor FROM wallets WHERE id = ?"
    ).bind(walletId).first();
    return json({ ok: true, balanceMinor: wallet?.balanceMinor ?? null, entryId });
  }

  return json({ ok: false, error: "API route not found" }, 404);
};

const authApi = async (request, env, url) => {
  if (!env.DB) return json({ ok: false, error: "Database is not configured" }, 503);


  if ((url.pathname === "/api/auth/forgot-password" || url.pathname === "/api/auth/reset-password") && request.method === "POST") {
    if (!requireSameOrigin(request, url)) return json({ ok: false, error: "طلب غير موثوق" }, 403);
    let body;
    try { body = await readJson(request); } catch { return json({ ok: false, error: "بيانات الطلب غير صحيحة" }, 400); }
    const email = String(body.email || "").trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return json({ ok: false, error: "يرجى إدخال بريد إلكتروني صحيح" }, 400);
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS password_reset_requests (
      email TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      code_salt TEXT NOT NULL, code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
    )`).run();

    if (url.pathname === "/api/auth/forgot-password") {
      const generic = { ok: true, message: "إذا كان البريد مسجلاً لدينا، فسيصلك رمز الاستعادة خلال لحظات." };
      // Throttle password-reset email requests per client IP, independent of target email.
      const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
      const resetIpKey = await sha256("password-reset|" + clientIp);
      const nowSeconds = Math.floor(Date.now() / 1000);
      await env.DB.prepare(`CREATE TABLE IF NOT EXISTS auth_login_limits (
        login_key TEXT PRIMARY KEY, attempts INTEGER NOT NULL DEFAULT 0,
        window_started_at INTEGER NOT NULL, blocked_until INTEGER
      )`).run();
      const ipLimit = await env.DB.prepare(`INSERT INTO auth_login_limits
        (login_key,attempts,window_started_at,blocked_until) VALUES (?,1,?,NULL)
        ON CONFLICT(login_key) DO UPDATE SET
          attempts=CASE WHEN auth_login_limits.blocked_until>? THEN auth_login_limits.attempts
            WHEN auth_login_limits.window_started_at<=? THEN 1 ELSE auth_login_limits.attempts+1 END,
          window_started_at=CASE WHEN auth_login_limits.blocked_until>? THEN auth_login_limits.window_started_at
            WHEN auth_login_limits.window_started_at<=? THEN excluded.window_started_at ELSE auth_login_limits.window_started_at END,
          blocked_until=CASE WHEN auth_login_limits.blocked_until>? THEN auth_login_limits.blocked_until
            WHEN auth_login_limits.window_started_at<=? THEN NULL
            WHEN auth_login_limits.attempts+1>=5 THEN ? ELSE auth_login_limits.blocked_until END
        RETURNING attempts,blocked_until`).bind(resetIpKey,nowSeconds,nowSeconds,nowSeconds-600,nowSeconds,nowSeconds-600,nowSeconds,nowSeconds-600,nowSeconds+600).first();
      if (Number(ipLimit?.blocked_until || 0) > nowSeconds) {
        const retryAfter = Math.max(1, Number(ipLimit.blocked_until) - nowSeconds);
        return json(generic, 429, { "retry-after": String(retryAfter) });
      }
      const apiKey = String(env.RESEND_API_KEY || "").trim(), from = String(env.RESEND_FROM_EMAIL || "").trim();
      if (!apiKey || !from) return json({ ok: false, error: "خدمة إرسال البريد غير مهيأة حالياً. حاول لاحقاً." }, 503);
      const user = await env.DB.prepare("SELECT id,email FROM users WHERE email=? AND status='active' LIMIT 1").bind(email).first();
      if (!user) return json(generic);
      const now = Date.now();
      const previous = await env.DB.prepare("SELECT created_at FROM password_reset_requests WHERE email=? LIMIT 1").bind(email).first();
      if (previous && now - Number(previous.created_at || 0) < 60000) return json(generic);
      const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
      const salt = randomToken(16), codeHash = await sha256(salt + "|" + code), expiresAt = now + 15 * 60 * 1000;
      await env.DB.prepare(`INSERT INTO password_reset_requests(email,user_id,code_salt,code_hash,expires_at,attempts,created_at)
        VALUES(?,?,?,?,?,0,?) ON CONFLICT(email) DO UPDATE SET user_id=excluded.user_id,code_salt=excluded.code_salt,
        code_hash=excluded.code_hash,expires_at=excluded.expires_at,attempts=0,created_at=excluded.created_at`)
        .bind(email,user.id,salt,codeHash,expiresAt,now).run();
      try {
        const response = await fetch("https://api.resend.com/emails", {
          method:"POST", headers:{"authorization":"Bearer "+apiKey,"content-type":"application/json"},
          body:JSON.stringify({
            from,to:[email],subject:"رمز استعادة كلمة المرور - LIRTAK",
            text:"رمز استعادة كلمة المرور في ليرتك هو: "+code+"\nصلاحية الرمز 15 دقيقة. إذا لم تطلب الاستعادة فتجاهل هذه الرسالة.",
            html:"<div dir=\"rtl\" style=\"font-family:Arial,sans-serif;line-height:1.8\"><h2>استعادة كلمة المرور - ليرتك</h2><p>رمز التحقق الخاص بك:</p><div style=\"font-size:32px;font-weight:bold;letter-spacing:8px\">"+code+"</div><p>تنتهي صلاحية الرمز بعد 15 دقيقة. إذا لم تطلب الاستعادة فتجاهل هذه الرسالة.</p></div>"
          }), signal:AbortSignal.timeout(10000)
        });
        const result=await response.json().catch(()=>({}));
        if(!response.ok)throw new Error("Resend HTTP "+response.status+": "+String(result?.message||"email send failed"));
      } catch(error) {
        await env.DB.prepare("DELETE FROM password_reset_requests WHERE email=? AND code_hash=?").bind(email,codeHash).run();
        console.error("LIRTAK_PASSWORD_RESET_EMAIL_FAILED",error instanceof Error?error.message:String(error));
        return json(generic);
      }
      return json(generic);
    }

    const code=String(body.code||"").trim(),newPassword=String(body.newPassword||"");
    if(!/^[0-9]{6}$/.test(code))return json({ok:false,error:"رمز التحقق يجب أن يتكون من 6 أرقام"},400);
    if(newPassword.length<10||newPassword.length>128)return json({ok:false,error:"كلمة المرور الجديدة يجب أن تكون بين 10 و128 حرفاً"},400);
    const now=Date.now();
    const record=await env.DB.prepare("SELECT user_id,code_salt,code_hash,expires_at,attempts FROM password_reset_requests WHERE email=? LIMIT 1").bind(email).first();
    if(!record||Number(record.expires_at)<=now||Number(record.attempts)>=5){
      if(record)await env.DB.prepare("DELETE FROM password_reset_requests WHERE email=?").bind(email).run();
      return json({ok:false,error:"رمز التحقق غير صحيح أو انتهت صلاحيته. اطلب رمزاً جديداً."},400);
    }
    const attempt=await env.DB.prepare("UPDATE password_reset_requests SET attempts=attempts+1 WHERE email=? AND expires_at>? AND attempts<5 RETURNING attempts").bind(email,now).first();
    if(!attempt)return json({ok:false,error:"انتهت المحاولات أو صلاحية الرمز. اطلب رمزاً جديداً."},400);
    const actual=await sha256(String(record.code_salt)+"|"+code),expected=String(record.code_hash||"");
    let difference=actual.length^expected.length;
    for(let i=0;i<Math.max(actual.length,expected.length);i++)difference|=(actual.charCodeAt(i)||0)^(expected.charCodeAt(i)||0);
    if(difference!==0){
      const attempts=Number(attempt.attempts);
      if(attempts>=5)await env.DB.prepare("DELETE FROM password_reset_requests WHERE email=?").bind(email).run();
      return json({ok:false,error:attempts>=5?"انتهت المحاولات. اطلب رمز استعادة جديداً.":"رمز التحقق غير صحيح."},400);
    }
    const consumed=await env.DB.prepare(`DELETE FROM password_reset_requests
      WHERE email=? AND code_hash=? AND expires_at>? AND attempts<=5 RETURNING user_id`)
      .bind(email,record.code_hash,now).first();
    if(!consumed?.user_id)return json({ok:false,error:"انتهت صلاحية الرمز أو تم استخدامه. اطلب رمزاً جديداً."},400);
    const digest=await passwordHash(newPassword);
    const updated=await env.DB.prepare("UPDATE users SET password_hash=? WHERE id=?")
      .bind(digest,consumed.user_id).run();
    if(!updated.meta?.changes)return json({ok:false,error:"تعذر تحديث كلمة المرور. اطلب رمزاً جديداً."},500);
    await env.DB.prepare("DELETE FROM sessions WHERE user_id=?").bind(consumed.user_id).run();
    return json({ok:true,message:"تم تعيين كلمة المرور الجديدة. سجّل الدخول الآن."});
  }

  if (url.pathname === "/api/auth/register" && request.method === "POST") {
    if (!requireSameOrigin(request, url)) return json({ ok: false, error: "طلب غير موثوق" }, 403);
    // Reuse the existing authentication limits table: cap account creation attempts per IP.
    const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
    const registerKey = await sha256("register|" + clientIp);
    const nowSeconds = Math.floor(Date.now() / 1000);
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS auth_login_limits (
      login_key TEXT PRIMARY KEY, attempts INTEGER NOT NULL DEFAULT 0,
      window_started_at INTEGER NOT NULL, blocked_until INTEGER
    )`).run();
    await env.DB.prepare("DELETE FROM auth_login_limits WHERE window_started_at<? AND COALESCE(blocked_until,0)<?")
      .bind(nowSeconds - 172800, nowSeconds).run();
    const registerLimit = await env.DB.prepare(`INSERT INTO auth_login_limits
      (login_key,attempts,window_started_at,blocked_until) VALUES (?,1,?,NULL)
      ON CONFLICT(login_key) DO UPDATE SET
        attempts=CASE WHEN auth_login_limits.blocked_until>? THEN auth_login_limits.attempts
          WHEN auth_login_limits.window_started_at<=? THEN 1 ELSE auth_login_limits.attempts+1 END,
        window_started_at=CASE WHEN auth_login_limits.blocked_until>? THEN auth_login_limits.window_started_at
          WHEN auth_login_limits.window_started_at<=? THEN excluded.window_started_at ELSE auth_login_limits.window_started_at END,
        blocked_until=CASE WHEN auth_login_limits.blocked_until>? THEN auth_login_limits.blocked_until
          WHEN auth_login_limits.window_started_at<=? THEN NULL
          WHEN auth_login_limits.attempts+1>=10 THEN ? ELSE auth_login_limits.blocked_until END
      RETURNING attempts,blocked_until`).bind(
        registerKey, nowSeconds, nowSeconds, nowSeconds - 900, nowSeconds,
        nowSeconds - 900, nowSeconds, nowSeconds - 900, nowSeconds + 900
      ).first();
    if (Number(registerLimit?.blocked_until || 0) > nowSeconds) {
      const retryAfter = Math.max(1, Number(registerLimit.blocked_until) - nowSeconds);
      return json({ ok: false, error: "محاولات إنشاء حساب كثيرة؛ حاول بعد 15 دقيقة" }, 429,
        { "retry-after": String(retryAfter) });
    }
    let body;
    try { body = await readJson(request); } catch { return json({ ok: false, error: "Invalid request body" }, 400); }
    const email = String(body.email || "").trim().toLowerCase();
    const displayName = String(body.displayName || "").trim();
    const password = String(body.password || "");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      return json({ ok: false, error: "يرجى إدخال بريد إلكتروني صحيح" }, 400);
    }
    if (displayName.length < 2 || displayName.length > 60) {
      return json({ ok: false, error: "الاسم يجب أن يكون بين حرفين و60 حرفاً" }, 400);
    }
    if (password.length < 10 || password.length > 128) {
      return json({ ok: false, error: "كلمة المرور يجب أن تكون 10 أحرف على الأقل" }, 400);
    }
    const exists = await env.DB.prepare("SELECT id FROM users WHERE email = ? LIMIT 1").bind(email).first();
    if (exists) return json({ ok: false, error: "البريد الإلكتروني مستخدم مسبقاً" }, 409);

    const userId = crypto.randomUUID();
    const walletId = crypto.randomUUID();
    const usdWalletId = crypto.randomUUID();
    const passwordDigest = await passwordHash(password);
    const token = randomToken();
    const tokenHash = await sha256(token);
    const expiresAt = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
    try {
      await env.DB.batch([
        env.DB.prepare(
          "INSERT OR IGNORE INTO assets (id, symbol, name, is_active) VALUES ('syr-lira', 'SYP', 'ليرة', 1)"
        ),
        env.DB.prepare(
          "INSERT INTO users (id, email, password_hash, display_name) VALUES (?, ?, ?, ?)"
        ).bind(userId, email, passwordDigest, displayName),
        env.DB.prepare(
          "INSERT OR IGNORE INTO assets (id, symbol, name, is_active) VALUES ('usd-dollar', 'USD', 'دولار أمريكي', 1)"
        ),
        env.DB.prepare(
          "INSERT INTO wallets (id, user_id, asset_id, balance_minor) SELECT ?, ?, id, 0 FROM assets WHERE symbol = 'SYP'"
        ).bind(walletId, userId),
        env.DB.prepare(
          "INSERT INTO wallets (id, user_id, asset_id, balance_minor) SELECT ?, ?, id, 0 FROM assets WHERE symbol = 'USD'"
        ).bind(usdWalletId, userId),
        env.DB.prepare(
          `CREATE TABLE IF NOT EXISTS exchange_rates (
            id TEXT PRIMARY KEY, base_symbol TEXT NOT NULL, quote_symbol TEXT NOT NULL,
            rate REAL NOT NULL CHECK(rate > 0), updated_by TEXT REFERENCES users(id),
            updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
            UNIQUE(base_symbol, quote_symbol)
          )`
        ),
        env.DB.prepare(
          "INSERT INTO sessions (id, user_id, token_hash, expires_at) VALUES (?, ?, ?, ?)"
        ).bind(crypto.randomUUID(), userId, tokenHash, expiresAt)
      ]);
    } catch {
      return json({ ok: false, error: "تعذر إنشاء الحساب، تحقق من البيانات وحاول مجدداً" }, 409);
    }
    return json(
      { ok: true, user: { id: userId, email, displayName, role: "user" } },
      201,
      { "set-cookie": sessionCookie(token, SESSION_DAYS * 86400) }
    );
  }

  if (url.pathname === "/api/auth/login" && request.method === "POST") {
    if (!requireSameOrigin(request, url)) return json({ ok: false, error: "طلب غير موثوق" }, 403);
    let body;
    try { body = await readJson(request); } catch { return json({ ok: false, error: "Invalid request body" }, 400); }
    const email = String(body.email || "").trim().toLowerCase();
    const password = String(body.password || "");
    if (!email || email.length > 254 || password.length > 128) {
      return json({ ok: false, error: "البريد الإلكتروني أو كلمة المرور غير صحيحة" }, 400);
    }
    const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
    const loginKey = await sha256(clientIp + "|" + email);
    const nowSeconds = Math.floor(Date.now() / 1000);
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS auth_login_limits (
      login_key TEXT PRIMARY KEY, attempts INTEGER NOT NULL DEFAULT 0,
      window_started_at INTEGER NOT NULL, blocked_until INTEGER
    )`).run();
    await env.DB.prepare("DELETE FROM auth_login_limits WHERE window_started_at<? AND COALESCE(blocked_until,0)<?").bind(nowSeconds-172800,nowSeconds).run();
    const limit = await env.DB.prepare(`INSERT INTO auth_login_limits
      (login_key,attempts,window_started_at,blocked_until) VALUES (?,1,?,NULL)
      ON CONFLICT(login_key) DO UPDATE SET
        attempts=CASE WHEN auth_login_limits.blocked_until>? THEN auth_login_limits.attempts
          WHEN auth_login_limits.window_started_at<=? THEN 1 ELSE auth_login_limits.attempts+1 END,
        window_started_at=CASE WHEN auth_login_limits.blocked_until>? THEN auth_login_limits.window_started_at
          WHEN auth_login_limits.window_started_at<=? THEN excluded.window_started_at ELSE auth_login_limits.window_started_at END,
        blocked_until=CASE WHEN auth_login_limits.blocked_until>? THEN auth_login_limits.blocked_until
          WHEN auth_login_limits.window_started_at<=? THEN NULL
          WHEN auth_login_limits.attempts+1>=10 THEN ? ELSE auth_login_limits.blocked_until END
      RETURNING attempts,blocked_until`).bind(loginKey,nowSeconds,nowSeconds,nowSeconds-900,nowSeconds,nowSeconds-900,nowSeconds,nowSeconds-900,nowSeconds+900).first();
    if (Number(limit?.blocked_until || 0) > nowSeconds) {
      const retryAfter=Math.max(1,Number(limit.blocked_until)-nowSeconds);
      return json({ ok: false, error: "محاولات دخول كثيرة؛ حاول بعد 15 دقيقة" }, 429, { "retry-after": String(retryAfter) });
    }
    const user = await env.DB.prepare(
      "SELECT id, email, password_hash, display_name, role, status FROM users WHERE email = ? LIMIT 1"
    ).bind(email).first();
    if (!user || !(await verifyPassword(password, user.password_hash))) {
      return json({ ok: false, error: "البريد الإلكتروني أو كلمة المرور غير صحيحة" }, 401);
    }
    if (user.status !== "active") return json({ ok: false, error: "الحساب غير نشط، يرجى مراجعة الإدارة" }, 403);
    await env.DB.prepare("DELETE FROM auth_login_limits WHERE login_key=?").bind(loginKey).run();
    const token = await createSession(env.DB, user.id);
    return json(
      { ok: true, user: { id: user.id, email: user.email, displayName: user.display_name, role: user.role } },
      200,
      { "set-cookie": sessionCookie(token, SESSION_DAYS * 86400) }
    );
  }

  if (url.pathname === "/api/auth/change-password" && request.method === "POST") {
    if (!requireSameOrigin(request, url)) return json({ ok: false, error: "طلب غير موثوق" }, 403);
    const user = await currentUser(request, env.DB);
    if (!user || user.status !== "active") return json({ ok: false, error: "غير مسجل الدخول" }, 401);
    let body;
    try { body = await readJson(request); } catch { return json({ ok: false, error: "بيانات الطلب غير صحيحة" }, 400); }
    const currentPassword = String(body.currentPassword || "");
    const newPassword = String(body.newPassword || "");
    if (currentPassword.length > 128 || newPassword.length < 10 || newPassword.length > 128) {
      return json({ ok: false, error: "كلمة المرور الجديدة يجب أن تكون بين 10 و128 حرفاً" }, 400);
    }
    const record = await env.DB.prepare("SELECT password_hash FROM users WHERE id=? LIMIT 1").bind(user.id).first();
    if (!record || !(await verifyPassword(currentPassword, record.password_hash))) {
      return json({ ok: false, error: "كلمة المرور الحالية غير صحيحة" }, 401);
    }
    const digest = await passwordHash(newPassword);
    const updated = await env.DB.prepare("UPDATE users SET password_hash=? WHERE id=? AND password_hash=?")
      .bind(digest, user.id, record.password_hash).run();
    if (!updated.meta?.changes) return json({ ok: false, error: "تغيرت بيانات الحساب؛ أعد المحاولة" }, 409);
    const token = getCookie(request, COOKIE_NAME);
    if (token && token.length <= 128) {
      const tokenHash = await sha256(token);
      await env.DB.prepare("DELETE FROM sessions WHERE user_id=? AND token_hash<>?").bind(user.id, tokenHash).run();
    } else {
      await env.DB.prepare("DELETE FROM sessions WHERE user_id=?").bind(user.id).run();
    }
    return json({ ok: true });
  }

  if (url.pathname === "/api/auth/logout-others" && request.method === "POST") {
    if (!requireSameOrigin(request, url)) return json({ ok: false, error: "طلب غير موثوق" }, 403);
    const user = await currentUser(request, env.DB);
    if (!user || user.status !== "active") return json({ ok: false, error: "غير مسجل الدخول" }, 401);
    const token = getCookie(request, COOKIE_NAME);
    if (!token || token.length > 128) return json({ ok: false, error: "الجلسة غير صالحة" }, 401);
    const tokenHash = await sha256(token);
    const result = await env.DB.prepare(
      "DELETE FROM sessions WHERE user_id=? AND token_hash<>?"
    ).bind(user.id, tokenHash).run();
    return json({ ok: true, revoked: Number(result.meta?.changes || 0) });
  }

  if (url.pathname === "/api/auth/logout" && request.method === "POST") {
    if (!requireSameOrigin(request, url)) return json({ ok: false, error: "طلب غير موثوق" }, 403);
    const token = getCookie(request, COOKIE_NAME);
    if (token && token.length <= 128) {
      await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await sha256(token)).run();
    }
    return json({ ok: true }, 200, { "set-cookie": sessionCookie("", 0) });
  }

  if (url.pathname === "/api/auth/me" && request.method === "GET") {
    const user = await currentUser(request, env.DB);
    if (!user || user.status !== "active") return json({ ok: false, error: "غير مسجل الدخول" }, 401);
    await ensurePaperSchema(env.DB);
    await ensureFinanceSchema(env.DB);
    await env.DB.prepare("INSERT OR IGNORE INTO paper_accounts (user_id,cash_cents) VALUES (?,1000000)").bind(user.id).run();
    await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO assets (id, symbol, name, is_active) VALUES ('syr-lira', 'SYP', 'ليرة', 1)"),
      env.DB.prepare("INSERT OR IGNORE INTO assets (id, symbol, name, is_active) VALUES ('usd-dollar', 'USD', 'دولار أمريكي', 1)"),
      env.DB.prepare("INSERT OR IGNORE INTO wallets (id, user_id, asset_id, balance_minor) SELECT lower(hex(randomblob(16))), ?, id, 0 FROM assets WHERE symbol IN ('SYP','USD')").bind(user.id),
      env.DB.prepare(`CREATE TABLE IF NOT EXISTS exchange_rates (
        id TEXT PRIMARY KEY, base_symbol TEXT NOT NULL, quote_symbol TEXT NOT NULL,
        rate REAL NOT NULL CHECK(rate > 0), updated_by TEXT REFERENCES users(id),
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        UNIQUE(base_symbol, quote_symbol)
      )`),
    ]);
    const wallets = await env.DB.prepare(
      `SELECT a.name AS assetName, a.symbol, w.id AS walletId, w.balance_minor AS balanceMinor
       FROM wallets w JOIN assets a ON a.id = w.asset_id
       WHERE w.user_id = ? AND a.symbol IN ('SYP','USD') ORDER BY CASE a.symbol WHEN 'SYP' THEN 1 ELSE 2 END`
    ).bind(user.id).all();
    const rates = await env.DB.prepare(
      "SELECT base_symbol AS baseSymbol, quote_symbol AS quoteSymbol, rate AS rate, updated_at AS updatedAt FROM exchange_rates WHERE base_symbol='USD' AND quote_symbol='SYP' LIMIT 1"
    ).first();
    const member=await env.DB.prepare("SELECT code FROM member_codes WHERE user_id=?").bind(user.id).first();
    return json({
      ok: true,
      user: { id: user.id, email: user.email, displayName: user.display_name, role: user.role },
      memberCode: member?.code || null,
      wallets: wallets.results || [],
      exchangeRate: rates || null
    });
  }

  return json({ ok: false, error: "API route not found" }, 404);
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/health") {
      try {
        if (!env.DB) throw new Error("D1 binding missing");
        await env.DB.prepare("SELECT 1 AS ok").first();
        return json({
          ok: true,
          service: "SYR TRADER",
          environment: "cloudflare-workers",
          database: "connected",
          timestamp: new Date().toISOString()
        });
      } catch {
        return json({ ok: false, service: "SYR TRADER", database: "unavailable" }, 503);
      }
    }

    if (url.pathname.startsWith("/api/wallet/") || url.pathname.startsWith("/api/admin/") || url.pathname.startsWith("/api/kyc/") || url.pathname.startsWith("/api/market/") || url.pathname.startsWith("/api/paper/")) {
      try { return await walletApi(request, env, url); }
      catch (error) {
        console.error("SYR_TRADER_WALLET_ERROR", {
          path: url.pathname,
          method: request.method,
          message: error instanceof Error ? error.message : String(error)
        });
        return json({ ok: false, error: "حدث خطأ داخلي، حاول مجدداً" }, 500);
      }
    }

    if (url.pathname.startsWith("/api/auth/")) {
      try { return await authApi(request, env, url); }
      catch (error) {
        console.error("SYR_TRADER_AUTH_ERROR", {
          path: url.pathname,
          method: request.method,
          message: error instanceof Error ? error.message : String(error)
        });
        return json({ ok: false, error: "حدث خطأ داخلي، حاول مجدداً" }, 500);
      }
    }

    if (url.pathname.startsWith("/api/")) {
      return json({ ok: false, error: "API route not found" }, 404);
    }

    if (env.ASSETS) {
      const assetResponse = await env.ASSETS.fetch(request);
      const headers = new Headers(assetResponse.headers);
      headers.set("x-content-type-options", "nosniff");
      headers.set("x-frame-options", "DENY");
      headers.set("referrer-policy", "strict-origin-when-cross-origin");
      headers.set("permissions-policy", "camera=(self), microphone=(), geolocation=()");
      return new Response(assetResponse.body, {
        status: assetResponse.status,
        statusText: assetResponse.statusText,
        headers
      });
    }
    return new Response("SYR TRADER assets are not configured.", { status: 503 });
  },
  async scheduled(controller, env, ctx) {
    ctx.waitUntil((async()=>{
      const [marketResult,feeResult]=await Promise.allSettled([
        runScheduledMarketBots(env.DB,env),
        collectLirtakHedgeHoldingFees(env)
      ]);
      if(marketResult.status==="fulfilled"){
        console.log("SYR_TRADER_MARKET_CRON",{scheduledTime:controller.scheduledTime,...marketResult.value});
      }else{
        console.error("SYR_TRADER_MARKET_CRON_ERROR",marketResult.reason instanceof Error?marketResult.reason.message:String(marketResult.reason));
      }
      if(feeResult.status==="fulfilled"){
        console.log("LIRTAK_HEDGE_FEE_CRON",{scheduledTime:controller.scheduledTime,...feeResult.value});
      }else{
        console.error("LIRTAK_HEDGE_FEE_CRON_ERROR",feeResult.reason instanceof Error?feeResult.reason.message:String(feeResult.reason));
      }
    })());
  }
};
