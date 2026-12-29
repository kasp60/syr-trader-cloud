package com.syrtrader.app

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import androidx.core.content.FileProvider
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.foundation.Image
import androidx.compose.ui.layout.ContentScale
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.AccountCircle
import androidx.compose.material.icons.filled.CandlestickChart
import androidx.compose.material.icons.filled.HeadsetMic
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.Logout
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Security
import androidx.compose.material.icons.filled.Wallet
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.google.gson.JsonObject
import com.syrtrader.app.data.*
import kotlinx.coroutines.launch
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.MultipartBody
import okhttp3.RequestBody.Companion.toRequestBody
import java.math.BigDecimal
import java.math.RoundingMode
import java.text.DecimalFormat
import java.util.UUID

private val Navy = Color(0xFF080F1C)
private val Panel = Color(0xFF142230)
private val Panel2 = Color(0xFF1D2C3B)
private val Gold = Color(0xFFC9A96E)
private val Green = Color(0xFF25C990)
private val Red = Color(0xFFEF6676)
private val Muted = Color(0xFF91A0B1)
private val White = Color(0xFFEDF2F7)

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = android.graphics.Color.rgb(8,15,28)
        window.navigationBarColor = android.graphics.Color.rgb(8,15,28)
        window.setSoftInputMode(android.view.WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        setContent { LirtakTheme { LirtakRoot(this) } }
    }
}

@Composable
private fun LirtakTheme(content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = darkColorScheme(primary=Gold,secondary=Green,background=Navy,surface=Panel,onPrimary=Navy,onBackground=White,onSurface=White,error=Red),content=content)
}

@Composable
private fun LirtakRoot(activity: MainActivity) {
    val api = remember { ApiClient.api(activity) }
    val scope = rememberCoroutineScope()
    var account by remember { mutableStateOf<AccountResponse?>(null) }
    var market by remember { mutableStateOf<LiveMarketResponse?>(null) }
    var positions by remember { mutableStateOf<PositionsResponse?>(null) }
    var history by remember { mutableStateOf<List<LiveHistoryPoint>>(emptyList()) }
    var ledger by remember { mutableStateOf<LedgerResponse?>(null) }
    var memberCode by remember { mutableStateOf<String?>(null) }
    var loading by remember { mutableStateOf(true) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var notice by remember { mutableStateOf<String?>(null) }
    var tab by remember { mutableStateOf("home") }
    var kycStatus by remember { mutableStateOf<KycStatusResponse?>(null) }
    var frontKycUri by remember { mutableStateOf<Uri?>(null) }
    var backKycUri by remember { mutableStateOf<Uri?>(null) }
    var cameraUri by remember { mutableStateOf<Uri?>(null) }
    var cameraSide by remember { mutableStateOf("front") }
    var adminKyc by remember { mutableStateOf<List<AdminKycRequest>>(emptyList()) }
    var adminUsers by remember { mutableStateOf<List<AdminUser>>(emptyList()) }
    var adminFinance by remember { mutableStateOf<AdminFinanceRequestsResponse?>(null) }
    var selectedDepositProof by remember { mutableStateOf<String?>(null) }
    var depositProofBitmap by remember { mutableStateOf<Bitmap?>(null) }
    var selectedKyc by remember { mutableStateOf<String?>(null) }
    var kycFrontBitmap by remember { mutableStateOf<Bitmap?>(null) }
    var kycBackBitmap by remember { mutableStateOf<Bitmap?>(null) }

    suspend fun reload() {
        val me=api.me()
        if(me.code()==401 || !me.isSuccessful || me.body()?.user==null) {
            account=null
            if(me.code()==401) ApiClient.clearSession(activity)
            return
        }
        account=me.body()
        val m=api.liveMarket(); if(m.isSuccessful && m.body()?.ok==true) market=m.body() else if(!m.isSuccessful) error=m.errorBody()?.string() ?: "تعذر تحميل السوق"
        val p=api.positions(); if(p.isSuccessful && p.body()?.ok==true) positions=p.body() else if(!p.isSuccessful) error=p.errorBody()?.string() ?: "تعذر تحميل الصفقات"
        if(tab=="trading") {
            val h=api.liveHistory("xau-usd"); if(h.isSuccessful) history=h.body()?.history ?: emptyList()
        }
        if(tab=="wallet") {
            val l=api.ledger(); if(l.isSuccessful) ledger=l.body()
            val c=api.memberCode(); if(c.isSuccessful) memberCode=c.body()?.memberCode
        }
        val k=api.kycStatus(); if(k.isSuccessful && k.body()?.ok==true) kycStatus=k.body()
        if(tab=="admin" && account?.user?.role=="admin") {
            val requests=api.adminKycRequests(); if(requests.isSuccessful && requests.body()?.ok==true) adminKyc=requests.body()?.requests?:emptyList()
            val users=api.adminUsers(); if(users.isSuccessful && users.body()?.ok==true) adminUsers=users.body()?.users?:emptyList()
            val finance=api.adminFinanceRequests(); if(finance.isSuccessful && finance.body()?.ok==true) adminFinance=finance.body()
        }
    }
    fun refresh() { scope.launch { loading=true; error=null; try { reload() } catch(e:Exception) { error=e.message ?: "تعذر الاتصال بالخادم" } finally { loading=false } } }

    LaunchedEffect(Unit) { refresh() }
    LaunchedEffect(tab,account?.user?.id) { if(account!=null) refresh() }

    val depositPicker=rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri: Uri? ->
        if(uri!=null) scope.launch {
            busy=true; error=null; notice=null
            try {
                val bytes=activity.contentResolver.openInputStream(uri)?.use { it.readBytes() } ?: throw Exception("تعذر قراءة صورة الإيصال")
                if(bytes.size>850_000) throw Exception("حجم الصورة يجب ألا يتجاوز 850 كيلوبايت")
                val mime=activity.contentResolver.getType(uri) ?: "image/jpeg"
                val part=MultipartBody.Part.createFormData("proof","deposit-proof",bytes.toRequestBody(mime.toMediaTypeOrNull()))
                val amountText=depositAmountPending
                val result=api.deposit(amountText.toRequestBody("text/plain".toMediaTypeOrNull()),part)
                if(!result.isSuccessful || result.body()?.ok!=true) error=result.body()?.error ?: result.errorBody()?.string() ?: "تعذر إرسال طلب الإيداع"
                else { notice="تم إرسال طلب الإيداع للمراجعة"; reload() }
            } catch(e:Exception) { error=e.message ?: "تعذر إرسال الإيداع" } finally { busy=false }
        }
    }

    val cameraLauncher=rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { success ->
        if(success && cameraUri!=null) {
            if(cameraSide=="front") frontKycUri=cameraUri else backKycUri=cameraUri
            notice=if(cameraSide=="front") "تم التقاط الوجه الأمامي للهوية" else "تم التقاط الوجه الخلفي للهوية"
        } else error="لم يتم التقاط الصورة"
    }
    fun captureKyc(side:String) {
        try {
            cameraSide=side
            val folder=File(activity.cacheDir,"kyc").apply { mkdirs() }
            val file=File(folder,"identity-${side}-${UUID.randomUUID()}.jpg")
            cameraUri=FileProvider.getUriForFile(activity,"${activity.packageName}.fileprovider",file)
            cameraLauncher.launch(cameraUri!!)
        } catch(e:Exception) { error=e.message ?: "تعذر فتح الكاميرا" }
    }
    fun submitKyc() {
        val front=frontKycUri; val back=backKycUri
        if(front==null || back==null) { error="التقط صورتي الهوية الأمامية والخلفية أولاً"; return }
        scope.launch {
            busy=true; error=null; notice=null
            try {
                val frontBytes=compressKycImage(activity,front)
                val backBytes=compressKycImage(activity,back)
                val frontPart=MultipartBody.Part.createFormData("front","identity-front.jpg",frontBytes.toRequestBody("image/jpeg".toMediaTypeOrNull()))
                val backPart=MultipartBody.Part.createFormData("back","identity-back.jpg",backBytes.toRequestBody("image/jpeg".toMediaTypeOrNull()))
                val result=api.submitKyc(frontPart,backPart)
                if(!result.isSuccessful || result.body()?.ok!=true) error=result.body()?.error ?: result.errorBody()?.string() ?: "تعذر إرسال التوثيق"
                else { notice="تم إرسال صور الهوية للمراجعة"; frontKycUri=null; backKycUri=null; reload() }
            } catch(e:Exception) { error=e.message ?: "تعذر إرسال صور الهوية" } finally { busy=false }
        }
    }
    if(account==null) {
        LoginScreen(loading || busy,error,{ email,password ->
            scope.launch { busy=true; error=null; try {
                val r=api.login(LoginBody(email.trim(),password))
                if(!r.isSuccessful || r.body()?.ok!=true) error=r.body()?.error ?: "تعذر تسجيل الدخول"
                else { val me=api.me(); if(me.isSuccessful && me.body()?.user!=null) { account=me.body(); refresh() } else { ApiClient.clearSession(activity); error=me.body()?.error ?: "تعذر تحميل الحساب" } }
            } catch(e:Exception) { error=e.message ?: "تعذر الاتصال" } finally { busy=false } }
        },{ name,email,password ->
            scope.launch { busy=true; error=null; try {
                val r=api.register(RegisterBody(email.trim(),password,name.trim()))
                if(!r.isSuccessful || r.body()?.ok!=true) error=r.body()?.error ?: "تعذر إنشاء الحساب"
                else { val me=api.me(); if(me.isSuccessful && me.body()?.user!=null) { account=me.body(); refresh() } else error=me.body()?.error ?: "تم إنشاء الحساب لكن تعذر تحميل البيانات" }
            } catch(e:Exception) { error=e.message ?: "تعذر الاتصال" } finally { busy=false } }
        })
    } else {
        val isAdmin=account?.user?.role=="admin"
        val tabs=buildList { addAll(listOf("home","trading","wallet","profile","support")); if(isAdmin) add("admin") }
        Scaffold(containerColor=Navy,topBar={
            Row(Modifier.fillMaxWidth().background(Navy).padding(horizontal=18.dp,vertical=14.dp),verticalAlignment=Alignment.CenterVertically,horizontalArrangement=Arrangement.SpaceBetween) {
                Column { Text("LIRTAK",color=Gold,fontWeight=FontWeight.Black,fontSize=22.sp,letterSpacing=1.5.sp); Text("ليرتك · منصة التداول والمحافظ",color=Muted,fontSize=11.sp) }
                IconButton(onClick={refresh()}) { Icon(Icons.Default.Refresh,"تحديث",tint=White) }
            }
        },bottomBar={
            NavigationBar(containerColor=Panel,contentColor=White) {
                tabs.forEach { key -> NavigationBarItem(selected=tab==key,onClick={tab=key},icon={
                    Icon(when(key){"home"->Icons.Default.Home;"trading"->Icons.Default.CandlestickChart;"wallet"->Icons.Default.Wallet;"profile"->Icons.Default.AccountCircle;"support"->Icons.Default.HeadsetMic;else->Icons.Default.Security},null)
                },label={Text(tabLabel(key),fontSize=10.sp)},colors=NavigationBarItemDefaults.colors(selectedIconColor=Gold,selectedTextColor=Gold,indicatorColor=Gold.copy(alpha=.14f),unselectedIconColor=Muted,unselectedTextColor=Muted)) }
            }
        }) { padding ->
            Column(Modifier.fillMaxSize().padding(padding)) {
                if(!notice.isNullOrBlank()) Text(notice!!,color=Green,fontSize=12.sp,modifier=Modifier.fillMaxWidth().padding(horizontal=16.dp,vertical=6.dp))
                if(!error.isNullOrBlank()) Text(error!!,color=Red,fontSize=12.sp,modifier=Modifier.fillMaxWidth().padding(horizontal=16.dp,vertical=6.dp))
                when(tab) {
                    "home" -> DashboardScreen(account!!,market,positions,loading)
                    "trading" -> TradingScreen(market,positions,history,loading,busy,
                        onOpen={instrument,direction,margin,leverage ->
                            scope.launch { busy=true; error=null; notice=null; try {
                                val body=JsonObject().apply { addProperty("instrumentId",instrument); addProperty("direction",direction); addProperty("marginUsd",margin); addProperty("leverage",leverage); addProperty("idempotencyKey",UUID.randomUUID().toString()) }
                                val r=api.openTrade(body)
                                if(!r.isSuccessful || r.body()?.ok!=true) error=r.body()?.error ?: r.errorBody()?.string() ?: "تعذر فتح الصفقة"
                                else { notice="تم فتح الصفقة بنجاح"; reload() }
                            } catch(e:Exception) { error=e.message ?: "تعذر تنفيذ الصفقة" } finally { busy=false } }
                        },
                        onClose = { id ->
                            scope.launch {
                                busy = true
                                error = null
                                notice = null
                                try {
                                    val response = api.closeTrade(JsonObject().apply { addProperty("tradeId", id) })
                                    if (!response.isSuccessful || response.body()?.ok != true) {
                                        error = response.body()?.error ?: response.errorBody()?.string() ?: "تعذر إغلاق الصفقة"
                                    } else {
                                        notice = "تم إغلاق الصفقة وتسوية رصيدها"
                                        reload()
                                    }
                                } catch (e: Exception) {
                                    error = e.message ?: "تعذر إغلاق الصفقة"
                                } finally {
                                    busy = false
                                }
                            }
                        },
                        onHistory={id ->
                            scope.launch {
                                try {
                                    val response=api.liveHistory(id)
                                    if(response.isSuccessful) history=response.body()?.history ?: emptyList()
                                    else error=response.errorBody()?.string() ?: "تعذر تحميل مخطط الأداة"
                                } catch(e:Exception) { error=e.message ?: "تعذر تحميل مخطط الأداة" }
                            }
                        }
                    )
                    "wallet" -> WalletScreen(account!!,ledger,memberCode,loading,busy,
                        onTransfer={code,symbol,amount -> scope.launch { busy=true; error=null; notice=null; try {
                            val parsed=BigDecimal(amount.trim()); val minor=if(symbol=="USD") parsed.movePointRight(2).setScale(0,RoundingMode.UNNECESSARY).longValueExact() else parsed.setScale(0,RoundingMode.UNNECESSARY).longValueExact(); if(minor<=0L) throw IllegalArgumentException("أدخل مبلغاً أكبر من صفر")
                            val r=api.transfer(JsonObject().apply { addProperty("memberCode",code); addProperty("assetSymbol",symbol); addProperty("amountMinor",minor) })
                            if(!r.isSuccessful || r.body()?.ok!=true) error=r.body()?.error ?: "تعذر التحويل"
                            else { notice="تم التحويل إلى "+(r.body()?.recipientName ?: "العضو"); reload() }
                        } catch(e:Exception) { error=e.message ?: "بيانات التحويل غير صحيحة" } finally { busy=false } } },
                        onExchange={direction,amount -> scope.launch { busy=true; error=null; notice=null; try {
                            val r=api.exchange(JsonObject().apply { addProperty("direction",direction); addProperty("amount",amount.toDouble()) })
                            if(!r.isSuccessful || r.body()?.ok!=true) error=r.body()?.error ?: "تعذر تحويل العملة"
                            else { notice="تم تحويل العملة بنجاح"; reload() }
                        } catch(e:Exception) { error=e.message ?: "تعذر التحويل" } finally { busy=false } } },
                        onWithdraw={amount,details -> scope.launch { busy=true; error=null; notice=null; try {
                            val r=api.withdrawal(JsonObject().apply { addProperty("amount",amount.toLong()); addProperty("payoutDetails",details) })
                            if(!r.isSuccessful || r.body()?.ok!=true) error=r.body()?.error ?: "تعذر إرسال طلب السحب"
                            else { notice="تم حجز المبلغ وإرسال طلب السحب للمراجعة"; reload() }
                        } catch(e:Exception) { error=e.message ?: "تعذر إرسال السحب" } finally { busy=false } } },
                        onDeposit={amount -> depositAmountPending=amount; depositPicker.launch("image/*") },
                        onLookup={code -> scope.launch { busy=true; error=null; try { val r=api.lookupMember(code); if(r.isSuccessful && r.body()?.ok==true) notice="المستلم: "+(r.body()?.displayName ?: ""); else error=r.body()?.error ?: "رقم العضوية غير موجود" } catch(e:Exception) { error=e.message } finally { busy=false } } }
                    )
                    "profile" -> ProfileScreen(account!!,kycStatus,frontKycUri!=null,backKycUri!=null,busy,
                        onCaptureFront={captureKyc("front")},onCaptureBack={captureKyc("back")},onSubmitKyc={submitKyc()},
                        onLogout={ scope.launch { try { api.logout() } catch(_:Exception){}; ApiClient.clearSession(activity); account=null; market=null; positions=null; ledger=null } })
                    "support" -> SupportScreen { url -> try { activity.startActivity(Intent(Intent.ACTION_VIEW,Uri.parse(url))) } catch(_:Exception){} }
                    "admin" -> AdminPanelScreen(adminKyc,adminUsers,adminFinance,selectedKyc,kycFrontBitmap,kycBackBitmap,selectedDepositProof,depositProofBitmap,loading,busy,
                        onLoadImages={ id ->
                            scope.launch {
                                busy=true; error=null; selectedKyc=id; kycFrontBitmap=null; kycBackBitmap=null
                                try {
                                    val front=api.adminKycImage(id,"front"); val back=api.adminKycImage(id,"back")
                                    if(front.isSuccessful && back.isSuccessful) {
                                        val frontBytes=front.body()?.bytes() ?: throw Exception("صورة الوجه الأمامي غير متاحة")
                                        val backBytes=back.body()?.bytes() ?: throw Exception("صورة الوجه الخلفي غير متاحة")
                                        kycFrontBitmap=BitmapFactory.decodeByteArray(frontBytes,0,frontBytes.size)
                                        kycBackBitmap=BitmapFactory.decodeByteArray(backBytes,0,backBytes.size)
                                        if(kycFrontBitmap==null || kycBackBitmap==null) throw Exception("تعذر قراءة صور الهوية")
                                    } else error="تعذر تحميل صور الهوية"
                                } catch(e:Exception) { error=e.message ?: "تعذر تحميل الصور" } finally { busy=false }
                            }
                        },
                        onReview={id,decision ->
                            scope.launch {
                                busy=true; error=null
                                try {
                                    val r=api.reviewKyc(JsonObject().apply { addProperty("requestId",id); addProperty("decision",decision) })
                                    if(!r.isSuccessful || r.body()?.ok!=true || r.body()?.imagesDeleted!=true) error=r.body()?.error ?: "لم يكتمل حذف الصور وتثبيت القرار"
                                    else { notice=if(decision=="verified") "تم توثيق الحساب وحذف الصور" else "تم رفض التوثيق وحذف الصور"; selectedKyc=null; kycFrontBitmap=null; kycBackBitmap=null; reload() }
                                } catch(e:Exception) { error=e.message ?: "تعذرت مراجعة الطلب" } finally { busy=false }
                            }
                        },
                        onUserStatus={id,status ->
                            scope.launch {
                                busy=true; error=null
                                try {
                                    val r=api.updateUserStatus(JsonObject().apply { addProperty("userId",id); addProperty("status",status) })
                                    if(!r.isSuccessful || r.body()?.ok!=true) error=r.body()?.error ?: "تعذر تحديث حالة الحساب"
                                    else { notice="تم تحديث حالة الحساب"; reload() }
                                } catch(e:Exception) { error=e.message ?: "تعذر تحديث الحساب" } finally { busy=false }
                            }
                        },
                        onLoadDepositProof={id ->
                            scope.launch {
                                busy=true; error=null; selectedDepositProof=id; depositProofBitmap=null
                                try {
                                    val response=api.adminDepositProof(id)
                                    if(!response.isSuccessful) throw Exception(response.errorBody()?.string() ?: "تعذر تحميل إيصال الإيداع")
                                    val bytes=response.body()?.bytes() ?: throw Exception("إيصال الإيداع غير متاح")
                                    depositProofBitmap=BitmapFactory.decodeByteArray(bytes,0,bytes.size) ?: throw Exception("صيغة الإيصال غير مدعومة")
                                } catch(e:Exception) { error=e.message ?: "تعذر تحميل الإيصال" } finally { busy=false }
                            }
                        },
                        onReviewDeposit={id,decision ->
                            scope.launch {
                                busy=true; error=null
                                try {
                                    val response=api.reviewDeposit(JsonObject().apply { addProperty("requestId",id); addProperty("decision",decision) })
                                    if(!response.isSuccessful || response.body()?.ok!=true) error=response.body()?.error ?: response.errorBody()?.string() ?: "تعذرت مراجعة الإيداع"
                                    else { notice=if(decision=="approve") "تم اعتماد الإيداع وتحديث الرصيد" else "تم رفض طلب الإيداع"; selectedDepositProof=null; depositProofBitmap=null; reload() }
                                } catch(e:Exception) { error=e.message ?: "تعذرت مراجعة الإيداع" } finally { busy=false }
                            }
                        },
                        onReviewWithdrawal={id,decision ->
                            scope.launch {
                                busy=true; error=null
                                try {
                                    val response=api.reviewWithdrawal(JsonObject().apply { addProperty("requestId",id); addProperty("decision",decision) })
                                    if(!response.isSuccessful || response.body()?.ok!=true) error=response.body()?.error ?: response.errorBody()?.string() ?: "تعذرت مراجعة السحب"
                                    else { notice=if(decision=="approve") "تم اعتماد طلب السحب" else "تم رفض السحب وإعادة المبلغ للمحفظة"; reload() }
                                } catch(e:Exception) { error=e.message ?: "تعذرت مراجعة السحب" } finally { busy=false }
                            }
                        },
                        onRefresh={refresh()}
                    )
                }
            }
        }
    }
}

private var depositAmountPending: String = "0"

private fun tabLabel(key:String)=when(key){"home"->"الرئيسية";"trading"->"التداول";"wallet"->"المحفظة";"profile"->"حسابي";"support"->"الدعم";else->"الإدارة"}

@Composable
private fun LoginScreen(loading:Boolean,error:String?,onLogin:(String,String)->Unit,onRegister:(String,String,String)->Unit) {
    var register by remember { mutableStateOf(false) }; var name by remember { mutableStateOf("") }; var email by remember { mutableStateOf("") }; var password by remember { mutableStateOf("") }
    Box(Modifier.fillMaxSize().background(Navy).padding(24.dp),contentAlignment=Alignment.Center) {
        Column(Modifier.fillMaxWidth().background(Panel,RoundedCornerShape(22.dp)).padding(22.dp),horizontalAlignment=Alignment.CenterHorizontally) {
            Text("LIRTAK",color=Gold,fontWeight=FontWeight.Black,fontSize=32.sp,letterSpacing=2.sp)
            Text("أهلاً بك، تابع محفظتك وحركة السوق لحظة بلحظة.",color=Muted,fontSize=13.sp)
            Spacer(Modifier.height(22.dp)); Text(if(register)"إنشاء حساب جديد" else "تسجيل الدخول",color=White,fontSize=21.sp,fontWeight=FontWeight.Bold)
            if(register) Field("الاسم",name,{name=it})
            Field("البريد الإلكتروني",email,{email=it},KeyboardType.Email); Field("كلمة المرور",password,{password=it},secret=true)
            if(!error.isNullOrBlank()) Text(error,color=Red,fontSize=12.sp,modifier=Modifier.padding(8.dp))
            Button(onClick={if(register)onRegister(name,email,password) else onLogin(email,password)},enabled=!loading&&email.isNotBlank()&&password.length>=8&&(!register||name.isNotBlank()),modifier=Modifier.fillMaxWidth().height(52.dp),colors=ButtonDefaults.buttonColors(containerColor=Gold,contentColor=Navy)) {
                if(loading) CircularProgressIndicator(Modifier.size(20.dp),color=Navy) else Text(if(register)"إنشاء الحساب" else "دخول آمن",fontWeight=FontWeight.Bold)
            }
            TextButton(onClick={register=!register}) { Text(if(register)"لديك حساب؟ تسجيل الدخول" else "إنشاء حساب جديد",color=Gold) }
            Text("جلسة مشفرة ومحفوظة على الجهاز",color=Muted,fontSize=10.sp)
        }
    }
}

@Composable
private fun Field(label:String,value:String,onChange:(String)->Unit,keyboard:KeyboardType=KeyboardType.Text,secret:Boolean=false) {
    Column(Modifier.fillMaxWidth().padding(top=10.dp)) {
        Text(label,color=Muted,fontSize=12.sp)
        OutlinedTextField(value,onChange,modifier=Modifier.fillMaxWidth(),singleLine=true,visualTransformation=if(secret)PasswordVisualTransformation() else androidx.compose.ui.text.input.VisualTransformation.None,keyboardOptions=KeyboardOptions(keyboardType=keyboard),
            colors=OutlinedTextFieldDefaults.colors(focusedBorderColor=Gold,unfocusedBorderColor=Panel2,focusedTextColor=White,unfocusedTextColor=White,cursorColor=Gold))
    }
}

@Composable
private fun DashboardScreen(account:AccountResponse,market:LiveMarketResponse?,positions:PositionsResponse?,loading:Boolean) {
    val usd=account.wallets.firstOrNull{it.symbol=="USD"}?.balanceMinor?:0L
    val syp=account.wallets.firstOrNull{it.symbol=="SYP"}?.balanceMinor?:0L
    LazyColumn(Modifier.fillMaxSize().padding(16.dp),verticalArrangement=Arrangement.spacedBy(12.dp)) {
        item { Text("أهلاً "+(account.user?.displayName?:""),color=White,fontSize=22.sp,fontWeight=FontWeight.Bold); Text("ملخص حسابك وحركة السوق",color=Muted,fontSize=12.sp) }
        item { Row(horizontalArrangement=Arrangement.spacedBy(10.dp)) { Balance("رصيد الدولار",usdText(usd),"USD",Modifier.weight(1f)); Balance("رصيد الليرة",liraText(syp),"SYP",Modifier.weight(1f)) } }
        item { val rate=account.exchangeRate?.rate?:0.0; Notice("سعر الصرف","1 دولار = "+rateText(rate)+" ليرة") }
        item { val q=market?.quotes?.firstOrNull{it.id=="xau-usd"}; Notice("الأسواق المباشرة",if(q!=null) "الذهب XAU/USD · "+rateText(q.midMicro/1e6) else "بانتظار بيانات السوق") }
        item { Notice("الصفقات المفتوحة",(positions?.open?.size?:0).toString()+" صفقة · الربح العائم "+usdText(positions?.open?.sumOf{it.pnlCents}?:0L)) }
        if(loading)item { LinearProgressIndicator(Modifier.fillMaxWidth(),color=Gold) }
    }
}

@Composable
private fun TradingScreen(market:LiveMarketResponse?,positions:PositionsResponse?,history:List<LiveHistoryPoint>,loading:Boolean,busy:Boolean,onOpen:(String,String,String,Int)->Unit,onClose:(String)->Unit,onHistory:(String)->Unit) {
    var instrument by remember { mutableStateOf("xau-usd") }; var direction by remember { mutableStateOf("long") }; var margin by remember { mutableStateOf("10.00") }; var leverage by remember { mutableIntStateOf(1) }
    val quote=market?.quotes?.firstOrNull{it.id==instrument}
    LazyColumn(Modifier.fillMaxSize().padding(16.dp),verticalArrangement=Arrangement.spacedBy(12.dp),contentPadding=PaddingValues(bottom=20.dp)) {
        item { Text("التداول",color=White,fontSize=22.sp,fontWeight=FontWeight.Bold); Text("تنفيذ مباشر عبر محرك LIRTAK · حساب تجريبي",color=Muted,fontSize=12.sp) }
        item { Row(horizontalArrangement=Arrangement.spacedBy(6.dp)) { listOf("xau-usd" to "الذهب","xag-usd" to "الفضة","btc-usd" to "BTC","usoil-usd" to "النفط").forEach{(id,label)->FilterChip(selected=instrument==id,onClick={instrument=id;onHistory(id)},label={Text(label)})} } }
        item { Surface(color=Panel,shape=RoundedCornerShape(16.dp),modifier=Modifier.fillMaxWidth()) { Column(Modifier.padding(14.dp)) {
            Text(quote?.symbol?:instrument.uppercase(),color=Gold,fontWeight=FontWeight.Bold)
            Text(if(quote!=null)rateText(quote.midMicro/1e6) else "—",color=Green,fontSize=28.sp,fontWeight=FontWeight.Bold)
            Text(if(quote?.stale==1)"السعر قديم" else "السعر المباشر · "+(quote?.source?:""),color=Muted,fontSize=11.sp)
            PriceLine(history.map{it.midMicro.toFloat()})
        } } }
        item { Text("فتح صفقة",color=White,fontSize=17.sp,fontWeight=FontWeight.Bold) }
        item { Row(horizontalArrangement=Arrangement.spacedBy(8.dp)) { Button(onClick={direction="long"},modifier=Modifier.weight(1f),colors=ButtonDefaults.buttonColors(containerColor=if(direction=="long")Green else Panel2)){Text("شراء / Long")}; Button(onClick={direction="short"},modifier=Modifier.weight(1f),colors=ButtonDefaults.buttonColors(containerColor=if(direction=="short")Red else Panel2)){Text("بيع / Short")} } }
        item { Field("الهامش بالدولار",margin,{margin=it},KeyboardType.Decimal) }
        item { Text("الرافعة: ${leverage}x",color=Gold); Slider(value=leverage.toFloat(),onValueChange={leverage=it.toInt().coerceIn(1,20)},valueRange=1f..20f,steps=18) }
        item { Button(onClick={onOpen(instrument,direction,margin,leverage)},enabled=!busy&&quote!=null&&quote.midMicro>0&&margin.toDoubleOrNull()?.let{it>=1}==true,modifier=Modifier.fillMaxWidth(),colors=ButtonDefaults.buttonColors(containerColor=Gold,contentColor=Navy)){Text(if(busy)"جارٍ التنفيذ…" else "فتح الصفقة الآن",fontWeight=FontWeight.Bold)} }
        item { Text("الصفقات المفتوحة",color=White,fontSize=17.sp,fontWeight=FontWeight.Bold) }
        if(positions?.open.isNullOrEmpty()) item { Text("لا توجد صفقات مفتوحة",color=Muted) }
        items(positions?.open?:emptyList(),key={it.id}) { p ->
            Surface(color=Panel,shape=RoundedCornerShape(14.dp),modifier=Modifier.fillMaxWidth()) { Column(Modifier.padding(14.dp),verticalArrangement=Arrangement.spacedBy(6.dp)) {
                Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.SpaceBetween){Text("${p.symbol} · ${if(p.direction=="long")"Long" else "Short"}",color=if(p.direction=="long")Green else Red,fontWeight=FontWeight.Bold);Text("${p.leverage}x",color=Gold)}
                Text("الدخول: "+rateText(p.entryPriceMicro/1e6)+" · الحالي: "+rateText(p.currentPriceMicro/1e6),color=White,fontSize=12.sp)
                Text("الهامش: "+usdText(p.marginCents)+" · الربح/الخسارة: "+usdText(p.pnlCents),color=if(p.pnlCents>=0)Green else Red,fontSize=12.sp)
                Button(onClick={onClose(p.id)},enabled=!busy,modifier=Modifier.fillMaxWidth(),colors=ButtonDefaults.buttonColors(containerColor=Red)){Text("إغلاق الصفقة")}
            } }
        }
        if(loading)item { LinearProgressIndicator(Modifier.fillMaxWidth(),color=Gold) }
    }
}

@Composable
private fun WalletScreen(account:AccountResponse,ledger:LedgerResponse?,memberCode:String?,loading:Boolean,busy:Boolean,onTransfer:(String,String,String)->Unit,onExchange:(String,String)->Unit,onWithdraw:(String,String)->Unit,onDeposit:(String)->Unit,onLookup:(String)->Unit) {
    var code by remember{mutableStateOf("")}; var transferAmount by remember{mutableStateOf("")}; var transferAsset by remember{mutableStateOf("USD")}
    var exchangeDirection by remember{mutableStateOf("USD_TO_SYP")}; var exchangeAmount by remember{mutableStateOf("")}
    var withdrawAmount by remember{mutableStateOf("")}; var payout by remember{mutableStateOf("")}; var depositAmount by remember{mutableStateOf("")}
    LazyColumn(Modifier.fillMaxSize().padding(16.dp),verticalArrangement=Arrangement.spacedBy(10.dp),contentPadding=PaddingValues(bottom=24.dp)) {
        item { Text("المحفظة",color=White,fontSize=22.sp,fontWeight=FontWeight.Bold); Text("إدارة أرصدتك وعملياتك",color=Muted,fontSize=12.sp) }
        items(account.wallets){w->Balance(if(w.symbol=="USD")"الدولار الأمريكي" else "الليرة السورية",if(w.symbol=="USD")usdText(w.balanceMinor) else liraText(w.balanceMinor),w.symbol,Modifier.fillMaxWidth())}
        item { Notice("الاستلام · رقم العضوية",memberCode?:account.memberCode?:"جارٍ تحميل رقم العضوية…"); Text("شارك رقم العضوية ليستطيع الآخرون إرسال الأموال إليك.",color=Muted,fontSize=11.sp) }
        item { Divider(color=Panel2); Text("إرسال إلى عضو",color=Gold,fontWeight=FontWeight.Bold); Field("رقم العضوية (10 أرقام)",code,{code=it},KeyboardType.Number); Button(onClick={onLookup(code)},enabled=!busy&&code.length==10,modifier=Modifier.fillMaxWidth()){Text("التحقق من المستلم")} }
        item { Row(horizontalArrangement=Arrangement.spacedBy(8.dp)){FilterChip(selected=transferAsset=="USD",onClick={transferAsset="USD"},label={Text("USD")});FilterChip(selected=transferAsset=="SYP",onClick={transferAsset="SYP"},label={Text("ليرة")})};Field("مبلغ الإرسال",transferAmount,{transferAmount=it},KeyboardType.Decimal);Button(onClick={onTransfer(code,transferAsset,transferAmount)},enabled=!busy&&code.length==10&&transferAmount.toDoubleOrNull()?.let{it>0}==true,modifier=Modifier.fillMaxWidth()){Text("إرسال الآن")} }
        item { Divider(color=Panel2); Text("تحويل بين الدولار والليرة",color=Gold,fontWeight=FontWeight.Bold);Row(horizontalArrangement=Arrangement.spacedBy(8.dp)){FilterChip(selected=exchangeDirection=="USD_TO_SYP",onClick={exchangeDirection="USD_TO_SYP"},label={Text("دولار ← ليرة")});FilterChip(selected=exchangeDirection=="SYP_TO_USD",onClick={exchangeDirection="SYP_TO_USD"},label={Text("ليرة ← دولار")})};Field("المبلغ",exchangeAmount,{exchangeAmount=it},KeyboardType.Decimal);Button(onClick={onExchange(exchangeDirection,exchangeAmount)},enabled=!busy&&exchangeAmount.toDoubleOrNull()?.let{it>0}==true,modifier=Modifier.fillMaxWidth()){Text("تنفيذ التحويل")} }
        item { Divider(color=Panel2); Text("إيداع دولار",color=Gold,fontWeight=FontWeight.Bold);Field("المبلغ بالدولار",depositAmount,{depositAmount=it},KeyboardType.Decimal);Button(onClick={onDeposit(depositAmount)},enabled=!busy&&depositAmount.toDoubleOrNull()?.let{it>0}==true,modifier=Modifier.fillMaxWidth()){Text("اختيار صورة إيصال وإرسال الطلب")} }
        item { Divider(color=Panel2); Text("سحب ليرة",color=Gold,fontWeight=FontWeight.Bold);Field("المبلغ بالليرة",withdrawAmount,{withdrawAmount=it},KeyboardType.Number);Field("بيانات الاستلام",payout,{payout=it});Button(onClick={onWithdraw(withdrawAmount,payout)},enabled=!busy&&withdrawAmount.toLongOrNull()?.let{it>0}==true&&payout.length>=5,modifier=Modifier.fillMaxWidth()){Text("إرسال طلب السحب")} }
        item { Divider(color=Panel2);Text("آخر الحركات",color=White,fontWeight=FontWeight.Bold) }
        items(ledger?.entries?:emptyList()){e->Surface(color=Panel,shape=RoundedCornerShape(12.dp),modifier=Modifier.fillMaxWidth()){Row(Modifier.padding(12.dp),horizontalArrangement=Arrangement.SpaceBetween){Column(Modifier.weight(1f)){Text(e.note?:e.type,color=White,fontSize=12.sp);Text(e.createdAt?:"",color=Muted,fontSize=10.sp)};Text(if(e.symbol=="USD")usdText(e.amountMinor) else liraText(e.amountMinor),color=White,fontWeight=FontWeight.Bold)}}}
        if(loading)item{LinearProgressIndicator(Modifier.fillMaxWidth(),color=Gold)}
    }
}

@Composable
private fun Balance(title:String,amount:String,symbol:String,modifier:Modifier=Modifier){Surface(modifier=modifier,color=Panel,shape=RoundedCornerShape(16.dp)){Column(Modifier.padding(14.dp)){Text(title,color=Muted,fontSize=11.sp);Text(amount,color=White,fontSize=20.sp,fontWeight=FontWeight.Bold);Text(symbol,color=Gold,fontSize=10.sp)}}}
@Composable
private fun PriceLine(values:List<Float>){Canvas(Modifier.fillMaxWidth().height(130.dp).padding(top=10.dp)){if(values.size<2)return@Canvas;val min=values.minOrNull()?:return@Canvas;val max=values.maxOrNull()?:return@Canvas;val range=(max-min).takeIf{it>0f}?:1f;val path=Path();values.forEachIndexed{i,v->val x=size.width*i/(values.size-1);val y=size.height-((v-min)/range*size.height*.82f)-size.height*.08f;if(i==0)path.moveTo(x,y)else path.lineTo(x,y)};drawPath(path,Green,style=androidx.compose.ui.graphics.drawscope.Stroke(width=3.dp.toPx(),cap=StrokeCap.Round));drawLine(Panel2,Offset(0f,size.height*.5f),Offset(size.width,size.height*.5f),1.dp.toPx())}}
@Composable
private fun ProfileScreen(
    account:AccountResponse,
    kyc:KycStatusResponse?,
    hasFront:Boolean,
    hasBack:Boolean,
    busy:Boolean,
    onCaptureFront:()->Unit,
    onCaptureBack:()->Unit,
    onSubmitKyc:()->Unit,
    onLogout:()->Unit
) {
    val request=kyc?.request
    val statusLabel=when(request?.status) { "pending"->"قيد المراجعة"; "verified"->"موثق"; "rejected"->"مرفوض"; else->"غير موثق" }
    LazyColumn(Modifier.fillMaxSize().padding(18.dp),verticalArrangement=Arrangement.spacedBy(12.dp)) {
        item { Text("حسابي",color=White,fontSize=22.sp,fontWeight=FontWeight.Bold); Notice(account.user?.displayName?:"مستخدم ليرتك",account.user?.email?:""); Text("رقم العضوية: "+(account.memberCode?:"—"),color=Gold) }
        item {
            Surface(color=Panel,shape=RoundedCornerShape(16.dp),modifier=Modifier.fillMaxWidth()) {
                Column(Modifier.padding(15.dp),verticalArrangement=Arrangement.spacedBy(9.dp)) {
                    Text("توثيق الهوية",color=Gold,fontWeight=FontWeight.Bold,fontSize=17.sp)
                    Text("الحالة: $statusLabel",color=if(request?.status=="verified")Green else White)
                    if(request?.reviewedAt!=null) Text("تاريخ القرار: "+request.reviewedAt,color=Muted,fontSize=11.sp)
                    if(!request?.rejectionReason.isNullOrBlank()) Text("سبب الرفض: "+request?.rejectionReason,color=Red,fontSize=12.sp)
                    if(request?.status!="pending" && request?.status!="verified") {
                        Text("التوثيق اختياري ولا يمنعك من استخدام حسابك. التقط صورة واضحة لكل وجه من الهوية.",color=Muted,fontSize=12.sp)
                        OutlinedButton(onClick=onCaptureFront,enabled=!busy,modifier=Modifier.fillMaxWidth()) { Text(if(hasFront)"✓ تم التقاط الوجه الأمامي" else "تصوير الوجه الأمامي للهوية") }
                        OutlinedButton(onClick=onCaptureBack,enabled=!busy,modifier=Modifier.fillMaxWidth()) { Text(if(hasBack)"✓ تم التقاط الوجه الخلفي" else "تصوير الوجه الخلفي للهوية") }
                        Button(onClick=onSubmitKyc,enabled=!busy&&hasFront&&hasBack,modifier=Modifier.fillMaxWidth(),colors=ButtonDefaults.buttonColors(containerColor=Gold,contentColor=Navy)) { Text(if(busy)"جارٍ الإرسال…" else "إرسال طلب التوثيق") }
                    } else if(request?.status=="pending") Text("وصل طلبك وسيظهر القرار بعد مراجعة الإدارة.",color=Muted,fontSize=12.sp)
                }
            }
        }
        item { OutlinedButton(onClick=onLogout,modifier=Modifier.fillMaxWidth(),colors=ButtonDefaults.outlinedButtonColors(contentColor=Red)){Icon(Icons.Default.Logout,null);Spacer(Modifier.width(8.dp));Text("تسجيل الخروج")} }
    }
}

@Composable
private fun AdminPanelScreen(
    kycRequests:List<AdminKycRequest>,
    users:List<AdminUser>,
    finance:AdminFinanceRequestsResponse?,
    selectedKyc:String?,
    frontBitmap:Bitmap?,
    backBitmap:Bitmap?,
    selectedDepositProof:String?,
    depositProofBitmap:Bitmap?,
    loading:Boolean,
    busy:Boolean,
    onLoadImages:(String)->Unit,
    onReview:(String,String)->Unit,
    onUserStatus:(String,String)->Unit,
    onLoadDepositProof:(String)->Unit,
    onReviewDeposit:(String,String)->Unit,
    onReviewWithdrawal:(String,String)->Unit,
    onRefresh:()->Unit
) {
    LazyColumn(Modifier.fillMaxSize().padding(14.dp),verticalArrangement=Arrangement.spacedBy(10.dp),contentPadding=PaddingValues(bottom=24.dp)) {
        item { Row(Modifier.fillMaxWidth(),horizontalArrangement=Arrangement.SpaceBetween,verticalAlignment=Alignment.CenterVertically) { Text("لوحة الإدارة",color=White,fontSize=22.sp,fontWeight=FontWeight.Bold); TextButton(onClick=onRefresh){Text("تحديث",color=Gold)} } }
        item { Text("طلبات توثيق الهوية · ${kycRequests.size}",color=Gold,fontWeight=FontWeight.Bold,fontSize=16.sp) }
        if(kycRequests.isEmpty()) item { Notice("التوثيق","لا توجد طلبات قيد المراجعة حالياً.") }
        items(kycRequests,key={it.id}) { request ->
            Surface(color=Panel,shape=RoundedCornerShape(14.dp),modifier=Modifier.fillMaxWidth()) {
                Column(Modifier.padding(12.dp),verticalArrangement=Arrangement.spacedBy(7.dp)) {
                    Text(request.displayName?:request.email?:request.id,color=White,fontWeight=FontWeight.Bold)
                    Text(request.email?: "",color=Muted,fontSize=11.sp)
                    Text("تاريخ الطلب: "+(request.createdAt?: "—"),color=Muted,fontSize=10.sp)
                    OutlinedButton(onClick={onLoadImages(request.id)},enabled=!busy,modifier=Modifier.fillMaxWidth()) { Text(if(selectedKyc==request.id)"تحديث عرض الصور" else "عرض صور الهوية") }
                    if(selectedKyc==request.id) {
                        if(frontBitmap!=null) { Text("الوجه الأمامي",color=Gold,fontSize=11.sp); Image(frontBitmap.asImageBitmap(),null,Modifier.fillMaxWidth().heightIn(max=240.dp),contentScale=ContentScale.Fit) }
                        if(backBitmap!=null) { Text("الوجه الخلفي",color=Gold,fontSize=11.sp); Image(backBitmap.asImageBitmap(),null,Modifier.fillMaxWidth().heightIn(max=240.dp),contentScale=ContentScale.Fit) }
                        if(frontBitmap!=null && backBitmap!=null) {
                            Row(horizontalArrangement=Arrangement.spacedBy(8.dp)) {
                                Button(onClick={onReview(request.id,"verified")},enabled=!busy,modifier=Modifier.weight(1f),colors=ButtonDefaults.buttonColors(containerColor=Green)){Text("قبول")}
                                Button(onClick={onReview(request.id,"rejected")},enabled=!busy,modifier=Modifier.weight(1f),colors=ButtonDefaults.buttonColors(containerColor=Red)){Text("رفض")}
                            }
                            Text("بعد القرار يحذف الخادم صور الهوية من KV ويحتفظ بالحالة وتاريخ القرار فقط.",color=Muted,fontSize=10.sp)
                        }
                    }
                }
            }
        }
        item { Divider(color=Panel2); Text("إدارة الحسابات · ${users.size}",color=Gold,fontWeight=FontWeight.Bold,fontSize=16.sp) }
        items(users,key={it.id}) { user ->
            Surface(color=Panel,shape=RoundedCornerShape(12.dp),modifier=Modifier.fillMaxWidth()) {
                Column(Modifier.padding(12.dp),verticalArrangement=Arrangement.spacedBy(5.dp)) {
                    Text(user.displayName?:user.email,color=White,fontWeight=FontWeight.Bold)
                    Text("${user.email} · ${user.memberCode?: "—"}",color=Muted,fontSize=11.sp)
                    Text("الصلاحية: ${user.role} · الحالة: ${user.status}",color=Muted,fontSize=11.sp)
                    if(user.role!="admin") OutlinedButton(onClick={onUserStatus(user.id,if(user.status=="active")"suspended" else "active")},enabled=!busy,modifier=Modifier.fillMaxWidth()) {
                        Text(if(user.status=="active")"إيقاف الحساب" else "إعادة تفعيل الحساب")
                    }
                }
            }
        }
        item { Divider(color=Panel2); Text("مراجعة طلبات الإيداع والسحب",color=Gold,fontWeight=FontWeight.Bold,fontSize=16.sp) }
        item { Text("الإيداعات",color=White,fontWeight=FontWeight.SemiBold) }
        if(finance?.deposits.isNullOrEmpty()) item { Text("لا توجد طلبات إيداع.",color=Muted,fontSize=12.sp) }
        items(finance?.deposits?:emptyList(),key={"d-${it.id}"}) { d ->
            Surface(color=Panel,shape=RoundedCornerShape(14.dp),modifier=Modifier.fillMaxWidth()) {
                Column(Modifier.padding(12.dp),verticalArrangement=Arrangement.spacedBy(7.dp)) {
                    Text("${d.displayName?:d.email?: "عضو"} · ${if(d.assetSymbol=="USD")usdText(d.amount) else liraText(d.amount)} ${d.assetSymbol}",color=White,fontWeight=FontWeight.Bold)
                    Text("الحالة: ${d.status} · ${d.createdAt?: "—"}",color=Muted,fontSize=11.sp)
                    if(d.status=="pending") {
                        OutlinedButton(onClick={onLoadDepositProof(d.id)},enabled=!busy,modifier=Modifier.fillMaxWidth()){Text(if(selectedDepositProof==d.id)"تحديث الإيصال" else "عرض إيصال الإيداع")}
                        if(selectedDepositProof==d.id && depositProofBitmap!=null) Image(depositProofBitmap.asImageBitmap(),null,Modifier.fillMaxWidth().heightIn(max=240.dp),contentScale=ContentScale.Fit)
                        Row(horizontalArrangement=Arrangement.spacedBy(8.dp)) {
                            Button(onClick={onReviewDeposit(d.id,"approve")},enabled=!busy && selectedDepositProof==d.id && depositProofBitmap!=null,modifier=Modifier.weight(1f),colors=ButtonDefaults.buttonColors(containerColor=Green)){Text("اعتماد الإيداع")}
                            Button(onClick={onReviewDeposit(d.id,"reject")},enabled=!busy && selectedDepositProof==d.id && depositProofBitmap!=null,modifier=Modifier.weight(1f),colors=ButtonDefaults.buttonColors(containerColor=Red)){Text("رفض الإيداع")}
                        }
                    }
                }
            }
        }
        item { Text("السحوبات",color=White,fontWeight=FontWeight.SemiBold) }
        if(finance?.withdrawals.isNullOrEmpty()) item { Text("لا توجد طلبات سحب.",color=Muted,fontSize=12.sp) }
        items(finance?.withdrawals?:emptyList(),key={"w-${it.id}"}) { w ->
            Surface(color=Panel,shape=RoundedCornerShape(14.dp),modifier=Modifier.fillMaxWidth()) {
                Column(Modifier.padding(12.dp),verticalArrangement=Arrangement.spacedBy(7.dp)) {
                    Text("${w.displayName?:w.email?: "عضو"} · ${liraText(w.amount)} ليرة",color=White,fontWeight=FontWeight.Bold)
                    Text("الحالة: ${w.status} · ${w.createdAt?: "—"}",color=Muted,fontSize=11.sp)
                    Text("بيانات الاستلام: ${w.payoutDetails?: "—"}",color=Muted,fontSize=12.sp)
                    if(w.status=="pending") Row(horizontalArrangement=Arrangement.spacedBy(8.dp)) {
                        Button(onClick={onReviewWithdrawal(w.id,"approve")},enabled=!busy,modifier=Modifier.weight(1f),colors=ButtonDefaults.buttonColors(containerColor=Green)){Text("اعتماد السحب")}
                        Button(onClick={onReviewWithdrawal(w.id,"reject")},enabled=!busy,modifier=Modifier.weight(1f),colors=ButtonDefaults.buttonColors(containerColor=Red)){Text("رفض وإعادة الرصيد")}
                    }
                }
            }
        }
        item { Text("اعتماد الإيداع يضيف المبلغ إلى محفظة العضو، ورفض السحب يعيد المبلغ المحجوز؛ لا تنفّذ هذه الأزرار إلا بعد مراجعة الطلب.",color=Muted,fontSize=10.sp) }
        if(loading) item { LinearProgressIndicator(Modifier.fillMaxWidth(),color=Gold) }
    }
}

private fun compressKycImage(activity:MainActivity,uri:Uri):ByteArray {
    val bounds=BitmapFactory.Options().apply { inJustDecodeBounds=true }
    activity.contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it,null,bounds) } ?: throw Exception("تعذر قراءة صورة الهوية")
    var sample=1
    while(bounds.outWidth/sample>2200 || bounds.outHeight/sample>2200) sample*=2
    val bitmap=BitmapFactory.Options().apply { inSampleSize=sample; inPreferredConfig=Bitmap.Config.RGB_565 }
        .let { options -> activity.contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it,null,options) } }
        ?: throw Exception("تعذر تجهيز صورة الهوية")
    var quality=88
    var bytes=ByteArrayOutputStream().also { bitmap.compress(Bitmap.CompressFormat.JPEG,quality,it) }.toByteArray()
    while(bytes.size>1_900_000 && quality>50) {
        quality-=8
        bytes=ByteArrayOutputStream().also { bitmap.compress(Bitmap.CompressFormat.JPEG,quality,it) }.toByteArray()
    }
    bitmap.recycle()
    if(bytes.size>2*1024*1024) throw Exception("الصورة كبيرة جداً؛ أعد تصوير الهوية بوضوح وإضاءة جيدة")
    return bytes
}
@Composable
private fun SupportScreen(open:(String)->Unit){Column(Modifier.fillMaxSize().padding(18.dp),verticalArrangement=Arrangement.spacedBy(14.dp)){Text("الدعم والمجتمع",color=White,fontSize=22.sp,fontWeight=FontWeight.Bold);Button(onClick={open("https://t.me/Lirtak963")},modifier=Modifier.fillMaxWidth()){Text("التواصل مع الدعم الفني")};OutlinedButton(onClick={open("https://t.me/lirt6k")},modifier=Modifier.fillMaxWidth()){Text("قناة ليرتك الرسمية")}}}
@Composable
private fun Notice(title:String,body:String){Surface(color=Panel,shape=RoundedCornerShape(16.dp),modifier=Modifier.fillMaxWidth()){Column(Modifier.padding(15.dp),verticalArrangement=Arrangement.spacedBy(6.dp)){Text(title,color=Gold,fontWeight=FontWeight.Bold);Text(body,color=Muted,fontSize=13.sp,lineHeight=19.sp)}}}
private fun usdText(v:Long)="$"+DecimalFormat("#,##0.00").format(v/100.0)
private fun liraText(v:Long)=DecimalFormat("#,##0").format(v)
private fun rateText(v:Double)=DecimalFormat("#,##0.00").format(v)
