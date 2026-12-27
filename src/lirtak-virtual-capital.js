const json=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store","x-content-type-options":"nosniff"}});
const b64url=bytes=>{let s="";for(const b of bytes)s+=String.fromCharCode(b);return btoa(s).replaceAll("=","").replaceAll("+","-").replaceAll("/","_");};
const sha256=async value=>b64url(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value))));
async function adminFor(request,db){
 const cookie=request.headers.get("Cookie")||"";
 const token=cookie.split(";").map(v=>v.trim()).find(v=>v.startsWith("syr_session="))?.slice(12);
 if(!token||token.length>128)return null;
 return db.prepare(`SELECT u.id,u.status,u.role FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>? LIMIT 1`).bind(await sha256(token),new Date().toISOString()).first();
}
export async function handleLirtakVirtualCapital(request,env,url){
 if(url.pathname!=="/api/lirtak/virtual-capital")return null;
 if(!env.DB)return json({ok:false,error:"قاعدة البيانات غير متاحة"},503);
 const user=await adminFor(request,env.DB);
 if(!user||user.status!=="active")return json({ok:false,error:"سجّل الدخول بحساب المدير"},401);
 await env.DB.prepare("INSERT OR IGNORE INTO lirtak_live_settings(setting_key,setting_value) VALUES ('simulated_operating_capital_minor','1000000000000'),('simulated_trading_mode','1')").run();
 if(user.role!=="admin")return json({ok:false,error:"غير مصرح"},403);
 if(request.method==="GET"){
  const rows=await env.DB.prepare("SELECT setting_key,setting_value FROM lirtak_live_settings WHERE setting_key IN ('simulated_operating_capital_minor','simulated_trading_mode','live_trading_enabled')").all();
  const values=new Map((rows.results||[]).map(x=>[x.setting_key,x.setting_value]));
  const minor=Number(values.get("simulated_operating_capital_minor")||0);
  return json({ok:true,mode:"simulated_internal",simulated:true,withdrawable:false,capitalMinor:Number.isSafeInteger(minor)?minor:null,capitalUsd:Number.isSafeInteger(minor)?minor/100:null,liveTradingEnabled:values.get("live_trading_enabled")==="1",notice:"رأس مال تشغيلي للمحاكاة الداخلية فقط، وليس أموالاً ممولة أو قابلة للسحب."});
 }
 if(request.method==="POST"){
  if(request.headers.get("Origin")!==url.origin)return json({ok:false,error:"طلب غير موثوق"},403);
  let body;try{body=await request.json()}catch{return json({ok:false,error:"بيانات غير صحيحة"},400)}
  const usd=Number(body.capitalUsd);
  if(!Number.isFinite(usd)||usd<0||usd>10000000000||!Number.isInteger(usd*100))return json({ok:false,error:"القيمة يجب أن تكون بين صفر و10 مليارات دولار"},400);
  const minor=String(Math.round(usd*100));
  await env.DB.prepare("INSERT INTO lirtak_live_settings(setting_key,setting_value,updated_at) VALUES ('simulated_operating_capital_minor',?,?) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value,updated_at=excluded.updated_at").bind(minor,new Date().toISOString()).run();
  return json({ok:true,mode:"simulated_internal",simulated:true,withdrawable:false,capitalMinor:Number(minor),capitalUsd:Number(minor)/100,liveTradingEnabled:false,notice:"تم تحديث رأس المال التشغيلي فقط؛ لم يتغير رصيد الخزينة أو أرصدة المستخدمين."});
 }
 return json({ok:false,error:"Method not allowed"},405);
}
