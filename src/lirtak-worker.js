import legacy from "./index.js";
import { handleLiveMarketRequest, collectLirtakHedgeHoldingFees } from "./lirtak-live.js";
import { handleLirtakTreasuryStatus } from "./lirtak-treasury-status.js";
import { handleLirtakLiveEngine } from "./lirtak-live-engine.js";
import { handleLirtakVirtualCapital } from "./lirtak-virtual-capital.js";

export { MarketStream } from "./market-stream.js";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/api/lirtak/virtual-capital") {
      try { return await handleLirtakVirtualCapital(request, env, url); }
      catch (error) {
        console.error("LIRTAK_VIRTUAL_CAPITAL_ERROR", error instanceof Error ? error.message : String(error));
        return new Response(JSON.stringify({ok:false,error:"تعذر تحديث رأس المال التشغيلي"}),{status:500,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}});
      }
    }
    if (url.pathname === "/api/lirtak/treasury-status") {
      try {
        return await handleLirtakTreasuryStatus(request, env, url);
      } catch (error) {
        console.error("LIRTAK_TREASURY_STATUS_ERROR", error instanceof Error ? error.message : String(error));
        return new Response(JSON.stringify({ ok: false, error: "تعذر قراءة حالة خزينة ليرتك" }), {
          status: 500,
          headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
        });
      }
    }
    if (url.pathname.startsWith("/api/lirtak/live/")) {
      try { return await handleLirtakLiveEngine(request, env, url); }
      catch (error) {
        console.error("LIRTAK_LIVE_ENGINE_ERROR", error instanceof Error ? error.message : String(error));
        return new Response(JSON.stringify({ok:false,error:"تعذر تنفيذ عملية التداول الداخلي"}),{status:500,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}});
      }
    }
    if (url.pathname.startsWith("/api/lirtak/")) {
      try { return await handleLiveMarketRequest(request, env, url); }
      catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        console.error("LIRTAK_LIVE_API_ERROR", { path: url.pathname, message: detail, stack: error?.stack || null });
        const payload = {ok:false,error:"حدث خطأ داخلي في سوق ليرتك"};
        // Expose the real GET failure to diagnose positions/account refresh errors.
        if (url.pathname === "/api/lirtak/positions" && request.method === "GET") {
          payload.error = detail;
          payload.message = detail;
        }
        // Keep the existing order-route diagnostic.
        if (url.pathname === "/api/lirtak/order") payload.debugError = detail;
        return new Response(JSON.stringify(payload),{status:500,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}});
      }
    }
    return legacy.fetch(request, env, ctx);
  },
  async scheduled(controller, env, ctx) {
    if (legacy.scheduled) ctx.waitUntil(Promise.resolve(legacy.scheduled(controller,env,ctx)));
    if (env.MARKET_STREAM) {
      const id=env.MARKET_STREAM.idFromName("market");
      const stub=env.MARKET_STREAM.get(id);
      ctx.waitUntil((async()=>{
        const started=await stub.fetch("https://market-stream.internal/start-feed",{method:"POST"});
        if(!started.ok)throw new Error("market feed start failed: "+started.status);
        // Independent one-minute fallback in addition to the Durable Object alarm.
        const flushed=await stub.fetch("https://market-stream.internal/telegram-flush",{method:"POST"});
        const result=await flushed.json().catch(()=>({ok:false,error:"Invalid Telegram flush response"}));
        if(!flushed.ok||!result.ok)console.error("LIRTAK_TELEGRAM_CRON_FLUSH_FAILED",result);
        else console.log("LIRTAK_TELEGRAM_CRON_FLUSH",result);
      })().catch(error=>console.error("LIRTAK_MARKET_FEED_START_ERROR",String(error))));
    }
    ctx.waitUntil(collectLirtakHedgeHoldingFees(env).then(stats=>console.log("LIRTAK_HEDGE_FEES",stats)).catch(error=>console.error("LIRTAK_HEDGE_FEES_ERROR",String(error))));
  }
};
