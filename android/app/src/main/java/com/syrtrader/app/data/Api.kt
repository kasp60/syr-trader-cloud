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
import okhttp3.MultipartBody
import okhttp3.RequestBody
import okhttp3.ResponseBody
import retrofit2.Retrofit
import retrofit2.converter.gson.GsonConverterFactory
import retrofit2.http.Body
import retrofit2.http.GET
import retrofit2.http.POST
import retrofit2.http.Multipart
import retrofit2.http.Part
import retrofit2.http.Query
import retrofit2.http.Streaming
import java.nio.ByteBuffer
import java.security.KeyStore
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import com.google.gson.JsonObject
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
        generator.init(KeyGenParameterSpec.Builder(KEYSTORE_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setRandomizedEncryptionRequired(true).build())
        return generator.generateKey()
    }
    fun encrypt(value: String): String {
        val cipher = Cipher.getInstance(TRANSFORMATION); cipher.init(Cipher.ENCRYPT_MODE, key())
        val encrypted = cipher.doFinal(value.toByteArray(Charsets.UTF_8))
        val packed = ByteBuffer.allocate(4 + cipher.iv.size + encrypted.size).putInt(cipher.iv.size).put(cipher.iv).put(encrypted).array()
        return Base64.encodeToString(packed, Base64.NO_WRAP)
    }
    fun decrypt(value: String): String {
        val packed = Base64.decode(value, Base64.NO_WRAP); val buffer = ByteBuffer.wrap(packed)
        val ivSize = buffer.int; require(ivSize in 12..16 && buffer.remaining() > ivSize)
        val iv = ByteArray(ivSize).also(buffer::get); val encrypted = ByteArray(buffer.remaining()).also(buffer::get)
        val cipher = Cipher.getInstance(TRANSFORMATION); cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, iv))
        return String(cipher.doFinal(encrypted), Charsets.UTF_8)
    }
}

class AppCookieJar(context: Context) : CookieJar {
    private val prefs = context.applicationContext.getSharedPreferences(SESSION_PREFS, Context.MODE_PRIVATE)
    private val lock = Any()
    override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) = synchronized(lock) {
        val freshKeys = cookies.map { Triple(it.name, it.domain, it.path) }.toSet()
        val all = loadStored().filter { it.expiresAt > System.currentTimeMillis() && Triple(it.name, it.domain, it.path) !in freshKeys }.toMutableList()
        all.addAll(cookies.filter { it.expiresAt > System.currentTimeMillis() })
        val json = JSONArray()
        all.forEach { c -> json.put(JSONObject().put("name",c.name).put("value",c.value).put("domain",c.domain).put("path",c.path)
            .put("expiresAt",c.expiresAt).put("secure",c.secure).put("httpOnly",c.httpOnly).put("hostOnly",c.hostOnly)) }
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
                val item=json.getJSONObject(i); val b=Cookie.Builder().name(item.getString("name")).value(item.getString("value"))
                    .path(item.optString("path","/")).expiresAt(item.optLong("expiresAt"))
                if(item.optBoolean("hostOnly")) b.hostOnlyDomain(item.getString("domain")) else b.domain(item.getString("domain"))
                if(item.optBoolean("secure")) b.secure(); if(item.optBoolean("httpOnly")) b.httpOnly(); b.build()
            }
        } catch (_: Exception) { prefs.edit().remove(SESSION_KEY).apply(); emptyList() }
    }
}

private class ApiHeadersInterceptor : Interceptor {
    override fun intercept(chain: Interceptor.Chain): OkHttpResponse {
        val origin = API_BASE_URL.trimEnd('/')
        val request = chain.request().newBuilder().header("Accept","application/json")
            .header("Origin",origin).header("Referer","$origin/").build()
        return chain.proceed(request)
    }
}

object ApiClient {
    @Volatile private var service: LirtakApi? = null
    fun api(context: Context): LirtakApi = service ?: synchronized(this) {
        service ?: Retrofit.Builder().baseUrl(API_BASE_URL)
            .client(OkHttpClient.Builder().cookieJar(AppCookieJar(context.applicationContext)).addInterceptor(ApiHeadersInterceptor())
                .connectTimeout(15,TimeUnit.SECONDS).readTimeout(30,TimeUnit.SECONDS).writeTimeout(30,TimeUnit.SECONDS).build())
            .addConverterFactory(GsonConverterFactory.create()).build().create(LirtakApi::class.java).also { service=it }
    }
    fun clearSession(context: Context) { AppCookieJar(context.applicationContext).clear() }
}

interface LirtakApi {
    @POST("api/auth/login") suspend fun login(@Body body: LoginBody): retrofit2.Response<LoginResponse>
    @POST("api/auth/register") suspend fun register(@Body body: RegisterBody): retrofit2.Response<LoginResponse>
    @GET("api/auth/me") suspend fun me(): retrofit2.Response<AccountResponse>
    @POST("api/auth/logout") suspend fun logout(@Body body: EmptyBody = EmptyBody()): retrofit2.Response<BasicResponse>

    @GET("api/lirtak/market") suspend fun liveMarket(): retrofit2.Response<LiveMarketResponse>
    @GET("api/lirtak/positions") suspend fun positions(): retrofit2.Response<PositionsResponse>
    @GET("api/lirtak/history") suspend fun liveHistory(@Query("instrumentId") instrumentId: String): retrofit2.Response<LiveHistoryResponse>
    @POST("api/lirtak/order") suspend fun openTrade(@Body body: JsonObject): retrofit2.Response<TradeActionResponse>
    @POST("api/lirtak/close") suspend fun closeTrade(@Body body: JsonObject): retrofit2.Response<TradeActionResponse>

    @GET("api/wallet/ledger") suspend fun ledger(): retrofit2.Response<LedgerResponse>
    @GET("api/wallet/member-code") suspend fun memberCode(): retrofit2.Response<MemberCodeResponse>
    @GET("api/wallet/member") suspend fun lookupMember(@Query("code") code: String): retrofit2.Response<MemberLookupResponse>
    @POST("api/wallet/transfer") suspend fun transfer(@Body body: JsonObject): retrofit2.Response<WalletActionResponse>
    @POST("api/wallet/exchange") suspend fun exchange(@Body body: JsonObject): retrofit2.Response<WalletActionResponse>
    @POST("api/wallet/withdrawal") suspend fun withdrawal(@Body body: JsonObject): retrofit2.Response<WalletActionResponse>
    @Multipart @POST("api/wallet/deposit") suspend fun deposit(@Part("amount") amount: RequestBody, @Part proof: MultipartBody.Part): retrofit2.Response<WalletActionResponse>
    @Multipart @POST("api/kyc/submit") suspend fun submitKyc(@Part front: MultipartBody.Part, @Part back: MultipartBody.Part): retrofit2.Response<KycActionResponse>
    @GET("api/kyc/status") suspend fun kycStatus(): retrofit2.Response<KycStatusResponse>

    @GET("api/admin/kyc-requests") suspend fun adminKycRequests(): retrofit2.Response<AdminKycRequestsResponse>
    @GET("api/admin/kyc-image") @Streaming suspend fun adminKycImage(@Query("id") id: String, @Query("side") side: String): retrofit2.Response<ResponseBody>
    @POST("api/admin/kyc-review") suspend fun reviewKyc(@Body body: JsonObject): retrofit2.Response<KycActionResponse>
    @GET("api/admin/users") suspend fun adminUsers(): retrofit2.Response<AdminUsersResponse>
    @POST("api/admin/user-status") suspend fun updateUserStatus(@Body body: JsonObject): retrofit2.Response<AdminActionResponse>
    @GET("api/admin/finance-requests") suspend fun adminFinanceRequests(): retrofit2.Response<AdminFinanceRequestsResponse>
    @GET("api/admin/deposit-proof") @Streaming suspend fun adminDepositProof(@Query("id") id: String): retrofit2.Response<ResponseBody>
    @POST("api/admin/deposit-review") suspend fun reviewDeposit(@Body body: JsonObject): retrofit2.Response<AdminActionResponse>
    @POST("api/admin/withdrawal-review") suspend fun reviewWithdrawal(@Body body: JsonObject): retrofit2.Response<AdminActionResponse>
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
data class LiveMarketResponse(val ok: Boolean = false, val error: String? = null, val quotes: List<LiveQuote> = emptyList(), val account: LiveAccount? = null)
data class LiveAccount(val balanceCents: Long = 0L)
data class LiveQuote(val id: String = "", val symbol: String = "", val name: String = "", val bidMicro: Long = 0L, val askMicro: Long = 0L, val midMicro: Long = 0L, val providerTimestamp: String? = null, val stale: Int = 0, val source: String? = null)
data class PositionsResponse(val ok: Boolean = false, val error: String? = null, val open: List<LivePosition> = emptyList(), val history: List<LiveClosedPosition> = emptyList(), val account: LiveAccount? = null)
data class LivePosition(val id: String = "", val instrumentId: String = "", val direction: String = "", val marginCents: Long = 0L, val leverage: Int = 1, val quantityMicro: Long = 0L, val entryPriceMicro: Long = 0L, val currentPriceMicro: Long = 0L, val pnlCents: Long = 0L, val symbol: String = "", val name: String = "", val openFeeCents: Long = 0L, val hedgeFeeCents: Long = 0L)
data class LiveClosedPosition(val id: String = "", val direction: String = "", val marginCents: Long = 0L, val leverage: Int = 1, val entryPriceMicro: Long = 0L, val exitPriceMicro: Long = 0L, val pnlCents: Long = 0L, val symbol: String = "", val openedAt: String? = null, val closedAt: String? = null)
data class LiveHistoryResponse(val ok: Boolean = false, val history: List<LiveHistoryPoint> = emptyList())
data class LiveHistoryPoint(val midMicro: Long = 0L, val timestamp: String? = null)
data class TradeActionResponse(val ok: Boolean = false, val error: String? = null, val tradeId: String? = null, val exitPriceMicro: Long = 0L, val pnlCents: Long = 0L, val creditedCents: Long = 0L)
data class WalletActionResponse(val ok: Boolean = false, val error: String? = null, val requestId: String? = null, val transferId: String? = null, val recipientName: String? = null, val memberCode: String? = null, val sourceMinor: Long = 0L, val targetMinor: Long = 0L)
data class MemberCodeResponse(val ok: Boolean = false, val memberCode: String? = null, val error: String? = null)
data class MemberLookupResponse(val ok: Boolean = false, val displayName: String? = null, val memberCode: String? = null, val error: String? = null)
data class LedgerResponse(val ok: Boolean = false, val entries: List<LedgerEntry> = emptyList())
data class LedgerEntry(val id: String = "", val type: String = "", val entryType: String = "", val amountMinor: Long = 0L, val symbol: String = "", val note: String? = null, val createdAt: String? = null)

data class KycActionResponse(val ok: Boolean = false, val error: String? = null, val message: String? = null, val status: String? = null, val imagesDeleted: Boolean = false)
data class KycStatusResponse(val ok: Boolean = false, val request: KycRequestData? = null, val error: String? = null)
data class KycRequestData(val status: String = "", val createdAt: String? = null, val reviewedAt: String? = null, val rejectionReason: String? = null)
data class AdminKycRequestsResponse(val ok: Boolean = false, val requests: List<AdminKycRequest> = emptyList(), val error: String? = null)
data class AdminKycRequest(val id: String = "", val createdAt: String? = null, val displayName: String? = null, val email: String? = null)
data class AdminUsersResponse(val ok: Boolean = false, val users: List<AdminUser> = emptyList(), val error: String? = null)
data class AdminUser(val id: String = "", val email: String = "", val displayName: String? = null, val role: String = "user", val status: String = "active", val createdAt: String? = null, val memberCode: String? = null)
data class AdminActionResponse(val ok: Boolean = false, val error: String? = null, val userId: String? = null, val status: String? = null)
data class AdminFinanceRequestsResponse(val ok: Boolean = false, val deposits: List<AdminDepositRequest> = emptyList(), val withdrawals: List<AdminWithdrawalRequest> = emptyList(), val error: String? = null)
data class AdminDepositRequest(val id: String = "", val amount: Long = 0L, val assetSymbol: String = "USD", val status: String = "pending", val createdAt: String? = null, val displayName: String? = null, val email: String? = null, val memberCode: String? = null, val proofMime: String? = null)
data class AdminWithdrawalRequest(val id: String = "", val amount: Long = 0L, val status: String = "pending", val payoutDetails: String? = null, val createdAt: String? = null, val displayName: String? = null, val email: String? = null, val memberCode: String? = null)
