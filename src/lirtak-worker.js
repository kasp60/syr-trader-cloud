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
    if ((url.pathname === "/" || url.pathname === "/index.html") && env.ASSETS) {
      const response = await legacy.fetch(request, env, ctx);
      if (!response.ok || !response.headers.get("content-type")?.includes("text/html")) return response;
      return new HTMLRewriter().on("body", { element(element) {
        element.append('<a href="/markets.html" aria-label="فتح تداول الذهب والفضة والبيتكوين" style="position:fixed;z-index:9999;bottom:calc(18px + env(safe-area-inset-bottom));left:16px;background:linear-gradient(135deg,#d9bd88,#b38b51);color:#15191e;padding:13px 17px;border-radius:999px;font:800 14px system-ui;text-decoration:none;box-shadow:0 8px 28px #0008">أسواق ليرتك · ذهب وفضة وبيتكوين</a>', {html:true});
      }}).transform(response);
    }
    return legacy.fetch(request, env, ctx);
  },
  async scheduled(controller, env, ctx) {
    if (legacy.scheduled) ctx.waitUntil(Promise.resolve(legacy.scheduled(controller,env,ctx)));
    ctx.waitUntil(refreshLiveQuotes(env).then(stats=>console.log("LIRTAK_LIVE_QUOTES",stats)).catch(error=>console.error("LIRTAK_LIVE_FEED_ERROR",String(error))));
  }
};
