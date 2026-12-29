package com.syrtrader.app.data

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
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
import java.nio.ByteBuffer
import java.security.KeyStore
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.json.JSONArray
import org.json.JSONObject

const val API_BASE_URL = "https://syr-trader-cloud.syrtrader.workers.dev/"
private const val SESSION_PREFS = "lirtak_session"
private const val SESSION_KEY = "cookies"
private const val KEYSTORE_ALIAS = "lirtak_session_key"

private object SessionCipher {
    private const val ANDROID_KEYSTORE = "AndroidKeyStore"
    private const val TRANSFORMATION = "AES/GCM/NoPadding"

    private fun key(): SecretKey {
        val store = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        (store.getKey(KEYSTORE_ALIAS, null) as? SecretKey)?.let { return it }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        generator.init(
            KeyGenParameterSpec.Builder(
                KEYSTORE_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setRandomizedEncryptionRequired(true)
                .build()
        )
        return generator.generateKey()
    }

    fun encrypt(value: String): String {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val encrypted = cipher.doFinal(value.toByteArray(Charsets.UTF_8))
        val packed = ByteBuffer.allocate(4 + cipher.iv.size + encrypted.size)
            .putInt(cipher.iv.size).put(cipher.iv).put(encrypted).array()
        return Base64.encodeToString(packed, Base64.NO_WRAP)
    }

    fun decrypt(value: String): String {
        val packed = Base64.decode(value, Base64.NO_WRAP)
        val buffer = ByteBuffer.wrap(packed)
        val ivSize = buffer.int
        require(ivSize in 12..16 && buffer.remaining() > ivSize)
        val iv = ByteArray(ivSize).also(buffer::get)
        val encrypted = ByteArray(buffer.remaining()).also(buffer::get)
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, iv))
        return String(cipher.doFinal(encrypted), Charsets.UTF_8)
    }
}

class AppCookieJar(context: Context) : CookieJar {
    private val prefs = context.applicationContext.getSharedPreferences(SESSION_PREFS, Context.MODE_PRIVATE)
    private val lock = Any()

    override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) = synchronized(lock) {
        val freshKeys = cookies.map { Triple(it.name, it.domain, it.path) }.toSet()
        val all = loadStored()
            .filter { it.expiresAt > System.currentTimeMillis() && Triple(it.name, it.domain, it.path) !in freshKeys }
            .toMutableList()
        all.addAll(cookies.filter { it.expiresAt > System.currentTimeMillis() })
        val json = JSONArray()
        all.forEach { cookie ->
            json.put(JSONObject()
                .put("name", cookie.name).put("value", cookie.value)
                .put("domain", cookie.domain).put("path", cookie.path)
                .put("expiresAt", cookie.expiresAt).put("secure", cookie.secure)
                .put("httpOnly", cookie.httpOnly).put("hostOnly", cookie.hostOnly))
        }
        if (all.isEmpty()) prefs.edit().remove(SESSION_KEY).apply()
        else prefs.edit().putString(SESSION_KEY, SessionCipher.encrypt(json.toString())).apply()
    }

    override fun loadForRequest(url: HttpUrl): List<Cookie> = synchronized(lock) {
        loadStored().filter { it.expiresAt > System.currentTimeMillis() && it.matches(url) }
    }

    fun clear() = synchronized(lock) { prefs.edit().remove(SESSION_KEY).apply() }

    private fun loadStored(): List<Cookie> {
        val encrypted = prefs.getString(SESSION_KEY, null) ?: return emptyList()
        return try {
            val json = JSONArray(SessionCipher.decrypt(encrypted))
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
        } catch (_: Exception) {
            // A missing/invalid Keystore key must never leave a broken session loop.
            prefs.edit().remove(SESSION_KEY).apply()
            emptyList()
        }
    }
}

private class ApiHeadersInterceptor : Interceptor {
    override fun intercept(chain: Interceptor.Chain): OkHttpResponse {
        val request = chain.request().newBuilder()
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
                .addInterceptor(ApiHeadersInterceptor())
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
data class ExchangeRate(val baseSymbol: String = "", val quoteSymbol: String = "", val rate: Double = 0.0, val updatedAt: String? = null)
data class MarketBoardResponse(val ok: Boolean = false, val error: String? = null, val market: List<MarketInstrument> = emptyList(), val wallets: List<WalletData> = emptyList(), val openTrades: List<OpenTrade> = emptyList(), val closedTrades: List<ClosedTrade> = emptyList(), val unrealizedPnl: PnlSummary? = null)
data class MarketInstrument(val id: String = "", val symbol: String = "", val name: String = "", val quoteSymbol: String = "", val priceMicro: Long = 0L, val updatedAt: String? = null, val botEnabled: Boolean = false)
data class OpenTrade(val id: String = "", val instrumentId: String = "", val direction: String = "", val symbol: String = "", val quantityMicro: Long = 0L, val entryPriceMicro: Long = 0L, val currentPriceMicro: Long = 0L, val midPriceMicro: Long = 0L, val openedAt: String? = null, val leverage: Int = 1, val marginCents: Long = 0L, val marginAssetSymbol: String = "USD", val liquidationPriceMicro: Long = 0L)
data class ClosedTrade(val id: String = "", val direction: String = "", val quantityMicro: Long = 0L, val entryPriceMicro: Long = 0L, val exitPriceMicro: Long = 0L, val leverage: Int = 1, val marginCents: Long = 0L, val marginAssetSymbol: String = "USD", val liquidationPriceMicro: Long = 0L, val pnlCents: Long = 0L, val status: String = "", val openedAt: String? = null, val closedAt: String? = null, val symbol: String = "")
data class PnlSummary(val USD: Long = 0L, val SYP: Long = 0L)
data class MarketChartResponse(val ok: Boolean = false, val points: List<ChartPoint> = emptyList())
data class ChartPoint(val priceMicro: Long = 0L, val createdAt: String? = null, val source: String? = null)
data class LedgerResponse(val ok: Boolean = false, val entries: List<LedgerEntry> = emptyList())
data class LedgerEntry(val id: String = "", val type: String = "", val entryType: String = "", val amountMinor: Long = 0L, val symbol: String = "", val note: String? = null, val createdAt: String? = null)
