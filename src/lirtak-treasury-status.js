const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff"
  }
});

const b64url = bytes => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
};

const sha256 = async value =>
  b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))));

/**
 * Read-only administrator view of LIRTAK's internal market-maker readiness.
 * The operating ceiling is a risk limit, never a funded balance.
 */
export async function handleLirtakTreasuryStatus(request, env, url) {
  if (url.pathname !== "/api/lirtak/treasury-status") return null;
  if (request.method !== "GET") return json({ ok: false, error: "Method not allowed" }, 405);
  if (!env.DB) return json({ ok: false, error: "Database unavailable" }, 503);

  const cookie = request.headers.get("Cookie") || "";
  const token = cookie.split(";").map(v => v.trim())
    .find(v => v.startsWith("syr_session="))?.slice(12);
  if (!token || token.length > 128) return json({ ok: false, error: "سجّل الدخول أولاً" }, 401);

  const user = await env.DB.prepare(`
    SELECT u.id, u.status, u.role
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ? AND s.expires_at > ? LIMIT 1
  `).bind(await sha256(token), new Date().toISOString()).first();

  if (!user || user.status !== "active") return json({ ok: false, error: "سجّل الدخول أولاً" }, 401);
  if (user.role !== "admin") return json({ ok: false, error: "غير مصرح" }, 403);

  const [settings, treasury, exposure, openTrades, verifiedFunding] = await Promise.all([
    env.DB.prepare("SELECT setting_key, setting_value FROM lirtak_live_settings WHERE setting_key IN ('live_trading_enabled','internal_market_maker_limit_minor')").all(),
    env.DB.prepare("SELECT currency, available_minor AS availableMinor, reserved_minor AS reservedMinor FROM lirtak_treasury_accounts WHERE currency='USD' LIMIT 1").first(),
    env.DB.prepare("SELECT COALESCE(SUM(reserved_treasury_minor),0) AS reservedExposureMinor FROM lirtak_live_trades WHERE status='open'").first(),
    env.DB.prepare("SELECT COUNT(*) AS count FROM lirtak_live_trades WHERE status='open'").first(),
    env.DB.prepare("SELECT COALESCE(SUM(amount_minor),0) AS verifiedFundingMinor FROM lirtak_live_funding_events WHERE verification_status='verified'").first()
  ]);

  const values = new Map((settings.results || []).map(row => [row.setting_key, row.setting_value]));
  const enabled = values.get("live_trading_enabled") === "1";
  const limitMinor = Number(values.get("internal_market_maker_limit_minor") || 0);
  const availableMinor = Number(treasury?.availableMinor || 0);
  const reservedMinor = Number(treasury?.reservedMinor || 0);
  const reservedExposureMinor = Number(exposure?.reservedExposureMinor || 0);
  const safeNumbers = [limitMinor, availableMinor, reservedMinor, reservedExposureMinor]
    .every(Number.isSafeInteger);
  const hasVerifiedFunds = safeNumbers && availableMinor > 0;
  const withinLimit = safeNumbers && reservedExposureMinor <= limitMinor;
  const canAcceptLiveOrders = enabled && hasVerifiedFunds && withinLimit;

  return json({
    ok: true,
    mode: "internal_market_maker",
    currency: "USD",
    liveTradingEnabled: enabled,
    operatingLimitMinor: safeNumbers ? limitMinor : null,
    operatingLimitUsd: safeNumbers ? limitMinor / 100 : null,
    treasuryAvailableMinor: safeNumbers ? availableMinor : null,
    treasuryAvailableUsd: safeNumbers ? availableMinor / 100 : null,
    treasuryReservedMinor: safeNumbers ? reservedMinor : null,
    treasuryReservedUsd: safeNumbers ? reservedMinor / 100 : null,
    openTradeCount: Number(openTrades?.count || 0),
    reservedExposureMinor: safeNumbers ? reservedExposureMinor : null,
    verifiedFundingMinor: Number(verifiedFunding?.verifiedFundingMinor || 0),
    hasVerifiedFunds,
    withinOperatingLimit: withinLimit,
    canAcceptLiveOrders,
    reasons: [
      ...(!enabled ? ["التداول الحقيقي متوقف"] : []),
      ...(!hasVerifiedFunds ? ["لا يوجد رصيد خزينة ممول ومتاح"] : []),
      ...(!withinLimit ? ["التعرض يتجاوز سقف التشغيل"] : [])
    ]
  });
}
