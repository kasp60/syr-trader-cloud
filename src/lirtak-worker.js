import legacy from "./index.js";
import { handleLiveMarketRequest, collectLirtakHedgeHoldingFees } from "./lirtak-live.js";
import { handleLirtakTreasuryStatus } from "./lirtak-treasury-status.js";
import { handleLirtakLiveEngine } from "./lirtak-live-engine.js";
import { handleLirtakVirtualCapital } from "./lirtak-virtual-capital.js";

export { MarketStream } from "./market-stream.js";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // Serve the Google Search Console verification token only at its exact URL.
    if (url.pathname === "/googlec4482649f5337033.html") {
      return new Response("google-site-verification: googlec4482649f5337033.html", {
        status: 200,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "public, max-age=3600",
          "x-content-type-options": "nosniff"
        }
      });
    }
    // Make the site root explicitly resolve to the complete LIRTAK homepage.
    if (url.pathname === "/" && env.ASSETS) {
      const homepageUrl = new URL("/index.html", url);
      const homepageRequest = new Request(homepageUrl.toString(), request);
      return env.ASSETS.fetch(homepageRequest);
    }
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
        // Keep implementation and database details in server logs, not public API responses.
        return new Response(JSON.stringify({ok:false,error:"حدث خطأ داخلي، حاول مجدداً"}),{status:500,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff"}});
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
        // Refresh supported market quotes from Biquote on every minute Cron, persist them, then publish Telegram.
        const refreshed=await stub.fetch("https://market-stream.internal/cron-refresh",{method:"POST"});
        const result=await refreshed.json().catch(()=>({ok:false,error:"Invalid Biquote Cron refresh response"}));
        if(!refreshed.ok||!result.ok)console.error("LIRTAK_BIQUOTE_TELEGRAM_CRON_FAILED",result);
        else console.log("LIRTAK_BIQUOTE_TELEGRAM_CRON",result);
      })().catch(error=>console.error("LIRTAK_MARKET_FEED_START_ERROR",String(error))));
    }
    ctx.waitUntil(collectLirtakHedgeHoldingFees(env).then(stats=>console.log("LIRTAK_HEDGE_FEES",stats)).catch(error=>console.error("LIRTAK_HEDGE_FEES_ERROR",String(error))));
  }
};
