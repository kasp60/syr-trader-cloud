import { DurableObject } from "cloudflare:workers";
import { marketQuote } from "./reserve-risk.js";
import { normalizeBybitTicker, isFreshProviderTimestamp, isPlausibleQuoteMove } from "./market-feed.js";

const PROVIDER_URL="https://biquote.io/api/latest";
const SYMBOLS=["XAUUSD","XAGUSD","USOIL"];
const INSTRUMENTS={
  XAUUSD:{id:"xau-usd"},XAGUSD:{id:"xag-usd"},USOIL:{id:"usoil-usd"}
};
const POLL_MS=2000,IDLE_POLL_MS=10000,PERSIST_MS=10000,HISTORY_MS=60000,TELEGRAM_SEND_CHECK_MS=15000;

function normalizeTicks(payload){
  const source=payload?.items??payload?.ticks??payload?.data??payload;
  if(Array.isArray(source))return source.filter(t=>t&&typeof t==="object");
  if(!source||typeof source!=="object")return [];
  return Object.entries(source).filter(([,v])=>v&&typeof v==="object"&&!Array.isArray(v))
    .map(([key,v])=>({...v,symbol:v.symbol??key}));
}
function validTick(tick,now=Date.now()){
  const bid=Number(tick?.bid),ask=Number(tick?.ask),mid=Number(tick?.mid);
  const providerAt=Date.parse(String(tick?.timestamp||tick?.lastQuoteAt||""));
  if(!Number.isFinite(bid)||!Number.isFinite(ask)||!Number.isFinite(mid)||bid<=0||ask<bid||mid<=0||
    !Number.isFinite(providerAt)||!isFreshProviderTimestamp(new Date(providerAt).toISOString(),now))return null;
  const bidMicro=Math.round(bid*1e6),askMicro=Math.round(ask*1e6),midMicro=Math.round(mid*1e6);
  if(![bidMicro,askMicro,midMicro].every(Number.isSafeInteger)||bidMicro<=0||askMicro<bidMicro||midMicro<=0)return null;
  return {bidMicro,askMicro,midMicro,providerTimestamp:new Date(providerAt).toISOString(),
    source:String(tick.marketState||"").toLowerCase()==="closed"||tick.stale===true?"biquote_closed":"biquote"};
}


export class MarketStream extends DurableObject{
  constructor(ctx,env){
    super(ctx,env);this.env=env;this.latestQuotes=new Map();this.lastPersistAt=new Map();
    this.lastHistoryAt=new Map();this.cacheLoaded=false;this.feedState=null;this.telegramState=null;
    this.stateDirty=false;this.forceStateSave=false;this.lastStateSavedAt=0;
    this.telegramDirty=false;this.pollDelayMs=POLL_MS;this.pollInFlight=false;this.nextProviderPollAt=0;
    this.bybitSocket=null;this.bybitRetryAt=0;this.bybitRetryMs=POLL_MS;this.lastBybitMessageAt=0;this.lastBybitRestAt=0;this.lastBybitPingAt=0;this.lastHealthLogAt=0;this.quoteStaleState=new Map();
  }
  async ensureFeed(){const now=Date.now(),alarm=await this.ctx.storage.getAlarm();if(alarm===null||alarm>now+100)await this.ctx.storage.setAlarm(now+100);}
  activeSubscriberCount(){return this.ctx.getWebSockets().filter(socket=>socket.readyState===WebSocket.OPEN).length;}
  closeBybitStream(reason="No active market subscribers"){
    const socket=this.bybitSocket;this.bybitSocket=null;
    if(socket&&(socket.readyState===WebSocket.OPEN||socket.readyState===WebSocket.CONNECTING))try{socket.close(1000,reason);}catch{}
  }
  async loadQuoteCache(){
    if(this.cacheLoaded)return;
    this.feedState=await this.ctx.storage.get("marketFeedState")||{
      quotes:{},lastPersistAt:{},lastHistoryAt:{},savedAt:0,telegram:{chatId:"",messageId:0,text:"",lastSentAt:0,retryAt:0}
    };
    this.lastStateSavedAt=Number(this.feedState.savedAt||0);
    for(const [id,quote] of Object.entries(this.feedState.quotes||{}))this.latestQuotes.set(id,quote);
    for(const [id,at] of Object.entries(this.feedState.lastPersistAt||{}))this.lastPersistAt.set(id,Number(at)||0);
    for(const [id,at] of Object.entries(this.feedState.lastHistoryAt||{}))this.lastHistoryAt.set(id,Number(at)||0);
    if(this.latestQuotes.size===0&&this.env.DB){
      const rows=await this.env.DB.prepare(`SELECT instrument_id AS instrumentId,bid_micro AS bidMicro,ask_micro AS askMicro,
        mid_micro AS midMicro,provider_timestamp AS providerTimestamp,received_at AS receivedAt,source
        FROM live_market_quotes WHERE instrument_id IN ('xau-usd','xag-usd','btc-usd','usoil-usd')`).all();
      for(const row of rows.results||[])this.latestQuotes.set(row.instrumentId,{
        bidMicro:Number(row.bidMicro),askMicro:Number(row.askMicro),midMicro:Number(row.midMicro),
        providerTimestamp:row.providerTimestamp,receivedAt:row.receivedAt,source:row.source
      });
      this.feedState.quotes=Object.fromEntries(this.latestQuotes);
      this.stateDirty=true;
    }
    this.cacheLoaded=true;
  }
  broadcast(update){
    const message=JSON.stringify({type:"market_price",instrumentId:update.instrumentId,priceMicro:update.midMicro,
      bidPriceMicro:update.bidMicro,askPriceMicro:update.askMicro,updatedAt:update.providerTimestamp});
    let sent=0;
    for(const socket of this.ctx.getWebSockets()){
      try{if(socket.readyState===WebSocket.OPEN){socket.send(message);sent++;}}
      catch{try{socket.close(1011,"Broadcast failed");}catch{}}
    }
    return sent;
  }
  async persistQuote(instrumentId,quote,now){
    if(!this.env.DB)return;
    if(now-(this.lastPersistAt.get(instrumentId)||0)<PERSIST_MS)return false;
    this.lastPersistAt.set(instrumentId,now);
    this.feedState.lastPersistAt[instrumentId]=now;
    this.stateDirty=true;
    const receivedAt=new Date(now).toISOString();
    const statements=[this.env.DB.prepare(`INSERT INTO live_market_quotes(instrument_id,bid_micro,ask_micro,mid_micro,provider_timestamp,received_at,source)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(instrument_id) DO UPDATE SET bid_micro=excluded.bid_micro,ask_micro=excluded.ask_micro,
      mid_micro=excluded.mid_micro,provider_timestamp=excluded.provider_timestamp,received_at=excluded.received_at,source=excluded.source
      WHERE excluded.provider_timestamp>=live_market_quotes.provider_timestamp`)
      .bind(instrumentId,quote.bidMicro,quote.askMicro,quote.midMicro,quote.providerTimestamp,receivedAt,quote.source)];
    if(now-(this.lastHistoryAt.get(instrumentId)||0)>=HISTORY_MS){
      statements.push(this.env.DB.prepare(`INSERT INTO live_market_history(id,instrument_id,bid_micro,ask_micro,mid_micro,provider_timestamp,received_at)
        VALUES(?,?,?,?,?,?,?)`).bind(crypto.randomUUID(),instrumentId,quote.bidMicro,quote.askMicro,quote.midMicro,quote.providerTimestamp,receivedAt));
      this.lastHistoryAt.set(instrumentId,now);
      this.feedState.lastHistoryAt[instrumentId]=now;
      this.stateDirty=true;
    }
    try{await this.env.DB.batch(statements);return true;}
    catch(error){
      this.lastPersistAt.set(instrumentId,0);this.feedState.lastPersistAt[instrumentId]=0;
      console.error("LIRTAK_MARKET_PERSIST_ERROR",instrumentId,String(error));return false;
    }
  }
  async loadTelegramState(){
    await this.loadQuoteCache();
    if(!this.telegramState)this.telegramState=this.feedState.telegram||
      (this.feedState.telegram={chatId:"",messageId:0,text:"",lastSentAt:0,retryAt:0});
    return this.telegramState;
  }
  telegramText(){
    const specs=[["xau-usd","🟡 الذهب (XAU/USD)",2],["xag-usd","⚪ الفضة (XAG/USD)",3],
      ["btc-usd","🟠 البيتكوين (BTC/USD)",2],["usoil-usd","🛢️ النفط الخام (USOIL/USD)",2]];
    const lines=["📊 أسعار الأسواق العالمية | LIRTAK","━━━━━━━━━━━━━━"];
    for(const [id,label,digits] of specs){
      const value=Number(this.latestQuotes.get(id)?.midMicro||0);
      lines.push(label,value>0?(value/1e6).toLocaleString("en-US",{minimumFractionDigits:digits,maximumFractionDigits:digits}):"—","");
    }
    lines.push("━━━━━━━━━━━━━━",'📲 <a href="https://syr-trader-cloud.syrtrader.workers.dev">افتح تطبيق ليرتك الآن</a>');
    return lines.join("\n");
  }
  async telegramCall(method,payload){
    const token=String(this.env.TELEGRAM_BOT_TOKEN||"").trim();
    if(!token)throw new Error("Telegram bot token missing");
    const response=await fetch(`https://api.telegram.org/bot${token}/${method}`,{
      method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(payload),signal:AbortSignal.timeout(10000)
    });
    return response.json();
  }
  async flushTelegram(force=false,bypassRetry=false){
    const chatId=String(this.env.TELEGRAM_CHANNEL_ID||"").trim();
    if(!chatId)return {ok:false,error:"TELEGRAM_CHANNEL_ID is missing"};
    const state=await this.loadTelegramState(),now=Date.now();
    if(state.chatId!==chatId)Object.assign(state,{chatId,messageId:0,text:"",lastSentAt:0,retryAt:0});
    if(!bypassRetry&&now<Number(state.retryAt||0))return {ok:false,error:"Telegram rate-limit backoff is active",retryAt:state.retryAt};
    const text=this.telegramText(now);
    if(state.messageId&&text===state.text&&!force){this.telegramDirty=false;return {ok:true,skipped:"unchanged",messageId:state.messageId};}
    try{
      // Every changed market update is published as a new channel message.
      // Never edit or pin prior posts; keep their history visible in the channel.
      const result=await this.telegramCall("sendMessage",{
        chat_id:chatId,text,parse_mode:"HTML",disable_web_page_preview:true
      });
      if(!result.ok)throw Object.assign(new Error(result.description||"Telegram sendMessage failed"),{telegram:result});
      if(!result.result?.message_id)
        throw Object.assign(new Error("Telegram send succeeded without message_id"),{telegram:result});
      state.messageId=Number(result.result.message_id);
      state.text=text;state.lastSentAt=now;state.retryAt=0;this.stateDirty=true;this.telegramDirty=false;
      this.forceStateSave=true;
      return {ok:true,method:"sendMessage",messageId:state.messageId,telegram:result};
    }catch(error){
      const telegram=error?.telegram||null;
      const retryAfter=Number(telegram?.parameters?.retry_after||0);
      state.retryAt=now+Math.max(10,retryAfter)*1000;this.stateDirty=true;
      const rawError=error instanceof Error?error.message:String(error),errorCode=Number(telegram?.error_code||0)||null;
      const detail={error:errorCode?"Telegram API "+errorCode+": "+rawError:rawError,errorCode,retryAfter:retryAfter||null};
      console.error("LIRTAK_TELEGRAM_MARKET_ERROR",JSON.stringify(detail));
      return {ok:false,...detail,telegram,retryAt:state.retryAt};
    }
  }
  async ensureBybitStream(){
    const now=Date.now(),socket=this.bybitSocket;
    if(socket&&(socket.readyState===WebSocket.OPEN||socket.readyState===WebSocket.CONNECTING)){
      if(socket.readyState===WebSocket.OPEN&&now-this.lastBybitMessageAt>60000){
        try{socket.close(4000,"Bybit connection inactive");}catch{}
        this.bybitSocket=null;
      }else return;
    }
    if(now<this.bybitRetryAt)return;
    try{
      const next=new WebSocket("wss://stream.bybit.com/v5/public/spot");
      this.bybitSocket=next;
      next.addEventListener("open",()=>{this.bybitRetryMs=POLL_MS;this.lastBybitMessageAt=Date.now();this.lastBybitPingAt=Date.now();next.send(JSON.stringify({op:"subscribe",args:["tickers.BTCUSDT"]}));});
      next.addEventListener("message",event=>{
        this.lastBybitMessageAt=Date.now();
        this.ctx.waitUntil(this.handleBybitMessage(event.data).catch(error=>
          console.error("LIRTAK_BYBIT_MESSAGE_ERROR",String(error))));
      });
      next.addEventListener("close",()=>{
        if(this.bybitSocket===next)this.bybitSocket=null;
        this.bybitRetryAt=Date.now()+this.bybitRetryMs;
        this.bybitRetryMs=Math.min(30000,this.bybitRetryMs*2);
      });
      next.addEventListener("error",()=>{try{next.close();}catch{}});
    }catch(error){
      this.bybitSocket=null;this.bybitRetryAt=now+this.bybitRetryMs;
      this.bybitRetryMs=Math.min(30000,this.bybitRetryMs*2);
      console.error("LIRTAK_BYBIT_CONNECT_ERROR",String(error));
    }
  }
  async handleBybitMessage(data){
    const raw=typeof data==="string"?data:data instanceof ArrayBuffer?new TextDecoder().decode(data):String(data);
    const payload=JSON.parse(raw);
    if(payload?.op==="pong"||payload?.success===true)return;
    const quote=normalizeBybitTicker(payload);if(!quote)return;
    await this.loadQuoteCache();
    const instrumentId="btc-usd",previous=this.latestQuotes.get(instrumentId);
    if(!isPlausibleQuoteMove(previous?.midMicro,quote.midMicro)){console.warn("LIRTAK_MARKET_OUTLIER_REJECTED",instrumentId,quote.midMicro,previous?.midMicro);return;}
    const different=!previous||previous.bidMicro!==quote.bidMicro||previous.askMicro!==quote.askMicro||previous.midMicro!==quote.midMicro;
    this.latestQuotes.set(instrumentId,quote);
    await this.persistQuote(instrumentId,quote,Date.now());
    if(different){this.broadcast({instrumentId,...quote});this.telegramDirty=true;this.stateDirty=true;}
    if(this.stateDirty)this.feedState.quotes=Object.fromEntries(this.latestQuotes);
  }
  async refreshBybitRest(){
    await this.loadQuoteCache();
    const requestAt=Date.now();
    if(requestAt-this.lastBybitRestAt<5000){
      const cached=this.latestQuotes.get("btc-usd");
      if(cached)this.broadcast({instrumentId:"btc-usd",...cached});
      return {ok:true,instrumentId:"btc-usd",source:cached?.source||"bybit_spot_btcusdt",
        priceMicro:cached?.midMicro||null,bidPriceMicro:cached?.bidMicro||null,askPriceMicro:cached?.askMicro||null,providerTimestamp:cached?.providerTimestamp||null,skipped:"rest-throttled"};
    }
    this.lastBybitRestAt=requestAt;
    const response=await fetch("https://api.bybit.com/v5/market/tickers?category=spot&symbol=BTCUSDT",{
      headers:{accept:"application/json"},signal:AbortSignal.timeout(10000)
    });
    if(!response.ok)throw new Error("Bybit REST HTTP "+response.status);
    const payload=await response.json();
    if(Number(payload?.retCode)!==0)throw new Error("Bybit REST error "+String(payload?.retCode)+": "+String(payload?.retMsg||"unknown"));
    const row=Array.isArray(payload?.result?.list)?payload.result.list[0]:null;
    const quote=normalizeBybitTicker({ts:payload.time,topic:"tickers.BTCUSDT",data:row});
    if(!quote)throw new Error("Bybit REST returned an invalid or stale BTCUSDT quote");
    const instrumentId="btc-usd",previous=this.latestQuotes.get(instrumentId);
    if(!isPlausibleQuoteMove(previous?.midMicro,quote.midMicro))
      throw new Error("Bybit REST BTC quote rejected by market-move safety guard");
    const different=!previous||previous.bidMicro!==quote.bidMicro||previous.askMicro!==quote.askMicro||previous.midMicro!==quote.midMicro;
    this.latestQuotes.set(instrumentId,quote);
    this.feedState.quotes=Object.fromEntries(this.latestQuotes);
    await this.persistQuote(instrumentId,quote,Date.now());
    this.stateDirty=true;
    // Broadcast every successful REST refresh, even when the numeric price is unchanged,
    // so clients can refresh quote freshness and status while the WebSocket is quiet.
    this.broadcast({instrumentId,...quote});
    if(different)this.telegramDirty=true;
    return {ok:true,instrumentId,source:quote.source,priceMicro:quote.midMicro,bidPriceMicro:quote.bidMicro,askPriceMicro:quote.askMicro,providerTimestamp:quote.providerTimestamp,changed:different};
  }
  async cronRefreshAndFlush(){
    // BTC provider failures must never prevent independent Telegram delivery.
    let refresh={ok:false,error:"Bybit refresh not completed"};
    try{
      refresh=await this.refreshBybitRest();
    }catch(error){
      refresh={ok:false,error:error instanceof Error?error.message:String(error)};
      console.error("LIRTAK_BYBIT_CRON_REFRESH_ERROR",refresh.error);
    }
    // Publish from the latest available cached quotes even when BTC refresh fails.
    let telegram;
    try{
      telegram=await this.flushTelegram(false);
    }catch(error){
      telegram={ok:false,error:error instanceof Error?error.message:String(error)};
      console.error("LIRTAK_TELEGRAM_CRON_FLUSH_ERROR",telegram.error);
    }
    if(this.stateDirty&&this.feedState){
      this.feedState.savedAt=Date.now();
      await this.ctx.storage.put("marketFeedState",this.feedState);
      this.lastStateSavedAt=this.feedState.savedAt;this.stateDirty=false;this.forceStateSave=false;
    }
    return {ok:telegram?.ok===true,refresh,telegram};
  }
  async pollProvider(){
    if(this.pollInFlight)return;this.pollInFlight=true;
    try{
      await this.loadQuoteCache();
      const url=new URL(PROVIDER_URL);for(const symbol of SYMBOLS)url.searchParams.append("symbols",symbol);
      const response=await fetch(url,{headers:{accept:"application/json"},signal:AbortSignal.timeout(10000)});
      if(!response.ok){
        const retryAfter=Number(response.headers.get("retry-after")||0);
        this.pollDelayMs=response.status===429?Math.max(POLL_MS,retryAfter*1000):Math.min(30000,Math.max(POLL_MS,this.pollDelayMs*2));
        throw new Error("Biquote HTTP "+response.status);
      }
      const ticks=normalizeTicks(await response.json()),bySymbol=new Map(ticks.map(t=>[String(t.symbol||"").toUpperCase(),t]));
      const now=Date.now();let changed=false;
      for(const symbol of SYMBOLS){
        const instrument=INSTRUMENTS[symbol],quote=validTick(bySymbol.get(symbol),now);if(!quote)continue;
        const previous=this.latestQuotes.get(instrument.id);
        if(!isPlausibleQuoteMove(previous?.midMicro,quote.midMicro)){console.warn("LIRTAK_MARKET_OUTLIER_REJECTED",instrument.id,quote.midMicro,previous?.midMicro);continue;}
        const different=!previous||previous.bidMicro!==quote.bidMicro||previous.askMicro!==quote.askMicro||previous.midMicro!==quote.midMicro;
        this.latestQuotes.set(instrument.id,quote);
        await this.persistQuote(instrument.id,quote,now);
        if(different){this.broadcast({instrumentId:instrument.id,...quote});changed=true;this.stateDirty=true;}
      }
      if(changed)this.telegramDirty=true;
      if(this.stateDirty)this.feedState.quotes=Object.fromEntries(this.latestQuotes);
      if(now-this.lastHealthLogAt>=60000){
        const health=Object.fromEntries([...this.latestQuotes].map(([id,q])=>[id,{source:q.source,updatedAt:q.providerTimestamp,ageMs:Math.max(0,Date.now()-Date.parse(q.providerTimestamp))}]));
        console.log("LIRTAK_MARKET_FEED_HEALTH",JSON.stringify(health));this.lastHealthLogAt=now;
      }
      this.pollDelayMs=POLL_MS;
    }finally{this.pollInFlight=false;}
  }
  broadcastQuoteStatus(){
    const now=Date.now();
    for(const [instrumentId,quote] of this.latestQuotes){
      const updatedAt=Date.parse(quote.providerTimestamp),ageMs=Number.isFinite(updatedAt)?Math.max(0,now-updatedAt):Number.POSITIVE_INFINITY;
      const stale=ageMs>15000;
      if(this.quoteStaleState.get(instrumentId)===stale)continue;
      this.quoteStaleState.set(instrumentId,stale);
      const message=JSON.stringify({type:"market_status",instrumentId,stale,ageMs,source:quote.source,updatedAt:quote.providerTimestamp});
      for(const socket of this.ctx.getWebSockets())try{if(socket.readyState===WebSocket.OPEN)socket.send(message);}catch{}
    }
  }
  async alarm(){
    const now=Date.now(),active=this.activeSubscriberCount()>0;
    try{
      if(active){
        await this.ensureBybitStream();
        const socket=this.bybitSocket;
        if(socket?.readyState===WebSocket.OPEN&&now-this.lastBybitPingAt>=20000){
          socket.send(JSON.stringify({op:"ping"}));this.lastBybitPingAt=now;
        }
        this.pollDelayMs=POLL_MS;
      }else{this.closeBybitStream();this.pollDelayMs=IDLE_POLL_MS;}
    }catch(error){console.error("LIRTAK_MARKET_FEED_SETUP_ERROR",error instanceof Error?error.message:String(error));}
    if(now>=this.nextProviderPollAt){
      try{
        await this.pollProvider();
        this.nextProviderPollAt=Date.now()+(active?POLL_MS:IDLE_POLL_MS);
      }catch(error){
        console.error("LIRTAK_MARKET_PROVIDER_POLL_ERROR",error instanceof Error?error.message:String(error));
        const backoff=Math.max(active?POLL_MS:IDLE_POLL_MS,Number(this.pollDelayMs||POLL_MS));
        this.nextProviderPollAt=Date.now()+Math.min(60000,backoff);
      }
    }
    try{await this.flushTelegram();}
    catch(error){console.error("LIRTAK_TELEGRAM_FLUSH_UNHANDLED",error instanceof Error?error.message:String(error));}
    finally{
      this.broadcastQuoteStatus();
      if(this.stateDirty&&this.feedState&&(this.forceStateSave||Date.now()-this.lastStateSavedAt>=PERSIST_MS)){
        try{
          this.feedState.savedAt=Date.now();
          await this.ctx.storage.put("marketFeedState",this.feedState);
          this.lastStateSavedAt=this.feedState.savedAt;this.stateDirty=false;this.forceStateSave=false;
        }catch(error){console.error("LIRTAK_MARKET_STATE_SAVE_ERROR",String(error));}
      }
      // Keep Telegram delivery checks independent from provider retry/backoff.
      // A provider 429 may defer the next poll, but must not defer Telegram flushing.
      const providerDelay=Math.max(0,this.nextProviderPollAt-Date.now());
      const nextDelay=Math.max(1000,Math.min(providerDelay|| (active?POLL_MS:IDLE_POLL_MS),TELEGRAM_SEND_CHECK_MS));
      await this.ctx.storage.setAlarm(Date.now()+nextDelay);
    }
  }
  async fetch(request){
    const url=new URL(request.url);
    if(url.pathname==="/start-feed"&&request.method==="POST"){await this.ensureFeed();return Response.json({ok:true,nextPollMs:POLL_MS});}
    if(url.pathname==="/telegram-test"&&request.method==="POST"){
      await this.loadQuoteCache();
      const result=await this.flushTelegram(true,true);
      return Response.json(result,{status:result.ok?200:502});
    }
    if(url.pathname==="/refresh-btc"&&request.method==="POST"){
      try{
        const result=await this.refreshBybitRest();
        if(this.stateDirty&&this.feedState){
          this.feedState.savedAt=Date.now();
          await this.ctx.storage.put("marketFeedState",this.feedState);
          this.lastStateSavedAt=this.feedState.savedAt;this.stateDirty=false;this.forceStateSave=false;
        }
        return Response.json(result);
      }catch(error){
        const detail=error instanceof Error?error.message:String(error);
        console.error("LIRTAK_BYBIT_REST_FALLBACK_ERROR",detail);
        return Response.json({ok:false,error:detail},{status:502});
      }
    }
    // Minute Cron: refresh BTC directly from Bybit REST before publishing Telegram.
    if(url.pathname==="/cron-refresh"&&request.method==="POST"){
      try{
        const result=await this.cronRefreshAndFlush();
        return Response.json(result,{status:result.ok?200:502});
      }catch(error){
        const detail=error instanceof Error?error.message:String(error);
        console.error("LIRTAK_BYBIT_CRON_REFRESH_ERROR",detail);
        return Response.json({ok:false,error:detail},{status:502});
      }
    }
    // Minute-cron fallback: Telegram delivery must not depend only on DO alarm cadence.
    if(url.pathname==="/telegram-flush"&&request.method==="POST"){
      await this.loadQuoteCache();
      const result=await this.flushTelegram(false);
      return Response.json(result,{status:result.ok?200:502});
    }
    if(request.method==="GET"&&request.headers.get("Upgrade")?.toLowerCase()==="websocket"){
      this.quoteStaleState.clear();
      await this.ensureFeed();const pair=new WebSocketPair(),[client,server]=Object.values(pair);
      this.ctx.acceptWebSocket(server);return new Response(null,{status:101,webSocket:client});
    }
    if(url.pathname==="/publish"&&request.method==="POST"){
      let update;try{update=await request.json();}catch{return new Response("Invalid JSON",{status:400});}
      const instrumentId=String(update?.instrumentId||""),priceMicro=Number(update?.priceMicro),updatedAt=String(update?.updatedAt||"");
      if(!instrumentId||instrumentId.length>80||!Number.isSafeInteger(priceMicro)||priceMicro<=0||!Number.isFinite(Date.parse(updatedAt)))
        return new Response("Invalid market update",{status:400});
      this.broadcast({instrumentId,midMicro:priceMicro,providerTimestamp:updatedAt,
        bidMicro:Number(marketQuote(priceMicro,"bid")),askMicro:Number(marketQuote(priceMicro,"ask"))});
      return Response.json({ok:true});
    }
    return new Response("Not found",{status:404});
  }
  webSocketMessage(socket,message){if(message==="ping")socket.send("pong");else socket.close(1008,"Unsupported message");}
  webSocketClose(socket,code,reason){
    if(code!==1006&&code>=1000&&code<5000&&![1004,1005,1015].includes(code))try{socket.close(code,reason);}catch{}
    if(this.activeSubscriberCount()===0){this.closeBybitStream();this.ctx.waitUntil(this.ctx.storage.setAlarm(Date.now()+IDLE_POLL_MS));}
  }
  webSocketError(socket){try{socket.close(1011,"WebSocket error");}catch{}if(this.activeSubscriberCount()===0){this.closeBybitStream();this.ctx.waitUntil(this.ctx.storage.setAlarm(Date.now()+IDLE_POLL_MS));}}
}
