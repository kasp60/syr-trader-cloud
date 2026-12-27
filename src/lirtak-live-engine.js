const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" }
});
const b64url = bytes => {
  let s = ""; for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
};
const sha256 = async value => b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))));
const safeInt = n => Number.isSafeInteger(n) && n >= 0;
const nowIso = () => new Date().toISOString();

async function userFor(request, db) {
  const cookie = request.headers.get("Cookie") || "";
  const token = cookie.split(";").map(v => v.trim()).find(v => v.startsWith("syr_session="))?.slice(12);
  if (!token || token.length > 128) return null;
  return db.prepare("SELECT u.id,u.status FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>? LIMIT 1")
    .bind(await sha256(token), nowIso()).first();
}
async function liveEnabled(db) {
  const row = await db.prepare("SELECT setting_value FROM lirtak_live_settings WHERE setting_key='live_trading_enabled'").first();
  return row?.setting_value === "1";
}
async function quoteFor(db, instrumentId) {
  return db.prepare(`SELECT bid_micro AS bid,ask_micro AS ask,mid_micro AS mid,source,
    (julianday('now')-julianday(provider_timestamp))*86400 AS age
    FROM live_market_quotes WHERE instrument_id=?`).bind(instrumentId).first();
}
const supported = new Set(["xau-usd","xag-usd","btc-usd","usoil-usd"]);
export function calculateCappedPnl(collateral, leverage, movement, entryPrice, reserve) {
  if (![collateral, leverage, movement, entryPrice, reserve].every(Number.isSafeInteger) || collateral <= 0 || leverage < 1 || entryPrice <= 0 || reserve < 0) throw new Error("Invalid PnL inputs");
  let value = (BigInt(collateral) * BigInt(leverage) * BigInt(movement)) / BigInt(entryPrice);
  if (value > BigInt(reserve)) value = BigInt(reserve);
  if (value < -BigInt(collateral)) value = -BigInt(collateral);
  return Number(value);
}

export async function handleLirtakLiveEngine(request, env, url) {
  if (!url.pathname.startsWith("/api/lirtak/live/")) return null;
  if (!env.DB) return json({ok:false,error:"قاعدة البيانات غير متاحة"},503);
  const user = await userFor(request, env.DB);
  if (!user || user.status !== "active") return json({ok:false,error:"سجّل الدخول أولاً"},401);
  const db = env.DB;

  if (url.pathname === "/api/lirtak/live/positions" && request.method === "GET") {
    const [open, history, wallet] = await Promise.all([
      db.prepare(`SELECT t.id,t.instrument_id AS instrumentId,t.direction,t.quantity_micro AS quantityMicro,
        t.entry_price_micro AS entryPriceMicro,t.collateral_minor AS collateralMinor,t.leverage,t.opened_at AS openedAt,
        q.bid_micro AS bidMicro,q.ask_micro AS askMicro
        FROM lirtak_live_trades t LEFT JOIN live_market_quotes q ON q.instrument_id=t.instrument_id
        WHERE t.user_id=? AND t.status='open' ORDER BY t.opened_at DESC`).bind(user.id).all(),
      db.prepare(`SELECT id,instrument_id AS instrumentId,direction,collateral_minor AS collateralMinor,
        leverage,entry_price_micro AS entryPriceMicro,exit_price_micro AS exitPriceMicro,
        realized_pnl_minor AS realizedPnlMinor,opened_at AS openedAt,closed_at AS closedAt
        FROM lirtak_live_trades WHERE user_id=? AND status='closed' ORDER BY closed_at DESC LIMIT 50`).bind(user.id).all(),
      db.prepare("SELECT balance_minor AS balanceMinor FROM wallets w JOIN assets a ON a.id=w.asset_id WHERE w.user_id=? AND a.symbol='USD' LIMIT 1").bind(user.id).first()
    ]);
    return json({ok:true,mode:"internal_market_maker",walletBalanceMinor:Number(wallet?.balanceMinor||0),open:open.results||[],history:history.results||[]});
  }

  if (url.pathname === "/api/lirtak/live/order" && request.method === "POST") {
    if (request.headers.get("Origin") !== url.origin) return json({ok:false,error:"طلب غير موثوق"},403);
    if (!(await liveEnabled(db))) return json({ok:false,error:"التداول الحقيقي متوقف حتى اعتماد التمويل والتغطية"},423);
    let body; try { body=await request.json(); } catch { return json({ok:false,error:"بيانات غير صحيحة"},400); }
    const instrumentId=String(body.instrumentId||""), direction=String(body.direction||"");
    const margin=Number(body.marginUsd), leverage=Number(body.leverage), key=String(body.idempotencyKey||"");
    if (!supported.has(instrumentId)||!["long","short"].includes(direction)||!Number.isFinite(margin)||margin<1||margin>100000||
      !Number.isInteger(leverage)||leverage<1||leverage>20||!/^[0-9a-f-]{36}$/i.test(key))
      return json({ok:false,error:"تحقق من الأداة والاتجاه والهامش والرافعة"},400);
    const duplicate=await db.prepare("SELECT id FROM lirtak_live_trades WHERE user_id=? AND idempotency_key=?").bind(user.id,key).first();
    if (duplicate) return json({ok:false,error:"تم استلام هذا الأمر مسبقاً"},409);
    const q=await quoteFor(db,instrumentId);
    if (!q||!q.mid||(q.source!=="biquote_closed"&&Number(q.age)>300)) return json({ok:false,error:"السعر غير متاح أو قديم"},409);
    const price=direction==="long"?Number(q.ask):Number(q.bid);
    const collateral=Math.round(margin*100), notional=collateral*leverage;
    if (!safeInt(collateral)||!safeInt(notional)||notional<=0||!safeInt(price)||price<=0) return json({ok:false,error:"قيمة الصفقة خارج النطاق"},400);
    const qtyBig=(BigInt(notional)*10000000000n)/BigInt(price);
    if(qtyBig<=0n||qtyBig>BigInt(Number.MAX_SAFE_INTEGER)) return json({ok:false,error:"حجم الصفقة خارج النطاق"},400);
    const wallet=await db.prepare("SELECT id FROM wallets w JOIN assets a ON a.id=w.asset_id WHERE w.user_id=? AND a.symbol='USD' LIMIT 1").bind(user.id).first();
    if(!wallet) return json({ok:false,error:"محفظة الدولار غير موجودة"},409);
    const treasury=await db.prepare("SELECT available_minor,reserved_minor FROM lirtak_treasury_accounts WHERE currency='USD' LIMIT 1").first();
    const settings=await db.prepare("SELECT setting_value FROM lirtak_live_settings WHERE setting_key='internal_market_maker_limit_minor'").first();
    const cap=Number(settings?.setting_value||0);
    if(!safeInt(Number(treasury?.available_minor))||Number(treasury.available_minor)<notional)
      return json({ok:false,error:"تغطية الخزينة المتاحة لا تكفي لهذه الصفقة"},409);
    if(!safeInt(cap)||notional>cap||Number(treasury.reserved_minor||0)+notional>cap) return json({ok:false,error:"الصفقة تتجاوز سقف تشغيل صانع السوق"},409);

    const id=crypto.randomUUID(), at=nowIso(), reserve=notional;
    // Insert the trade only if both user collateral and treasury cover exist.
    // Subsequent writes are in the same D1 batch; all rows are isolated from demo tables.
    const results=await db.batch([
      db.prepare(`INSERT INTO lirtak_live_trades
        (id,user_id,instrument_id,direction,status,execution_model,quantity_micro,entry_price_micro,collateral_minor,leverage,reserved_treasury_minor,opened_at,idempotency_key)
        SELECT ?,?,?,?,'open','platform_market_maker',?,?,?,?,?,?,?
        WHERE EXISTS(SELECT 1 FROM wallets WHERE id=? AND balance_minor>=?)
          AND EXISTS(SELECT 1 FROM lirtak_treasury_accounts WHERE currency='USD' AND available_minor>=?)
          AND NOT EXISTS(SELECT 1 FROM lirtak_live_trades WHERE user_id=? AND idempotency_key=?)`)
        .bind(id,user.id,instrumentId,direction,Number(qtyBig),price,collateral,leverage,reserve,at,key,wallet.id,collateral,reserve,user.id,key),
      db.prepare("UPDATE wallets SET balance_minor=balance_minor-?,updated_at=? WHERE id=? AND EXISTS(SELECT 1 FROM lirtak_live_trades WHERE id=? AND status='open')").bind(collateral,at,wallet.id,id),
      db.prepare("UPDATE lirtak_treasury_accounts SET available_minor=available_minor-?,reserved_minor=reserved_minor+?,updated_at=? WHERE currency='USD' AND available_minor>=? AND EXISTS(SELECT 1 FROM lirtak_live_trades WHERE id=? AND status='open')").bind(reserve,reserve,at,reserve,id),
      db.prepare("INSERT INTO ledger_entries(id,wallet_id,entry_type,amount_minor,idempotency_key,created_by,note) SELECT ?,?,'debit',?,?,?,'حجز ضمان صفقة صانع السوق' WHERE EXISTS(SELECT 1 FROM lirtak_live_trades WHERE id=? AND status='open')").bind(crypto.randomUUID(),wallet.id,collateral,"lirtak-live:"+id+":collateral",user.id,id),
      db.prepare("INSERT INTO lirtak_live_trade_ledger(id,trade_id,user_id,event_type,amount_minor,idempotency_key) SELECT ?,?,?,'open_collateral',?,? WHERE EXISTS(SELECT 1 FROM lirtak_live_trades WHERE id=? AND status='open')").bind(crypto.randomUUID(),id,user.id,collateral,"lirtak-live:"+id+":open",id),
      db.prepare("INSERT INTO lirtak_treasury_ledger(id,account_id,entry_type,amount_minor,available_after_minor,reserved_after_minor,idempotency_key,created_by,note) SELECT ?,'platform-usd-treasury','reserve',?,available_minor,reserved_minor,?,?,? FROM lirtak_treasury_accounts WHERE currency='USD' AND EXISTS(SELECT 1 FROM lirtak_live_trades WHERE id=? AND status='open')").bind(crypto.randomUUID(),reserve,"lirtak-live:"+id+":reserve",user.id,"حجز تغطية صفقة صانع السوق",id)
    ]);
    if(!results?.[0]?.meta?.changes) return json({ok:false,error:"تعذر فتح الصفقة: تحقق من رصيدك وتغطية الخزينة"},409);
    return json({ok:true,tradeId:id,entryPriceMicro:price,collateralMinor:collateral,leverage,quantityMicro:Number(qtyBig),reservedTreasuryMinor:reserve});
  }

  if (url.pathname === "/api/lirtak/live/close" && request.method === "POST") {
    if (request.headers.get("Origin") !== url.origin) return json({ok:false,error:"طلب غير موثوق"},403);
    if (!(await liveEnabled(db))) return json({ok:false,error:"التداول الحقيقي متوقف"},423);
    let body; try { body=await request.json(); } catch { return json({ok:false,error:"بيانات غير صحيحة"},400); }
    const id=String(body.tradeId||"");
    if(!id||id.length>80) return json({ok:false,error:"رقم الصفقة غير صحيح"},400);
    const trade=await db.prepare("SELECT * FROM lirtak_live_trades WHERE id=? AND user_id=? AND status='open'").bind(id,user.id).first();
    if(!trade) return json({ok:false,error:"الصفقة غير موجودة أو مغلقة"},404);
    const q=await quoteFor(db,trade.instrument_id);
    if(!q||!q.mid||(q.source!=="biquote_closed"&&Number(q.age)>300)) return json({ok:false,error:"السعر غير متاح أو قديم"},409);
    const exit=trade.direction==="long"?Number(q.bid):Number(q.ask);
    const movement=trade.direction==="long"?exit-Number(trade.entry_price_micro):Number(trade.entry_price_micro)-exit;
    const pnl=calculateCappedPnl(Number(trade.collateral_minor),Number(trade.leverage),movement,Number(trade.entry_price_micro),Number(trade.reserved_treasury_minor));
    const credit=Number(trade.collateral_minor)+pnl;
    if(!safeInt(credit)||!safeInt(Number(trade.reserved_treasury_minor))) return json({ok:false,error:"تعذر حساب التسوية"},409);
    const wallet=await db.prepare("SELECT id FROM wallets w JOIN assets a ON a.id=w.asset_id WHERE w.user_id=? AND a.symbol='USD' LIMIT 1").bind(user.id).first();
    if(!wallet) return json({ok:false,error:"محفظة الدولار غير موجودة"},409);
    const at=nowIso(), reserve=Number(trade.reserved_treasury_minor), treasuryDelta=reserve-pnl;
    const results=await db.batch([
      db.prepare(`UPDATE lirtak_live_trades SET status='closed',exit_price_micro=?,realized_pnl_minor=?,closed_at=?
        WHERE id=? AND user_id=? AND status='open'
        AND EXISTS(SELECT 1 FROM wallets WHERE id=? AND balance_minor<=9007199254740991-?)
        AND EXISTS(SELECT 1 FROM lirtak_treasury_accounts WHERE currency='USD' AND reserved_minor>=? AND available_minor<=9007199254740991-?)`)
        .bind(exit,pnl,at,id,user.id,wallet.id,credit,reserve,treasuryDelta),
      db.prepare("UPDATE wallets SET balance_minor=balance_minor+?,updated_at=? WHERE id=? AND changes()=1").bind(credit,at,wallet.id),
      db.prepare("UPDATE lirtak_treasury_accounts SET reserved_minor=reserved_minor-?,available_minor=available_minor+?,updated_at=? WHERE currency='USD' AND reserved_minor>=? AND available_minor<=9007199254740991-? AND changes()=1")
        .bind(reserve,treasuryDelta,at,reserve,treasuryDelta),
      db.prepare("INSERT INTO ledger_entries(id,wallet_id,entry_type,amount_minor,idempotency_key,created_by,note) SELECT ?,?,'credit',?,?,?,'تسوية صفقة صانع السوق' WHERE changes()=1").bind(crypto.randomUUID(),wallet.id,credit,"lirtak-live:"+id+":settlement",user.id),
      db.prepare("INSERT INTO lirtak_live_trade_ledger(id,trade_id,user_id,event_type,amount_minor,idempotency_key) SELECT ?,?,?,'close_release',?,? WHERE EXISTS(SELECT 1 FROM lirtak_live_trades WHERE id=? AND status='closed') AND NOT EXISTS(SELECT 1 FROM lirtak_live_trade_ledger WHERE trade_id=? AND event_type='close_release')").bind(crypto.randomUUID(),id,user.id,credit,"lirtak-live:"+id+":close",id,id),
      db.prepare("INSERT INTO lirtak_live_trade_ledger(id,trade_id,user_id,event_type,amount_minor,idempotency_key) SELECT ?,?,?,'treasury_release',?,? WHERE EXISTS(SELECT 1 FROM lirtak_live_trades WHERE id=? AND status='closed') AND NOT EXISTS(SELECT 1 FROM lirtak_live_trade_ledger WHERE trade_id=? AND event_type='treasury_release')").bind(crypto.randomUUID(),id,user.id,reserve,"lirtak-live:"+id+":treasury-release",id,id),
      db.prepare("INSERT INTO lirtak_live_trade_ledger(id,trade_id,user_id,event_type,amount_minor,idempotency_key) SELECT ?,?,?,?, ?,? WHERE EXISTS(SELECT 1 FROM lirtak_live_trades WHERE id=? AND status='closed') AND NOT EXISTS(SELECT 1 FROM lirtak_live_trade_ledger WHERE trade_id=? AND event_type IN ('realized_profit','realized_loss'))")
        .bind(crypto.randomUUID(),id,user.id,pnl>=0?"realized_profit":"realized_loss",Math.max(1,Math.abs(pnl)),"lirtak-live:"+id+":pnl",id,id),
      db.prepare("INSERT INTO lirtak_treasury_ledger(id,account_id,entry_type,amount_minor,available_after_minor,reserved_after_minor,idempotency_key,created_by,note) SELECT ?,'platform-usd-treasury',?, ?,available_minor,reserved_minor,?,?,? FROM lirtak_treasury_accounts WHERE currency='USD' AND EXISTS(SELECT 1 FROM lirtak_live_trades WHERE id=? AND status='closed') AND NOT EXISTS(SELECT 1 FROM lirtak_treasury_ledger WHERE idempotency_key=?)")
        .bind(crypto.randomUUID(),pnl>=0?"payout":"realized_pnl",Math.max(1,Math.abs(pnl)), "lirtak-live:"+id+":settlement",user.id,"تسوية نتيجة صفقة صانع السوق",id,"lirtak-live:"+id+":settlement")
    ]);
    if(!results?.[0]?.meta?.changes) return json({ok:false,error:"تعذر إغلاق الصفقة؛ ربما أغلقت مسبقاً"},409);
    return json({ok:true,tradeId:id,exitPriceMicro:exit,realizedPnlMinor:pnl,creditedMinor:credit});
  }
  return json({ok:false,error:"المسار غير موجود"},404);
}
