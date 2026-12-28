import legacy from "./index.js";
import { handleLiveMarketRequest, collectLirtakHedgeHoldingFees } from "./lirtak-live.js";
import { handleLirtakTreasuryStatus } from "./lirtak-treasury-status.js";
import { handleLirtakLiveEngine } from "./lirtak-live-engine.js";
import { handleLirtakVirtualCapital } from "./lirtak-virtual-capital.js";

export { MarketStream } from "./market-stream.js";

let lirtakLogoBytesPromise;
const LIRTAK_LOGO_SOURCE = "/assets/lirtak-logo.png.base64";

async function serveLirtakLogo(request, env) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  if (!env.ASSETS) return new Response("Image asset unavailable", { status: 503 });
  try {
    if (!lirtakLogoBytesPromise) {
      lirtakLogoBytesPromise = (async () => {
        const sourceUrl = new URL(LIRTAK_LOGO_SOURCE, request.url);
        const source = await env.ASSETS.fetch(new Request(sourceUrl, { method: "GET" }));
        if (!source.ok) throw new Error("LIRTAK logo source asset not found");
        const encoded = (await source.text()).trim();
        const binary = atob(encoded);
        const bytes = new Uint8Array(binary.length);
        for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
        return bytes;
      })();
    }
    const bytes = await lirtakLogoBytesPromise;
    return new Response(request.method === "HEAD" ? null : bytes, {
      status: 200,
      headers: {
        "content-type": "image/png",
        "content-length": String(bytes.byteLength),
        "cache-control": "public, max-age=3600, s-maxage=86400",
        "x-content-type-options": "nosniff"
      }
    });
  } catch (error) {
    lirtakLogoBytesPromise = null;
    console.error("LIRTAK_LOGO_IMAGE_ERROR", error instanceof Error ? error.message : String(error));
    return new Response("Image unavailable", { status: 503, headers: { "cache-control": "no-store" } });
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/og-image.png" || url.pathname === "/favicon.png") {
      return serveLirtakLogo(request, env);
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
