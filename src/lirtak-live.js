import { ensureD1Column } from "./d1-schema.js";

const PROVIDER = "https://biquote.io";
export const LIVE_PROVIDER_SYMBOLS = Object.freeze(["XAUUSD", "XAGUSD", "USOIL"]);
const SYMBOLS = LIVE_PROVIDER_SYMBOLS;
const LIVE_INSTRUMENT_IDS = ["xau-usd", "xag-usd", "btc-usd", "usoil-usd"];
export const isSupportedLiveInstrument = id => LIVE_INSTRUMENT_IDS.includes(id);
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
  await db.batch([
    db.prepare("INSERT OR IGNORE INTO assets(id,symbol,name,is_active) VALUES('usd-dollar','USD','دولار أمريكي',1)"),
    db.prepare("INSERT OR IGNORE INTO wallets(id,user_id,asset_id,balance_minor) SELECT lower(hex(randomblob(16))),?,a.id,0 FROM assets a WHERE a.symbol='USD' AND NOT EXISTS(SELECT 1 FROM wallets w WHERE w.user_id=? AND w.asset_id=a.id)").bind(userId,userId)
  ]);
};
const getWalletAccount = async (db,userId) => db.prepare("SELECT w.balance_minor AS balanceCents FROM wallets w JOIN assets a ON a.id=w.asset_id WHERE w.user_id=? AND a.symbol='USD' LIMIT 1").bind(userId).first();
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

const notifyTelegramLivePrice = async (env, instrumentId, previousPriceMicro, currentPriceMicro, providerTimestamp, marketClosed = false) => {
  const token=String(env.TELEGRAM_BOT_TOKEN||"").trim();
  const channelId=String(env.TELEGRAM_CHANNEL_ID||"").trim();
  if(!token||!channelId)return;
  const previous=Number(previousPriceMicro),current=Number(currentPriceMicro);
  if(!Number.isSafeInteger(current)||current<=0)return;
  const instruments={
    "xau-usd":{symbol:"XAU/USD",name:"الذهب",digits:2,tag:"#الذهب"},
    "xag-usd":{symbol:"XAG/USD",name:"الفضة",digits:3,tag:"#الفضة"},
    "btc-usd":{symbol:"BTC/USD",name:"البيتكوين",digits:2,tag:"#البيتكوين"},
    "usoil-usd":{symbol:"USOIL/USD",name:"النفط الخام",digits:2,tag:"#النفط"}
  };
  const instrument=instruments[instrumentId];
  if(!instrument)return;
  const db=env.DB;
  await db.prepare(`CREATE TABLE IF NOT EXISTS telegram_live_price_state (
    instrument_id TEXT PRIMARY KEY,
    last_published_price_micro INTEGER NOT NULL,
    last_sent_at TEXT NOT NULL
  )`).run();
  const seedPrice=Number.isSafeInteger(previousPriceMicro)&&previousPriceMicro>0?previousPriceMicro:current;
  await db.prepare("INSERT OR IGNORE INTO telegram_live_price_state(instrument_id,last_published_price_micro,last_sent_at) VALUES(?,?,?)")
    .bind(instrumentId,seedPrice,new Date(0).toISOString()).run();
  const state=await db.prepare("SELECT last_published_price_micro AS lastPrice,last_sent_at AS lastSentAt FROM telegram_live_price_state WHERE instrument_id=?").bind(instrumentId).first();
  const lastPrice=Number(state?.lastPrice||0);
  const lastSentAt=String(state?.lastSentAt||new Date(0).toISOString());
  const now=new Date().toISOString();
  if(lastPrice===current&&Date.now()-Date.parse(lastSentAt)<15*60*1000)return;
  const reservation=await db.prepare(`UPDATE telegram_live_price_state SET last_published_price_micro=?,last_sent_at=?
    WHERE instrument_id=? AND last_published_price_micro=? AND last_sent_at=?`).bind(current,now,instrumentId,lastPrice,lastSentAt).run();
  if(Number(reservation.meta?.changes||0)!==1)return;
  const prices=await db.prepare(`SELECT instrument_id AS instrumentId,mid_micro AS midMicro FROM live_market_quotes WHERE instrument_id IN ('xau-usd','xag-usd','btc-usd','usoil-usd')`).all();
  const priceMap=new Map((prices.results||[]).map(row=>[row.instrumentId,Number(row.midMicro)]));
  const format=(value,digits,locale="en-US")=>Number.isFinite(value)&&value>0
    ?(value/1e6).toLocaleString(locale,{minimumFractionDigits:digits,maximumFractionDigits:digits})
    :"—";
  const appUrl="https://github.com/kasp60/syr-trader-cloud/releases/download/android-6/app-release.apk";
  const message=[
    "📊 أسعار الأسواق العالمية",
    "━━━━━━━━━━━━━━",
    "🟡 الذهب (XAU/USD)",
    format(priceMap.get("xau-usd"),2),
    "",
    "⚪ الفضة (XAG/USD)",
    format(priceMap.get("xag-usd"),3),
    "",
    "🟠 البيتكوين (BTC/USD)",
    format(priceMap.get("btc-usd"),0),
    "",
    "🛢️ النفط الخام (USOIL/USD)",
    format(priceMap.get("usoil-usd"),2),
    "━━━━━━━━━━━━━━",
    `📲 <a href="${appUrl}">حمّل التطبيق الآن</a>`
  ].join("\n");
  try{
    const response=await fetch(`https://api.telegram.org/bot${token}/sendMessage`,{
      method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({chat_id:channelId,text:message,parse_mode:"HTML",disable_web_page_preview:true})
    });
    const result=await response.json();
    if(!response.ok||!result.ok)throw new Error(result.description||"Telegram send failed");
  }catch(error){
    await db.prepare("UPDATE telegram_live_price_state SET last_published_price_micro=? WHERE instrument_id=? AND last_published_price_micro=? AND last_sent_at=?")
      .bind(lastPrice,instrumentId,current,now).run();
    console.error("LIRTAK_TELEGRAM_MARKET_ERROR",error instanceof Error?error.message:String(error));
  }
};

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
    const marketClosed=String(tick.marketState||"").toLowerCase()==="closed";
    const providerStale=tick.stale===true;
    // A closed market still has a valid last-known quote. Keep it for display;
    // order/close endpoints independently reject quotes older than five minutes.
    if(!Number.isFinite(bid)||!Number.isFinite(ask)||!Number.isFinite(mid)||bid<=0||ask<bid||mid<=0||
       !Number.isFinite(providerAt)||providerAt>now+30000||
       (now-providerAt>STALE_AFTER_MS&&!marketClosed&&!providerStale)) continue;
    const bidMicro=Math.round(bid*1e6),askMicro=Math.round(ask*1e6),midMicro=Math.round(mid*1e6);
    if(![bidMicro,askMicro,midMicro].every(Number.isSafeInteger)||bidMicro<=0||askMicro<bidMicro||midMicro<=0) continue;
    const instrumentId=symbol==="XAUUSD"?"xau-usd":symbol==="XAGUSD"?"xag-usd":symbol==="BTCUSD"?"btc-usd":"usoil-usd";
    const providerTimestamp=new Date(providerAt).toISOString(),receivedAt=new Date().toISOString();
    const previousQuote=await env.DB.prepare("SELECT mid_micro AS midMicro,provider_timestamp AS providerTimestamp FROM live_market_quotes WHERE instrument_id=?").bind(instrumentId).first();
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO live_market_quotes(instrument_id,bid_micro,ask_micro,mid_micro,provider_timestamp,received_at,source)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(instrument_id) DO UPDATE SET bid_micro=excluded.bid_micro,ask_micro=excluded.ask_micro,
        mid_micro=excluded.mid_micro,provider_timestamp=excluded.provider_timestamp,received_at=excluded.received_at,source=excluded.source
        WHERE excluded.provider_timestamp>=live_market_quotes.provider_timestamp`).bind(instrumentId,bidMicro,askMicro,midMicro,providerTimestamp,receivedAt,marketClosed||providerStale?'biquote_closed':'biquote'),
      env.DB.prepare(`INSERT OR IGNORE INTO live_market_history(id,instrument_id,bid_micro,ask_micro,mid_micro,provider_timestamp,received_at)
        VALUES(?,?,?,?,?,?,?)`).bind(crypto.randomUUID(),instrumentId,bidMicro,askMicro,midMicro,providerTimestamp,receivedAt)
    ]);
    const accepted=await env.DB.prepare("SELECT mid_micro AS midMicro,provider_timestamp AS providerTimestamp FROM live_market_quotes WHERE instrument_id=?").bind(instrumentId).first();
    if(accepted&&accepted.providerTimestamp===providerTimestamp){
      await publish(env,instrumentId,midMicro,providerTimestamp).catch(e=>console.error("LIRTAK_STREAM_PUBLISH",String(e)));
      await notifyTelegramLivePrice(env,instrumentId,Number(previousQuote?.midMicro||accepted.midMicro),Number(accepted.midMicro),providerTimestamp,marketClosed||providerStale)
        .catch(e=>console.error("LIRTAK_TELEGRAM_NOTIFY",String(e)));
    }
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
  if(url.pathname==="/api/lirtak/refresh-btc"&&request.method==="POST"){
    if(request.headers.get("Origin")!==url.origin)return json({ok:false,error:"طلب غير موثوق"},403);
    if(!env.MARKET_STREAM)return json({ok:false,error:"Live market feed unavailable"},503);
    const stub=env.MARKET_STREAM.get(env.MARKET_STREAM.idFromName("market"));
    const response=await stub.fetch("https://market-stream.internal/refresh-btc",{method:"POST"});
    const result=await response.json().catch(()=>({ok:false,error:"Invalid Bybit refresh response"}));
    return json(result,response.ok?200:502);
  }
  await ensureAccount(env.DB,user.id);
  if(url.pathname==="/api/lirtak/daily-pnl" && request.method==="GET") {
    const damascusNow=new Date();
    const damascusParts=Object.fromEntries(new Intl.DateTimeFormat("en-US",{timeZone:"Asia/Damascus",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"}).formatToParts(damascusNow).map(part=>[part.type,part.value]));
    const localAsUtc=Date.UTC(Number(damascusParts.year),Number(damascusParts.month)-1,Number(damascusParts.day),Number(damascusParts.hour),Number(damascusParts.minute),Number(damascusParts.second));
    const timezoneOffsetMs=localAsUtc-Math.floor(damascusNow.getTime()/1000)*1000;
    const dayStart=new Date(Date.UTC(Number(damascusParts.year),Number(damascusParts.month)-1,Number(damascusParts.day))-timezoneOffsetMs).toISOString();
    const [closed,openRows]=await Promise.all([
      env.DB.prepare(`SELECT COALESCE(SUM(COALESCE(pnl_cents,0)-COALESCE(open_fee_cents,0)-COALESCE(close_fee_cents,0)-COALESCE(hedge_fee_cents,0)),0) AS pnlCents
        FROM demo_trades WHERE user_id=? AND status='closed' AND closed_at>=?`).bind(user.id,dayStart).first(),
      env.DB.prepare(`SELECT t.direction,t.margin_cents AS marginCents,t.leverage,t.entry_price_micro AS entryPriceMicro,
        t.open_fee_cents AS openFeeCents,t.hedge_fee_cents AS hedgeFeeCents,t.opened_at AS openedAt,
        q.bid_micro AS bidMicro,q.ask_micro AS askMicro,q.mid_micro AS midMicro
        FROM demo_trades t LEFT JOIN live_market_quotes q ON q.instrument_id=t.instrument_id
        WHERE t.user_id=? AND t.status='open' AND t.opened_at>=?`).bind(user.id,dayStart).all()
    ]);
    const openPnl=(openRows.results||[]).reduce((sum,trade)=>{
      const entry=BigInt(trade.entryPriceMicro||0);
      const mark=BigInt(trade.direction==="long"?(trade.bidMicro||trade.midMicro||0):(trade.askMicro||trade.midMicro||0));
      if(entry<=0n||mark<=0n)return sum;
      const raw=(BigInt(trade.marginCents)*BigInt(trade.leverage)*(trade.direction==="long"?mark-entry:entry-mark))/entry;
      const floor=-BigInt(trade.marginCents);
      const pnl=Number(raw<floor?floor:raw>BigInt(Number.MAX_SAFE_INTEGER)?BigInt(Number.MAX_SAFE_INTEGER):raw);
      return sum+pnl-Number(trade.openFeeCents||0)-Number(trade.hedgeFeeCents||0);
    },0);
    return json({ok:true,dailyPnlCents:Number(closed?.pnlCents||0)+openPnl,dayStart});
  }
  if(url.pathname==="/api/lirtak/sentiment" && request.method==="GET") {
    const instrumentId=String(url.searchParams.get("instrumentId")||"");
    if(!isSupportedLiveInstrument(instrumentId)) return json({ok:false,error:"أداة غير معروفة"},400);
    const totals=await env.DB.prepare(`SELECT direction,COALESCE(SUM(margin_cents*leverage),0) AS notionalCents,COUNT(*) AS tradeCount
      FROM demo_trades WHERE instrument_id=? AND status='open' GROUP BY direction`).bind(instrumentId).all();
    const byDirection=new Map((totals.results||[]).map(row=>[row.direction,row]));
    const buyCents=Number(byDirection.get("long")?.notionalCents||0),sellCents=Number(byDirection.get("short")?.notionalCents||0);
    const total=buyCents+sellCents;
    if(total>0){
      const buyPercent=Math.round(buyCents/total*100);
      return json({ok:true,buyPercent,sellPercent:100-buyPercent,buyNotionalCents:buyCents,sellNotionalCents:sellCents,
        buyTrades:Number(byDirection.get("long")?.tradeCount||0),sellTrades:Number(byDirection.get("short")?.tradeCount||0),basis:"open_positions"});
    }
    const history=await env.DB.prepare("SELECT mid_micro AS midMicro FROM live_market_history WHERE instrument_id=? ORDER BY provider_timestamp DESC LIMIT 24").bind(instrumentId).all();
    const prices=(history.results||[]).map(row=>Number(row.midMicro)).filter(value=>Number.isFinite(value)&&value>0).reverse();
    let up=0,down=0;
    for(let i=1;i<prices.length;i++){const delta=prices[i]-prices[i-1];if(delta>0)up+=delta;else if(delta<0)down-=delta;}
    const movement=up+down,buyPercent=movement>0?Math.round(up/movement*100):50;
    return json({ok:true,buyPercent,sellPercent:100-buyPercent,buyNotionalCents:0,sellNotionalCents:0,buyTrades:0,sellTrades:0,basis:"price_momentum"});
  }
  if(url.pathname==="/api/lirtak/market" && request.method==="GET") {
    const rows=await env.DB.prepare(`SELECT i.id,i.symbol,i.name,q.bid_micro AS bidMicro,q.ask_micro AS askMicro,q.mid_micro AS midMicro,
      q.provider_timestamp AS providerTimestamp,q.received_at AS receivedAt,q.source,
      CASE WHEN q.provider_timestamp IS NULL THEN 1 WHEN (julianday('now')-julianday(q.provider_timestamp))*86400>? THEN 1 ELSE 0 END AS stale
      FROM live_market_instruments i LEFT JOIN live_market_quotes q ON q.instrument_id=i.id WHERE i.is_active=1 ORDER BY i.id`)
      .bind(STALE_AFTER_MS/1000).all();
    const account=await getWalletAccount(env.DB,user.id);
    const feeSettings=await env.DB.prepare("SELECT standard_fee_bps AS standardFeeBps,hedge_open_fee_bps AS hedgeOpenFeeBps,hedge_holding_fee_bps AS hedgeHoldingFeeBps,hedge_interval_seconds AS hedgeIntervalSeconds FROM lirtak_fee_settings WHERE id=1").first().catch(()=>null);
    return json({ok:true,provider:"Biquote indicative feed",account,feeSettings:feeSettings||{standardFeeBps:5,hedgeOpenFeeBps:25,hedgeHoldingFeeBps:1,hedgeIntervalSeconds:28800},quotes:rows.results||[],staleAfterSeconds:300});
  }
  if(url.pathname==="/api/lirtak/history" && request.method==="GET") {
    const id=String(url.searchParams.get("instrumentId")||"");
    if(!isSupportedLiveInstrument(id)) return json({ok:false,error:"أداة غير معروفة"},400);
    const rows=await env.DB.prepare("SELECT mid_micro AS midMicro,provider_timestamp AS timestamp FROM live_market_history WHERE instrument_id=? ORDER BY provider_timestamp DESC LIMIT 10000").bind(id).all();
    return json({ok:true,history:(rows.results||[]).reverse()});
  }
  if(url.pathname==="/api/lirtak/positions" && request.method==="GET") {
    // Keep the GET path compatible with databases that predate optional trade fields.
    // These additions are idempotent and do not alter balances or historical records.
    for (const [column,definition] of [
      ["take_profit_micro","INTEGER"],["stop_loss_micro","INTEGER"],
      ["open_fee_cents","INTEGER NOT NULL DEFAULT 0"],["close_fee_cents","INTEGER NOT NULL DEFAULT 0"],
      ["hedge_fee_cents","INTEGER NOT NULL DEFAULT 0"],["hedge_fee_last_at","TEXT"]
    ]) await ensureD1Column(env.DB,"demo_trades",column,definition);
    const rows=await env.DB.prepare(`SELECT t.id,t.instrument_id,t.direction,t.margin_cents AS marginCents,t.leverage,t.quantity_micro AS quantityMicro,
      t.entry_price_micro AS entryPriceMicro,t.take_profit_micro AS takeProfitMicro,t.stop_loss_micro AS stopLossMicro,
      COALESCE(t.open_fee_cents,0) AS openFeeCents,COALESCE(t.close_fee_cents,0) AS closeFeeCents,
      COALESCE(t.hedge_fee_cents,0) AS hedgeFeeCents,t.opened_at AS openedAt,i.symbol,i.name,
      q.bid_micro AS bidMicro,q.ask_micro AS askMicro,q.mid_micro AS midMicro,
      q.provider_timestamp AS providerTimestamp,q.source
      FROM demo_trades t JOIN live_market_instruments i ON i.id=t.instrument_id
      LEFT JOIN live_market_quotes q ON q.instrument_id=t.instrument_id
      WHERE t.user_id=? AND t.status='open' ORDER BY t.opened_at DESC`).bind(user.id).all();
    // Auto-settle TP/SL when a fresh market quote crosses a saved trigger.
    for (const trade of (rows.results||[])) {
      const exit=Number(trade.direction==="long"?(trade.bidMicro||trade.midMicro||0):(trade.askMicro||trade.midMicro||0));
      const tp=Number(trade.takeProfitMicro||0),sl=Number(trade.stopLossMicro||0),mark=Number(trade.midMicro||exit);
      const triggerPrice=exit,quoteFresh=trade.source==="biquote"&&Number.isFinite(Date.parse(trade.providerTimestamp||""))&&Date.now()-Date.parse(trade.providerTimestamp)<=300000;const triggered=quoteFresh&&triggerPrice>0&&((tp>0&&(trade.direction==="long"?triggerPrice>=tp:triggerPrice<=tp))||(sl>0&&(trade.direction==="long"?triggerPrice<=sl:triggerPrice>=sl)));
      if(!triggered) continue;
      const move=trade.direction==="long"?exit-Number(trade.entryPriceMicro):Number(trade.entryPriceMicro)-exit;
      const raw=(BigInt(trade.marginCents)*BigInt(trade.leverage)*BigInt(move))/BigInt(trade.entryPriceMicro);
      const minPnl=-BigInt(trade.marginCents),maxPnl=BigInt(Number.MAX_SAFE_INTEGER)-BigInt(trade.marginCents);
      const pnl=Number(raw<minPnl?minPnl:raw>maxPnl?maxPnl:raw),grossCredit=Number(trade.marginCents)+pnl,now=new Date().toISOString();
      const wallet=await env.DB.prepare("SELECT w.id FROM wallets w JOIN assets a ON a.id=w.asset_id WHERE w.user_id=? AND a.symbol='USD'").bind(user.id).first();
      if(!wallet) continue;
      const feeSettings=await env.DB.prepare("SELECT standard_fee_bps AS standardFeeBps FROM lirtak_fee_settings WHERE id=1").first();
      if(!feeSettings) continue;
      const closeNotional=Number(trade.marginCents)*Number(trade.leverage),closeRate=Number(feeSettings.standardFeeBps),closeFee=Math.min(grossCredit,Math.ceil(closeNotional*closeRate/10000)),credit=grossCredit-closeFee;
      const settled=await env.DB.batch([
        env.DB.prepare("UPDATE wallets SET balance_minor=balance_minor+?,updated_at=? WHERE id=? AND balance_minor<=9007199254740991-? AND EXISTS(SELECT 1 FROM demo_trades WHERE id=? AND user_id=? AND status='open')").bind(credit,now,wallet.id,credit,trade.id,user.id),
        env.DB.prepare("UPDATE demo_trades SET status='closed',closed_at=?,exit_price_micro=?,pnl_cents=?,close_fee_cents=? WHERE id=? AND user_id=? AND status='open' AND changes()=1").bind(now,exit,pnl,closeFee,trade.id,user.id),
        env.DB.prepare("INSERT INTO ledger_entries(id,wallet_id,entry_type,amount_minor,idempotency_key,created_by,note) SELECT ?,?,'credit',?,?,?,? WHERE changes()=1 AND ?>0").bind(crypto.randomUUID(),wallet.id,credit,"lirtak-trade:"+trade.id+":settlement",user.id,"إغلاق تلقائي بسبب بلوغ TP/SL بعد رسوم الإغلاق",credit),
        env.DB.prepare("INSERT INTO lirtak_fee_events(id,user_id,trade_id,fee_type,amount_cents,notional_cents,rate_bps,idempotency_key,created_at) SELECT ?,?,?,'close',?,?,?,?,? WHERE EXISTS(SELECT 1 FROM demo_trades WHERE id=? AND user_id=? AND status='closed' AND close_fee_cents>0) AND NOT EXISTS(SELECT 1 FROM lirtak_fee_events WHERE idempotency_key=?)").bind(crypto.randomUUID(),user.id,trade.id,closeFee,closeNotional,closeRate,"lirtak-fee:"+trade.id+":close",now,trade.id,user.id,"lirtak-fee:"+trade.id+":close")
      ]);
      if(!settled?.[1]?.meta?.changes) continue;
      trade._autoClosed=true;
    }
    const open=(rows.results||[]).filter(trade=>!trade._autoClosed).map(trade=>{
      const entry=Number(trade.entryPriceMicro||0);
      const mark=Number(trade.direction==="long"?(trade.bidMicro||trade.midMicro||0):(trade.askMicro||trade.midMicro||0));
      let pnlCents=null;
      if(Number.isSafeInteger(entry)&&entry>0&&Number.isSafeInteger(mark)&&mark>0&&
         Number.isSafeInteger(Number(trade.marginCents))&&Number(trade.marginCents)>0&&
         Number.isSafeInteger(Number(trade.leverage))&&Number(trade.leverage)>0) {
        const move=BigInt(trade.direction==="long"?mark-entry:entry-mark);
        const raw=(BigInt(trade.marginCents)*BigInt(trade.leverage)*move)/BigInt(entry);
        const floor=-BigInt(trade.marginCents),ceiling=BigInt(Number.MAX_SAFE_INTEGER);
        pnlCents=Number(raw<floor?floor:raw>ceiling?ceiling:raw)-
          Number(trade.openFeeCents||0)-Number(trade.hedgeFeeCents||0);
      }
      return {...trade,pnlCents,currentPriceMicro:mark>0?mark:null};
    });
    const history=await env.DB.prepare(`SELECT t.id,t.direction,t.margin_cents AS marginCents,t.leverage,t.entry_price_micro AS entryPriceMicro,
      t.exit_price_micro AS exitPriceMicro,t.pnl_cents AS pnlCents,COALESCE(t.open_fee_cents,0) AS openFeeCents,
      COALESCE(t.close_fee_cents,0) AS closeFeeCents,COALESCE(t.hedge_fee_cents,0) AS hedgeFeeCents,
      t.opened_at AS openedAt,t.closed_at AS closedAt,i.symbol
      FROM demo_trades t JOIN live_market_instruments i ON i.id=t.instrument_id
      WHERE t.user_id=? AND t.status='closed' ORDER BY t.closed_at DESC LIMIT 50`).bind(user.id).all();
    const account=await getWalletAccount(env.DB,user.id);
    const feeTotals=await env.DB.prepare("SELECT COALESCE(SUM(amount_cents),0) AS totalFeesCents FROM lirtak_fee_events").first().catch(()=>({totalFeesCents:0}));
    return json({ok:true,account,open,history:history.results||[],platformFeeRevenueCents:Number(feeTotals?.totalFeesCents||0)});
  }
  if(url.pathname==="/api/lirtak/order" && request.method==="POST") {
    if(request.headers.get("Origin")!==url.origin) return json({ok:false,error:"طلب غير موثوق"},403);
    // Ensure optional TP/SL columns exist even on databases created before migration 0006.
    try {
      await ensureD1Column(env.DB,"demo_trades","take_profit_micro","INTEGER");
      await ensureD1Column(env.DB,"demo_trades","stop_loss_micro","INTEGER");
    } catch(error) {
      const detail=error instanceof Error?error.message:String(error);
      console.error("LIRTAK_ORDER_SCHEMA_ERROR",detail);
      return json({ok:false,error:detail,message:detail,publicError:"تعذر تجهيز مخطط الصفقات"},500);
    }
    let body;try{body=await request.json();}catch{return json({ok:false,error:"بيانات غير صحيحة"},400);}
    const optionalPrice=value=>value==null||String(value).trim()===""?null:Number(value);
    const instrumentId=String(body.instrumentId||""),direction=String(body.direction||""),margin=Number(body.marginUsd),leverage=Number(body.leverage),tp=optionalPrice(body.takeProfit),sl=optionalPrice(body.stopLoss);
    const key=String(body.idempotencyKey||"");
    if(!isSupportedLiveInstrument(instrumentId)||!["long","short"].includes(direction)||
      !Number.isFinite(margin)||margin<1||margin>100000||!Number.isInteger(leverage)||leverage<1||leverage>20||
      (tp!==null&&(!Number.isFinite(tp)||tp<=0||tp>1e9))||(sl!==null&&(!Number.isFinite(sl)||sl<=0||sl>1e9))||
      !/^[0-9a-f-]{36}$/i.test(key)) return json({ok:false,error:"تحقق من الأداة والاتجاه والهامش والرافعة"},400);
    const prior=await env.DB.prepare("SELECT id FROM demo_trades WHERE user_id=? AND idempotency_key=?").bind(user.id,key).first();
    if(prior) return json({ok:false,error:"تم استلام هذا الأمر مسبقاً"},409);
    const quote=await getQuote(env.DB,instrumentId);
    // Execute using the latest persisted quote even when its provider timestamp is old.
    // Never reject solely because of quote age; require a complete, positive quote.
    const quoteMid=Number(quote?.midMicro);
    if(!quote||!Number.isSafeInteger(quoteMid)||quoteMid<=0)
      return json({ok:false,error:"لا يوجد سعر محفوظ صالح لهذه الأداة؛ لم تُفتح الصفقة"},409);
    const price=direction==="long"?Number(quote.askMicro):Number(quote.bidMicro);
    if(!Number.isSafeInteger(price)||price<=0)
      return json({ok:false,error:"سعر العرض أو الطلب غير صالح؛ لم تُفتح الصفقة"},409);
    const marginCents=Math.round(margin*100),notionalCents=marginCents*leverage;
    if(!Number.isSafeInteger(marginCents)||marginCents<=0||!Number.isSafeInteger(notionalCents)||notionalCents<=0) return json({ok:false,error:"قيمة الصفقة خارج النطاق"},400);
    const quantityBig=(BigInt(notionalCents)*10000000000n)/BigInt(price);
    if(quantityBig<=0n||quantityBig>BigInt(Number.MAX_SAFE_INTEGER)) return json({ok:false,error:"حجم الصفقة خارج النطاق"},400);
    const quantityMicro=Number(quantityBig);
    const tpMicro=tp===null?null:Math.round(tp*1e6),slMicro=sl===null?null:Math.round(sl*1e6);
    if((tpMicro!==null&&!Number.isSafeInteger(tpMicro))||(slMicro!==null&&!Number.isSafeInteger(slMicro))||
      (tpMicro!==null&&(direction==="long"?tpMicro<=price:tpMicro>=price))||
      (slMicro!==null&&(direction==="long"?slMicro>=price:slMicro<=price)))
      return json({ok:false,error:"تحقق من موضع TP/SL بالنسبة لسعر الدخول واتجاه الصفقة"},400);
    const wallet=await env.DB.prepare("SELECT w.id FROM wallets w JOIN assets a ON a.id=w.asset_id WHERE w.user_id=? AND a.symbol='USD'").bind(user.id).first();
    if(!wallet) return json({ok:false,error:"محفظة الدولار غير موجودة"},409);
    const feeSettings=await env.DB.prepare("SELECT standard_fee_bps AS standardFeeBps,hedge_open_fee_bps AS hedgeOpenFeeBps FROM lirtak_fee_settings WHERE id=1").first();
    if(!feeSettings) return json({ok:false,error:"إعدادات الرسوم غير مفعلة؛ طبّق ترحيل قاعدة البيانات 0007"},503);
    const opposite=await env.DB.prepare("SELECT id FROM demo_trades WHERE user_id=? AND instrument_id=? AND direction<>? AND status='open' LIMIT 1").bind(user.id,instrumentId,direction).first();
    const isHedge=Boolean(opposite),feeRateBps=Number(isHedge?feeSettings.hedgeOpenFeeBps:feeSettings.standardFeeBps);
    // A zero fee is a valid admin setting; do not create a fee-event row for zero.
    if(!Number.isSafeInteger(feeRateBps)||feeRateBps<0||feeRateBps>(isHedge?500:100))
      return json({ok:false,error:"إعداد نسبة الرسوم غير صالح؛ لم تُفتح الصفقة"},503);
    const openFeeCents=Math.ceil(notionalCents*feeRateBps/10000);
    if(!Number.isSafeInteger(openFeeCents)||openFeeCents<0)
      return json({ok:false,error:"تعذر حساب رسوم فتح الصفقة"},400);
    const totalDebit=marginCents+openFeeCents;
    if(!Number.isSafeInteger(totalDebit)||totalDebit<=0) return json({ok:false,error:"قيمة الهامش والرسوم خارج النطاق"},400);
    const id=crypto.randomUUID(),now=new Date().toISOString();
    let result;
    try {
      result=await env.DB.batch([
        env.DB.prepare("UPDATE wallets SET balance_minor=balance_minor-?,updated_at=? WHERE id=? AND balance_minor>=?").bind(totalDebit,now,wallet.id,totalDebit),
        env.DB.prepare(`INSERT INTO demo_trades(id,user_id,instrument_id,direction,margin_cents,leverage,quantity_micro,entry_price_micro,status,opened_at,idempotency_key,open_fee_cents,take_profit_micro,stop_loss_micro)
          SELECT ?,?,?,?,?,?,?,?,'open',?,?,?,?,? WHERE changes()=1`).bind(id,user.id,instrumentId,direction,marginCents,leverage,quantityMicro,price,now,key,openFeeCents,tpMicro,slMicro),
        env.DB.prepare("INSERT INTO ledger_entries(id,wallet_id,entry_type,amount_minor,idempotency_key,created_by,note) SELECT ?,?,'debit',?,?,?,? WHERE changes()=1")
          .bind(crypto.randomUUID(),wallet.id,totalDebit,"lirtak-trade:"+id+":margin-and-open-fee",user.id,"حجز الهامش ورسوم فتح الصفقة"),
        env.DB.prepare("INSERT INTO lirtak_fee_events(id,user_id,trade_id,fee_type,amount_cents,notional_cents,rate_bps,idempotency_key,created_at) SELECT ?,?,?,'open',?,?,?,?,? WHERE changes()=1 AND ?>0 AND ?>0")
          .bind(crypto.randomUUID(),user.id,id,openFeeCents,notionalCents,feeRateBps,"lirtak-fee:"+id+":open",now,openFeeCents,feeRateBps)
      ]);
    } catch(error) {
      const detail=error instanceof Error?error.message:String(error);
      console.error("LIRTAK_ORDER_INSERT_ERROR",{message:detail,stack:error?.stack||null,tradeId:id,instrumentId,direction,tpMicro,slMicro});
      try {
        const duplicate=await env.DB.prepare("SELECT id FROM demo_trades WHERE user_id=? AND idempotency_key=?").bind(user.id,key).first();
        if(duplicate) return json({ok:false,error:"تم استلام هذا الأمر مسبقاً"},409);
      } catch(duplicateCheckError) {
        console.error("LIRTAK_ORDER_DUPLICATE_CHECK_ERROR",duplicateCheckError instanceof Error?duplicateCheckError.message:String(duplicateCheckError));
      }
      return json({ok:false,error:detail,message:detail,publicError:"حدث خطأ أثناء إدخال الصفقة"},500);
    }
    if(!result?.[0]?.meta?.changes||!result?.[1]?.meta?.changes) return json({ok:false,error:"الرصيد غير كافٍ للهامش ورسوم فتح الصفقة"},409);
    return json({ok:true,tradeId:id,entryPriceMicro:price,marginCents,leverage,quantityMicro,openFeeCents,takeProfitMicro:tpMicro,stopLossMicro:slMicro,hedge:isHedge,feeRateBps});
  }
  if(url.pathname==="/api/lirtak/position-leverage" && request.method==="POST") {
    if(request.headers.get("Origin")!==url.origin) return json({ok:false,error:"طلب غير موثوق"},403);
    let body;try{body=await request.json();}catch{return json({ok:false,error:"بيانات غير صحيحة"},400);}
    const id=String(body.tradeId||""),leverage=Number(body.leverage);
    if(!id||id.length>80||!Number.isInteger(leverage)||leverage<1||leverage>20) return json({ok:false,error:"الرافعة يجب أن تكون بين 1 و20"},400);
    const trade=await env.DB.prepare("SELECT id,margin_cents AS marginCents,entry_price_micro AS entryPriceMicro FROM demo_trades WHERE id=? AND user_id=? AND status='open'").bind(id,user.id).first();
    if(!trade) return json({ok:false,error:"الصفقة غير موجودة أو مغلقة"},404);
    const notional=Number(trade.marginCents)*leverage;
    if(!Number.isSafeInteger(notional)||notional<=0) return json({ok:false,error:"حجم الصفقة خارج النطاق"},400);
    const quantity=Number((BigInt(trade.marginCents)*BigInt(leverage)*10000000000n)/BigInt(trade.entryPriceMicro));
    if(!Number.isSafeInteger(quantity)||quantity<=0) return json({ok:false,error:"حجم الصفقة خارج النطاق"},400);
    const result=await env.DB.prepare("UPDATE demo_trades SET leverage=?,quantity_micro=? WHERE id=? AND user_id=? AND status='open'").bind(leverage,quantity,id,user.id).run();
    if(!result.meta?.changes) return json({ok:false,error:"تعذر تحديث الرافعة"},409);
    return json({ok:true,leverage,quantityMicro:quantity,notionalCents:notional});
  }
  if(url.pathname==="/api/lirtak/position-tpsl" && request.method==="POST") {
    if(request.headers.get("Origin")!==url.origin) return json({ok:false,error:"طلب غير موثوق"},403);
    let body;try{body=await request.json();}catch{return json({ok:false,error:"بيانات غير صحيحة"},400);}
    const id=String(body.tradeId||""),tp=body.takeProfit==null||body.takeProfit===""?null:Number(body.takeProfit),sl=body.stopLoss==null||body.stopLoss===""?null:Number(body.stopLoss);
    if(!id||id.length>80||((tp!==null&&(!Number.isFinite(tp)||tp<=0||tp>1e12)))||((sl!==null&&(!Number.isFinite(sl)||sl<=0||sl>1e12)))) return json({ok:false,error:"أدخل سعراً صحيحاً لجني الأرباح أو وقف الخسارة"},400);
    const trade=await env.DB.prepare("SELECT id,direction,entry_price_micro AS entryPriceMicro FROM demo_trades WHERE id=? AND user_id=? AND status='open'").bind(id,user.id).first();
    if(!trade) return json({ok:false,error:"الصفقة غير موجودة أو مغلقة"},404);
    const tpMicro=tp===null?null:Math.round(tp*1e6),slMicro=sl===null?null:Math.round(sl*1e6),entry=Number(trade.entryPriceMicro);
    if((tpMicro!==null&&(trade.direction==="long"?tpMicro<=entry:tpMicro>=entry))||(slMicro!==null&&(trade.direction==="long"?slMicro>=entry:slMicro<=entry))) return json({ok:false,error:"تحقق من موضع TP/SL بالنسبة لسعر الدخول واتجاه الصفقة"},400);
    const result=await env.DB.prepare("UPDATE demo_trades SET take_profit_micro=?,stop_loss_micro=? WHERE id=? AND user_id=? AND status='open'").bind(tpMicro,slMicro,id,user.id).run();
    if(!result.meta?.changes) return json({ok:false,error:"تعذر حفظ TP/SL"},409);
    return json({ok:true,takeProfitMicro:tpMicro,stopLossMicro:slMicro});
  }
  if(url.pathname==="/api/lirtak/close" && request.method==="POST") {
    if(request.headers.get("Origin")!==url.origin) return json({ok:false,error:"طلب غير موثوق"},403);
    let body;try{body=await request.json();}catch{return json({ok:false,error:"بيانات غير صحيحة"},400);}
    const id=String(body.tradeId||"");
    if(!id||id.length>80) return json({ok:false,error:"رقم الصفقة غير صحيح"},400);
    const trade=await env.DB.prepare("SELECT * FROM demo_trades WHERE id=? AND user_id=? AND status='open'").bind(id,user.id).first();
    if(!trade) return json({ok:false,error:"الصفقة غير موجودة أو مغلقة"},404);
    const quote=await getQuote(env.DB,trade.instrument_id);
    if(!quote||!quote.midMicro||(!["biquote_closed","biquote"].includes(quote.source)&&Number(quote.ageSeconds)>300)) return json({ok:false,error:"السعر غير متاح؛ لم تغلق الصفقة"},409);
    const exit=trade.direction==="long"?Number(quote.bidMicro):Number(quote.askMicro);
    const move=trade.direction==="long"?exit-Number(trade.entry_price_micro):Number(trade.entry_price_micro)-exit;
    const raw=(BigInt(trade.margin_cents)*BigInt(trade.leverage)*BigInt(move))/BigInt(trade.entry_price_micro);
    const minPnl=-BigInt(trade.margin_cents),maxPnl=BigInt(Number.MAX_SAFE_INTEGER)-BigInt(trade.margin_cents);
    const pnl=Number(raw<minPnl?minPnl:raw>maxPnl?maxPnl:raw);
    const wallet=await env.DB.prepare("SELECT w.id FROM wallets w JOIN assets a ON a.id=w.asset_id WHERE w.user_id=? AND a.symbol='USD'").bind(user.id).first();
    if(!wallet) return json({ok:false,error:"محفظة الدولار غير موجودة"},409);
    const grossCredit=Number(trade.margin_cents)+pnl,now=new Date().toISOString();
    const feeSettings=await env.DB.prepare("SELECT standard_fee_bps AS standardFeeBps FROM lirtak_fee_settings WHERE id=1").first();
    if(!feeSettings) return json({ok:false,error:"إعدادات الرسوم غير مفعلة؛ طبّق ترحيل قاعدة البيانات 0007"},503);
    const closeNotional=Number(trade.margin_cents)*Number(trade.leverage),closeFeeRateBps=Number(feeSettings.standardFeeBps);
    const closeFeeCents=Math.min(grossCredit,Math.ceil(closeNotional*closeFeeRateBps/10000));
    const credit=grossCredit-closeFeeCents;
    const result=await env.DB.batch([
      env.DB.prepare("UPDATE wallets SET balance_minor=balance_minor+?,updated_at=? WHERE id=? AND balance_minor<=9007199254740991-? AND EXISTS(SELECT 1 FROM demo_trades WHERE id=? AND user_id=? AND status='open')").bind(credit,now,wallet.id,credit,id,user.id),
      env.DB.prepare("UPDATE demo_trades SET status='closed',closed_at=?,exit_price_micro=?,pnl_cents=?,close_fee_cents=? WHERE id=? AND user_id=? AND status='open' AND changes()=1").bind(now,exit,pnl,closeFeeCents,id,user.id),
      env.DB.prepare("INSERT INTO ledger_entries(id,wallet_id,entry_type,amount_minor,idempotency_key,created_by,note) SELECT ?,?,'credit',?,?,?,? WHERE EXISTS(SELECT 1 FROM demo_trades WHERE id=? AND user_id=? AND status='closed') AND ?>0").bind(crypto.randomUUID(),wallet.id,credit,"lirtak-trade:"+id+":settlement",user.id,"تسوية الصفقة بعد خصم رسوم الإغلاق",id,user.id,credit),
      env.DB.prepare("INSERT INTO lirtak_fee_events(id,user_id,trade_id,fee_type,amount_cents,notional_cents,rate_bps,idempotency_key,created_at) SELECT ?,?,?,'close',?,?,?,?,? WHERE EXISTS(SELECT 1 FROM demo_trades WHERE id=? AND user_id=? AND status='closed') AND ?>0").bind(crypto.randomUUID(),user.id,id,closeFeeCents,closeNotional,closeFeeRateBps,"lirtak-fee:"+id+":close",now,id,user.id,closeFeeCents)
    ]);
    if(!result?.[1]?.meta?.changes) return json({ok:false,error:"تعذر إغلاق الصفقة؛ حدّث القائمة وحاول مجدداً"},409);
    return json({ok:true,tradeId:id,exitPriceMicro:exit,pnlCents:pnl,closeFeeCents,creditedCents:credit});
  }
  return json({ok:false,error:"المسار غير موجود"},404);
}


/**
 * Collect periodic hedge holding fees. Called by the Worker's minute cron.
 * Fees are charged only while an opposite open position exists on the same instrument.
 * The deterministic slot key makes retries idempotent.
 */
export async function collectLirtakHedgeHoldingFees(env) {
  const db=env.DB;
  const settings=await db.prepare("SELECT hedge_holding_fee_bps AS rateBps,hedge_interval_seconds AS intervalSeconds FROM lirtak_fee_settings WHERE id=1").first();
  if(!settings) return {processed:0,reason:"fee migration 0007 not applied"};
  const rateBps=Number(settings.rateBps||0),intervalSeconds=Number(settings.intervalSeconds||28800);
  if(rateBps<=0||intervalSeconds<3600) return {processed:0};
  const due=await db.prepare(`SELECT t.id,t.user_id AS userId,t.margin_cents AS marginCents,t.leverage,t.instrument_id AS instrumentId,
    w.id AS walletId,COALESCE(t.hedge_fee_last_at,t.opened_at) AS anchorAt
    FROM demo_trades t
    JOIN wallets w ON w.user_id=t.user_id
    JOIN assets a ON a.id=w.asset_id AND a.symbol='USD'
    WHERE t.status='open'
      AND julianday(COALESCE(t.hedge_fee_last_at,t.opened_at)) <= julianday('now') - (? / 86400.0)
      AND EXISTS(SELECT 1 FROM demo_trades o WHERE o.user_id=t.user_id AND o.instrument_id=t.instrument_id
        AND o.direction<>t.direction AND o.status='open')`).bind(intervalSeconds).all();
  let processed=0;
  for(const trade of (due.results||[])){
    const notional=Number(trade.marginCents)*Number(trade.leverage);
    const fee=Math.max(1,Math.ceil(notional*rateBps/10000));
    if(!Number.isSafeInteger(fee)||fee<=0) continue;
    const key="lirtak-fee:"+trade.id+":hedge:"+trade.anchorAt;
    const chargedAt=new Date().toISOString();
    const result=await db.batch([
      db.prepare(`UPDATE wallets SET balance_minor=balance_minor-?,updated_at=? WHERE id=? AND balance_minor>=?
        AND NOT EXISTS(SELECT 1 FROM lirtak_fee_events WHERE idempotency_key=?)
        AND EXISTS(SELECT 1 FROM demo_trades t WHERE t.id=? AND t.status='open'
          AND julianday(COALESCE(t.hedge_fee_last_at,t.opened_at)) <= julianday('now') - (? / 86400.0)
          AND EXISTS(SELECT 1 FROM demo_trades o WHERE o.user_id=t.user_id AND o.instrument_id=t.instrument_id
            AND o.direction<>t.direction AND o.status='open'))`)
        .bind(fee,chargedAt,trade.walletId,fee,key,trade.id,intervalSeconds),
      db.prepare("INSERT INTO lirtak_fee_events(id,user_id,trade_id,fee_type,amount_cents,notional_cents,rate_bps,idempotency_key,created_at) SELECT ?,?,?,'hedge_holding',?,?,?,?,? WHERE changes()=1")
        .bind(crypto.randomUUID(),trade.userId,trade.id,fee,notional,rateBps,key,chargedAt),
      db.prepare("UPDATE demo_trades SET hedge_fee_cents=hedge_fee_cents+?,hedge_fee_last_at=? WHERE id=? AND status='open' AND changes()=1")
        .bind(fee,chargedAt,trade.id),
      db.prepare("INSERT INTO ledger_entries(id,wallet_id,entry_type,amount_minor,idempotency_key,created_by,note) SELECT ?,?,'debit',?,?,?,'رسوم إبقاء تحوط دورية' WHERE changes()=1")
        .bind(crypto.randomUUID(),trade.walletId,fee,key+":ledger",trade.userId)
    ]);
    if(result?.[3]?.meta?.changes) processed++;
  }
  return {processed};
}
