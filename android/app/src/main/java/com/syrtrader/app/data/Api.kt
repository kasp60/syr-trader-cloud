package com.syrtrader.app.data

import android.content.Context
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Response as OkHttpResponse
import retrofit2.Retrofit
import retrofit2.converter.gson.GsonConverterFactory
import retrofit2.http.Body
import retrofit2.http.GET
import retrofit2.http.POST
import java.util.concurrent.TimeUnit
import org.json.JSONArray
import org.json.JSONObject

const val API_BASE_URL = "https://syr-trader-cloud.syrtrader.workers.dev/"

class AppCookieJar(context: Context) : CookieJar {
    private val prefs = context.getSharedPreferences("lirtak_session", Context.MODE_PRIVATE)
    private val lock = Any()

    override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) = synchronized(lock) {
        val all = loadStored().filter { it.expiresAt > System.currentTimeMillis() && !cookies.any { fresh -> fresh.name == it.name && fresh.domain == it.domain } }.toMutableList()
        all.addAll(cookies)
        val json = JSONArray()
        all.forEach { cookie ->
            json.put(JSONObject().put("name", cookie.name).put("value", cookie.value)
                .put("domain", cookie.domain).put("path", cookie.path)
                .put("expiresAt", cookie.expiresAt).put("secure", cookie.secure)
                .put("httpOnly", cookie.httpOnly).put("hostOnly", cookie.hostOnly))
        }
        prefs.edit().putString("cookies", json.toString()).apply()
    }

    override fun loadForRequest(url: HttpUrl): List<Cookie> = synchronized(lock) {
        loadStored().filter { it.expiresAt > System.currentTimeMillis() && it.matches(url) }
    }

    fun clear() = synchronized(lock) { prefs.edit().remove("cookies").apply() }

    private fun loadStored(): List<Cookie> {
        val raw = prefs.getString("cookies", null) ?: return emptyList()
        return try {
            val json = JSONArray(raw)
            (0 until json.length()).mapNotNull { i ->
                val item = json.getJSONObject(i)
                val builder = Cookie.Builder().name(item.getString("name")).value(item.getString("value"))
                    .path(item.optString("path", "/")).expiresAt(item.optLong("expiresAt"))
                if (item.optBoolean("hostOnly")) builder.hostOnlyDomain(item.getString("domain"))
                else builder.domain(item.getString("domain"))
                if (item.optBoolean("secure")) builder.secure()
                if (item.optBoolean("httpOnly")) builder.httpOnly()
                builder.build()
            }
        } catch (_: Exception) { emptyList() }
    }
}

private class SameOriginInterceptor : Interceptor {
    override fun intercept(chain: Interceptor.Chain): OkHttpResponse {
        val request = chain.request().newBuilder()
            .header("Origin", API_BASE_URL.trimEnd('/'))
            .header("Referer", API_BASE_URL)
            .header("Accept", "application/json")
            .build()
        return chain.proceed(request)
    }
}

object ApiClient {
    @Volatile private var service: LirtakApi? = null

    fun api(context: Context): LirtakApi = service ?: synchronized(this) {
        service ?: Retrofit.Builder()
            .baseUrl(API_BASE_URL)
            .client(OkHttpClient.Builder()
                .cookieJar(AppCookieJar(context.applicationContext))
                .addInterceptor(SameOriginInterceptor())
                .connectTimeout(15, TimeUnit.SECONDS)
                .readTimeout(20, TimeUnit.SECONDS)
                .writeTimeout(20, TimeUnit.SECONDS)
                .build())
            .addConverterFactory(GsonConverterFactory.create())
            .build()
            .create(LirtakApi::class.java)
            .also { service = it }
    }

    fun clearSession(context: Context) { AppCookieJar(context.applicationContext).clear() }
}

interface LirtakApi {
    @POST("api/auth/login") suspend fun login(@Body body: LoginBody): retrofit2.Response<LoginResponse>
    @POST("api/auth/register") suspend fun register(@Body body: RegisterBody): retrofit2.Response<LoginResponse>
    @GET("api/auth/me") suspend fun me(): retrofit2.Response<AccountResponse>
    @POST("api/auth/logout") suspend fun logout(@Body body: EmptyBody = EmptyBody()): retrofit2.Response<BasicResponse>
    @GET("api/market/board") suspend fun marketBoard(): retrofit2.Response<MarketBoardResponse>
    @GET("api/market/chart") suspend fun marketChart(): retrofit2.Response<MarketChartResponse>
    @GET("api/wallet/ledger") suspend fun ledger(): retrofit2.Response<LedgerResponse>
}

data class EmptyBody(val empty: String = "")
data class LoginBody(val email: String, val password: String)
data class RegisterBody(val email: String, val password: String, val displayName: String)
data class LoginResponse(val ok: Boolean = false, val error: String? = null)
data class BasicResponse(val ok: Boolean = false, val error: String? = null)
data class AccountResponse(val ok: Boolean = false, val error: String? = null, val user: UserData? = null, val wallets: List<WalletData> = emptyList(), val exchangeRate: ExchangeRate? = null, val memberCode: String? = null)
data class UserData(val id: String = "", val email: String = "", val displayName: String = "", val role: String = "user")
data class WalletData(val symbol: String = "", val assetName: String = "", val balanceMinor: Long = 0L)
data class ExchangeRate(val rate: Double = 0.0, val updatedAt: String? = null)
data class MarketBoardResponse(val ok: Boolean = false, val error: String? = null, val market: List<MarketInstrument> = emptyList(), val openTrades: List<OpenTrade> = emptyList(), val closedTrades: List<ClosedTrade> = emptyList(), val unrealizedPnl: PnlSummary? = null)
data class MarketInstrument(val id: String = "", val symbol: String = "", val name: String = "", val priceMicro: Long = 0L, val updatedAt: String? = null)
data class OpenTrade(val id: String = "", val direction: String = "", val quantityMicro: Long = 0L, val entryPriceMicro: Long = 0L, val currentPriceMicro: Long = 0L, val leverage: Int = 1, val marginCents: Long = 0L, val marginAssetSymbol: String = "USD", val liquidationPriceMicro: Long = 0L)
data class ClosedTrade(val id: String = "", val direction: String = "", val pnlCents: Long = 0L, val status: String = "", val openedAt: String? = null, val closedAt: String? = null)
data class PnlSummary(val USD: Long = 0L, val SYP: Long = 0L)
data class MarketChartResponse(val ok: Boolean = false, val points: List<ChartPoint> = emptyList())
data class ChartPoint(val priceMicro: Long = 0L, val createdAt: String? = null)
data class LedgerResponse(val ok: Boolean = false, val entries: List<LedgerEntry> = emptyList())
data class LedgerEntry(val id: String = "", val type: String = "", val amountMinor: Long = 0L, val symbol: String = "", val note: String? = null, val createdAt: String? = null)
