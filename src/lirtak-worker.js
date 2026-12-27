import legacy from "./index.js";
import { handleLiveMarketRequest, refreshLiveQuotes } from "./lirtak-live.js";

export { MarketStream } from "./market-stream.js";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/lirtak/")) {
      try { return await handleLiveMarketRequest(request, env, url); }
      catch (error) {
        console.error("LIRTAK_LIVE_API_ERROR", error instanceof Error ? error.message : String(error));
        return new Response(JSON.stringify({ok:false,error:"حدث خطأ داخلي في سوق ليرتك"}),{status:500,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}});
      }
    }
    return legacy.fetch(request, env, ctx);
  },
  async scheduled(controller, env, ctx) {
    if (legacy.scheduled) ctx.waitUntil(Promise.resolve(legacy.scheduled(controller,env,ctx)));
    ctx.waitUntil(refreshLiveQuotes(env).then(stats=>console.log("LIRTAK_LIVE_QUOTES",stats)).catch(error=>console.error("LIRTAK_LIVE_FEED_ERROR",String(error))));
  }
};
