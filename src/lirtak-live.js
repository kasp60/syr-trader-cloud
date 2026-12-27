const PROVIDER = "https://biquote.io";
const SYMBOLS = ["XAUUSD", "XAGUSD", "BTCUSD"];
const STALE_AFTER_MS = 5 * 60 * 1000;
const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" }
});
const b64url = bytes => {
  let binary = ""; for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g,"").replace(/\+/g,"-").replace(/\//g,"_");
};
const sha256 = async value => b64url(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value))));
const currentUser = async (request, db) => {
  const cookie = request.headers.get("Cookie") || "";
  const token = cookie.split(";").map(v=>v.trim()).find(v=>v.startsWith("syr_session="))?.slice(12);
  if (!token || token.length > 128) return null;
  return db.prepare("SELECT u.id,u.status FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>? LIMIT 1")
    .bind(await sha256(token),new Date().toISOString()).first();
};
const ensureAccount = async (db,userId) => {
  const now = new Date().toISOString();
  await db.prepare("INSERT OR IGNORE INTO demo_accounts(user_id,balance_cents,created_at,updated_at) VALUES(?,1000000,?,?)").bind(userId,now,now).run();
};
const getQuote = async (db,id) => db.prepare(`SELECT i.id,i.symbol,i.name,q.bid_micro AS bidMicro,q.ask_micro AS askMicro,q.mid_micro AS midMicro,
  q.provider_timestamp AS providerTimestamp,q.received_at AS receivedAt,q.source,
  (julianday('now')-julianday(q.provider_timestamp))*86400 AS ageSeconds
  FROM live_market_instruments i LEFT JOIN live_market_quotes q ON q.instrument_id=i.id
  WHERE i.id=? AND i.is_active=1`).bind(id).first();
const publish = async (env,id,mid,at) => {
  if(!env.MARKET_STREAM) return;
  const stub=env.MARKET_STREAM.get(env.MARKET_STREAM.idFromName("market"));
  await stub.fetch("https://market-stream.internal/publish",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({instrumentId:id,priceMicro:mid,updatedAt:at})});
};

// Biquote /api/latest may return an object keyed by provider symbol rather than an array.
export function normalizeProviderTicks(payload) {
  const source = payload?.items ?? payload?.ticks ?? payload?.data ?? payload;
  if (Array.isArray(source)) return source.filter(t => t && typeof t === "object");
  if (!source || typeof source !== "object") return [];
  return Object.entries(source)
    .filter(([, value]) => value && typeof value === "object" && !Array.isArray(value))
    .map(([key, value]) => ({ ...value, symbol: value.symbol ?? key }));
}

export async function refreshLiveQuotes(env) {
  if(!env.DB) throw new Error("D1 binding missing");
  const url = new URL(PROVIDER + "/api/latest");
  for(const symbol of SYMBOLS) url.searchParams.append("symbols",symbol);
  const response = await fetch(url,{headers:{"accept":"application/json"},signal:AbortSignal.timeout(12000)});
  if(!response.ok) throw new Error("Biquote HTTP "+response.status);
  const payload = await response.json();
  const ticks = normalizeProviderTicks(payload);
  const bySymbol = new Map(ticks.map(t=>[String(t.symbol||"").toUpperCase(),t]));
  let updated=0;
  for(const symbol of SYMBOLS) {
    const tick=bySymbol.get(symbol);
    if(!tick) continue;
    const bid=Number(tick.bid),ask=Number(tick.ask),mid=Number(tick.mid);
    const providerAt=Date.parse(String(tick.timestamp||tick.lastQuoteAt||""));
    const now=Date.now();
    if(!Number.isFinite(bid)||!Number.isFinite(ask)||!Number.isFinite(mid)||bid<=0||ask<bid||mid<=0||
       !Number.isFinite(providerAt)||providerAt>now+30000||now-providerAt>STALE_AFTER_MS) continue;
    const bidMicro=Math.round(bid*1e6),askMicro=Math.round(ask*1e6),midMicro=Math.round(mid*1e6);
    if(![bidMicro,askMicro,midMicro].every(Number.isSafeInteger)||bidMicro<=0||askMicro<bidMicro||midMicro<=0) continue;
    const instrumentId=symbol==="XAUUSD"?"xau-usd":symbol==="XAGUSD"?"xag-usd":"btc-usd";
    const providerTimestamp=new Date(providerAt).toISOString(),receivedAt=new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO live_market_quotes(instrument_id,bid_micro,ask_micro,mid_micro,provider_timestamp,received_at,source)
        VALUES(?,?,?,?,?,?,'biquote') ON CONFLICT(instrument_id) DO UPDATE SET bid_micro=excluded.bid_micro,ask_micro=excluded.ask_micro,
        mid_micro=excluded.mid_micro,provider_timestamp=excluded.provider_timestamp,received_at=excluded.received_at,source='biquote'
        WHERE excluded.provider_timestamp>=live_market_quotes.provider_timestamp`).bind(instrumentId,bidMicro,askMicro,midMicro,providerTimestamp,receivedAt),
      env.DB.prepare(`INSERT OR IGNORE INTO live_market_history(id,instrument_id,bid_micro,ask_micro,mid_micro,provider_timestamp,received_at)
        VALUES(?,?,?,?,?,?,?)`).bind(crypto.randomUUID(),instrumentId,bidMicro,askMicro,midMicro,providerTimestamp,receivedAt)
    ]);
    await publish(env,instrumentId,midMicro,providerTimestamp).catch(e=>console.error("LIRTAK_STREAM_PUBLISH",String(e)));
    updated++;
  }
  return {updated,provider:"biquote"};
}

export async function handleLiveMarketRequest(request,env,url) {
  if(!url.pathname.startsWith("/api/lirtak/")) return null;
  if(!env.DB) return json({ok:false,error:"Database unavailable"},503);

  // Authenticate before opening the socket; otherwise anyone could subscribe to account market traffic.
  const user=await currentUser(request,env.DB);
  if(!user||user.status!=="active") return json({ok:false,error:"سجّل الدخول أولاً"},401);
  if(url.pathname==="/api/lirtak/stream" && request.headers.get("Upgrade")?.toLowerCase()==="websocket") {
    if(!env.MARKET_STREAM) return json({ok:false,error:"Live stream unavailable"},503);
    const stub=env.MARKET_STREAM.get(env.MARKET_STREAM.idFromName("market"));
    return stub.fetch("https://market-stream.internal/socket",{headers:request.headers});
  }
  await ensureAccount(env.DB,user.id);
  if(url.pathname==="/api/lirtak/market" && request.method==="GET") {
    const rows=await env.DB.prepare(`SELECT i.id,i.symbol,i.name,q.bid_micro AS bidMicro,q.ask_micro AS askMicro,q.mid_micro AS midMicro,
      q.provider_timestamp AS providerTimestamp,q.received_at AS receivedAt,q.source,
      CASE WHEN q.provider_timestamp IS NULL THEN 1 WHEN (julianday('now')-julianday(q.provider_timestamp))*86400>? THEN 1 ELSE 0 END AS stale
      FROM live_market_instruments i LEFT JOIN live_market_quotes q ON q.instrument_id=i.id WHERE i.is_active=1 ORDER BY i.id`)
      .bind(STALE_AFTER_MS/1000).all();
    const account=await env.DB.prepare("SELECT balance_cents AS balanceCents FROM demo_accounts WHERE user_id=?").bind(user.id).first();
    return json({ok:true,provider:"Biquote indicative feed",account,quotes:rows.results||[],staleAfterSeconds:300});
  }
  if(url.pathname==="/api/lirtak/history" && request.method==="GET") {
    const id=String(url.searchParams.get("instrumentId")||"");
    if(!["xau-usd","xag-usd","btc-usd"].includes(id)) return json({ok:false,error:"أداة غير معروفة"},400);
    const rows=await env.DB.prepare("SELECT mid_micro AS midMicro,provider_timestamp AS timestamp FROM live_market_history WHERE instrument_id=? ORDER BY provider_timestamp DESC LIMIT 180").bind(id).all();
    return json({ok:true,history:(rows.results||[]).reverse()});
  }
  if(url.pathname==="/api/lirtak/positions" && request.method==="GET") {
    const rows=await env.DB.prepare(`SELECT t.id,t.instrument_id,t.direction,t.margin_cents AS marginCents,t.leverage,t.quantity_micro AS quantityMicro,
      t.entry_price_micro AS entryPriceMicro,t.opened_at AS openedAt,i.symbol,i.name,q.bid_micro AS bidMicro,q.ask_micro AS askMicro,q.mid_micro AS midMicro
      FROM demo_trades t JOIN live_market_instruments i ON i.id=t.instrument_id
      LEFT JOIN live_market_quotes q ON q.instrument_id=i.id WHERE t.user_id=? AND t.status='open' ORDER BY t.opened_at DESC`).bind(user.id).all();
    const history=await env.DB.prepare(`SELECT t.id,t.direction,t.margin_cents AS marginCents,t.leverage,t.entry_price_micro AS entryPriceMicro,
      t.exit_price_micro AS exitPriceMicro,t.pnl_cents AS pnlCents,t.opened_at AS openedAt,t.closed_at AS closedAt,i.symbol
      FROM demo_trades t JOIN live_market_instruments i ON i.id=t.instrument_id WHERE t.user_id=? AND t.status='closed' ORDER BY t.closed_at DESC LIMIT 50`).bind(user.id).all();
    const account=await env.DB.prepare("SELECT balance_cents AS balanceCents FROM demo_accounts WHERE user_id=?").bind(user.id).first();
    return json({ok:true,account,open:rows.results||[],history:history.results||[]});
  }
  if(url.pathname==="/api/lirtak/order" && request.method==="POST") {
    if(request.headers.get("Origin")!==url.origin) return json({ok:false,error:"طلب غير موثوق"},403);
    let body;try{body=await request.json();}catch{return json({ok:false,error:"بيانات غير صحيحة"},400);}
    const instrumentId=String(body.instrumentId||""),direction=String(body.direction||""),margin=Number(body.marginUsd),leverage=Number(body.leverage);
    const key=String(body.idempotencyKey||"");
    if(!["xau-usd","xag-usd","btc-usd"].includes(instrumentId)||!["long","short"].includes(direction)||
      !Number.isFinite(margin)||margin<1||margin>100000||!Number.isInteger(leverage)||leverage<1||leverage>20||
      !/^[0-9a-f-]{36}$/i.test(key)) return json({ok:false,error:"تحقق من الأداة والاتجاه والهامش والرافعة"},400);
    const prior=await env.DB.prepare("SELECT id FROM demo_trades WHERE user_id=? AND idempotency_key=?").bind(user.id,key).first();
    if(prior) return json({ok:false,error:"تم استلام هذا الأمر مسبقاً"},409);
    const quote=await getQuote(env.DB,instrumentId);
    if(!quote||!quote.midMicro||Number(quote.ageSeconds)>300) return json({ok:false,error:"السعر غير متاح أو قديم؛ لم تُفتح الصفقة"},409);
    const price=direction==="long"?Number(quote.askMicro):Number(quote.bidMicro);
    const marginCents=Math.round(margin*100),notionalCents=marginCents*leverage;
    if(!Number.isSafeInteger(notionalCents)||notionalCents<=0) return json({ok:false,error:"قيمة الصفقة خارج النطاق"},400);
    const quantityBig=(BigInt(notionalCents)*10000000000n)/BigInt(price);
    if(quantityBig<=0n||quantityBig>BigInt(Number.MAX_SAFE_INTEGER)) return json({ok:false,error:"حجم الصفقة خارج النطاق"},400);
    const quantityMicro=Number(quantityBig);
    const id=crypto.randomUUID(),now=new Date().toISOString();
    let result;
    try {
      result=await env.DB.batch([
        env.DB.prepare("UPDATE demo_accounts SET balance_cents=balance_cents-?,updated_at=? WHERE user_id=? AND balance_cents>=?").bind(marginCents,now,user.id,marginCents),
        env.DB.prepare(`INSERT INTO demo_trades(id,user_id,instrument_id,direction,margin_cents,leverage,quantity_micro,entry_price_micro,status,opened_at,idempotency_key)
          SELECT ?,?,?,?,?,?,?,?,'open',?,? WHERE changes()=1`).bind(id,user.id,instrumentId,direction,marginCents,leverage,quantityMicro,price,now,key),
        env.DB.prepare("INSERT INTO demo_ledger(id,user_id,trade_id,event_type,amount_cents,balance_after_cents,created_at) SELECT ?,?,?,'open',?,balance_cents,? FROM demo_accounts WHERE user_id=? AND changes()=1")
          .bind(crypto.randomUUID(),user.id,id,-marginCents,now,user.id)
      ]);
    } catch(error) {
      const duplicate=await env.DB.prepare("SELECT id FROM demo_trades WHERE user_id=? AND idempotency_key=?").bind(user.id,key).first();
      if(duplicate) return json({ok:false,error:"تم استلام هذا الأمر مسبقاً"},409);
      throw error;
    }
    if(!result?.[0]?.meta?.changes||!result?.[1]?.meta?.changes) return json({ok:false,error:"رصيد التداول التجريبي غير كافٍ"},409);
    return json({ok:true,tradeId:id,entryPriceMicro:price,marginCents,leverage,quantityMicro});
  }
  if(url.pathname==="/api/lirtak/close" && request.method==="POST") {
    if(request.headers.get("Origin")!==url.origin) return json({ok:false,error:"طلب غير موثوق"},403);
    let body;try{body=await request.json();}catch{return json({ok:false,error:"بيانات غير صحيحة"},400);}
    const id=String(body.tradeId||"");
    if(!id||id.length>80) return json({ok:false,error:"رقم الصفقة غير صحيح"},400);
    const trade=await env.DB.prepare("SELECT * FROM demo_trades WHERE id=? AND user_id=? AND status='open'").bind(id,user.id).first();
    if(!trade) return json({ok:false,error:"الصفقة غير موجودة أو مغلقة"},404);
    const quote=await getQuote(env.DB,trade.instrument_id);
    if(!quote||Number(quote.ageSeconds)>300) return json({ok:false,error:"السعر غير متاح أو قديم؛ لم تغلق الصفقة"},409);
    const exit=trade.direction==="long"?Number(quote.bidMicro):Number(quote.askMicro);
    const move=trade.direction==="long"?exit-Number(trade.entry_price_micro):Number(trade.entry_price_micro)-exit;
    const raw=(BigInt(trade.margin_cents)*BigInt(trade.leverage)*BigInt(move))/BigInt(trade.entry_price_micro);
    const minPnl=-BigInt(trade.margin_cents),maxPnl=BigInt(Number.MAX_SAFE_INTEGER)-BigInt(trade.margin_cents);
    const pnl=Number(raw<minPnl?minPnl:raw>maxPnl?maxPnl:raw);
    const credit=Number(trade.margin_cents)+pnl,now=new Date().toISOString();
    const result=await env.DB.batch([
      env.DB.prepare("UPDATE demo_accounts SET balance_cents=balance_cents+?,updated_at=? WHERE user_id=? AND balance_cents<=9007199254740991-? AND EXISTS(SELECT 1 FROM demo_trades WHERE id=? AND user_id=? AND status='open')").bind(credit,now,user.id,credit,id,user.id),
      env.DB.prepare("UPDATE demo_trades SET status='closed',closed_at=?,exit_price_micro=?,pnl_cents=? WHERE id=? AND user_id=? AND status='open' AND changes()=1").bind(now,exit,pnl,id,user.id),
      env.DB.prepare("INSERT INTO demo_ledger(id,user_id,trade_id,event_type,amount_cents,balance_after_cents,created_at) SELECT ?,?,?,'close',?,balance_cents,? FROM demo_accounts WHERE user_id=? AND changes()=1").bind(crypto.randomUUID(),user.id,id,credit,now,user.id)
    ]);
    if(!result?.[1]?.meta?.changes) return json({ok:false,error:"تعذر إغلاق الصفقة؛ حدّث القائمة وحاول مجدداً"},409);
    return json({ok:true,tradeId:id,exitPriceMicro:exit,pnlCents:pnl,creditedCents:credit});
  }
  return json({ok:false,error:"المسار غير موجود"},404);
}
