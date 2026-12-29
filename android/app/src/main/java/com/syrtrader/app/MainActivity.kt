package com.syrtrader.app

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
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
import com.syrtrader.app.data.*
import kotlinx.coroutines.launch
import java.text.DecimalFormat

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
        window.statusBarColor = android.graphics.Color.rgb(8, 15, 28)
        window.navigationBarColor = android.graphics.Color.rgb(8, 15, 28)
        window.setSoftInputMode(android.view.WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        setContent { LirtakTheme { LirtakRoot(this) } }
    }
}

@Composable
private fun LirtakTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = darkColorScheme(
            primary = Gold, secondary = Green, background = Navy, surface = Panel,
            onPrimary = Navy, onBackground = White, onSurface = White, error = Red
        ),
        content = content
    )
}

@Composable
private fun LirtakRoot(activity: MainActivity) {
    val api = remember { ApiClient.api(activity) }
    val scope = rememberCoroutineScope()
    var account by remember { mutableStateOf<AccountResponse?>(null) }
    var board by remember { mutableStateOf<MarketBoardResponse?>(null) }
    var chart by remember { mutableStateOf<MarketChartResponse?>(null) }
    var ledger by remember { mutableStateOf<LedgerResponse?>(null) }
    var loading by remember { mutableStateOf(true) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var tab by remember { mutableStateOf("home") }

    fun refresh() {
        scope.launch {
            loading = true
            error = null
            try {
                val me = api.me()
                if (me.code() == 401) {
                    account = null
                    ApiClient.clearSession(activity)
                    return@launch
                }
                if (!me.isSuccessful || me.body()?.user == null) {
                    account = null
                    return@launch
                }
                account = me.body()
                val market = api.marketBoard()
                if (market.isSuccessful) board = market.body()
                if (tab == "trading") chart = api.marketChart().body()
                if (tab == "wallet") ledger = api.ledger().body()
            } catch (e: Exception) {
                error = e.message ?: "تعذر الاتصال بالخادم"
            } finally { loading = false }
        }
    }

    LaunchedEffect(Unit) { refresh() }
    LaunchedEffect(tab, account?.user?.id) {
        if (account != null) {
            try {
                if (tab == "trading") chart = api.marketChart().body()
                if (tab == "wallet") ledger = api.ledger().body()
            } catch (_: Exception) { }
        }
    }

    if (account == null) {
        LoginScreen(
            loading = loading || busy,
            error = error,
            onLogin = { email, password ->
                scope.launch {
                    busy = true
                    error = null
                    try {
                        val result = api.login(LoginBody(email.trim(), password))
                        if (!result.isSuccessful || result.body()?.ok != true) {
                            error = result.body()?.error ?: "تعذر تسجيل الدخول"
                        } else {
                            val me = api.me()
                            if (me.isSuccessful && me.body()?.user != null) {
                                account = me.body()
                                refresh()
                            } else error = me.body()?.error ?: "تعذر تحميل الحساب"
                        }
                    } catch (e: Exception) { error = e.message ?: "تعذر الاتصال بالخادم" }
                    finally { busy = false }
                }
            },
            onRegister = { name, email, password ->
                scope.launch {
                    busy = true
                    error = null
                    try {
                        val result = api.register(RegisterBody(email.trim(), password, name.trim()))
                        if (!result.isSuccessful || result.body()?.ok != true) error = result.body()?.error ?: "تعذر إنشاء الحساب"
                        else {
                            val me = api.me()
                            if (me.isSuccessful && me.body()?.user != null) account = me.body()
                            else error = me.body()?.error ?: "تم إنشاء الحساب، تعذر تحميل البيانات"
                        }
                    } catch (e: Exception) { error = e.message ?: "تعذر الاتصال بالخادم" }
                    finally { busy = false }
                }
            }
        )
    } else {
        val isAdmin = account?.user?.role == "admin"
        val tabs = buildList {
            add("home"); add("trading"); add("wallet"); add("profile"); add("support")
            if (isAdmin) add("admin")
        }
        Scaffold(
            containerColor = Navy,
            topBar = {
                Row(
                    Modifier.fillMaxWidth().background(Navy).padding(horizontal = 18.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween
                ) {
                    Column {
                        Text("LIRTAK", color = Gold, fontWeight = FontWeight.Black, fontSize = 22.sp, letterSpacing = 1.5.sp)
                        Text("ليرتك · منصة التداول والمحافظ", color = Muted, fontSize = 11.sp)
                    }
                    IconButton(onClick = { refresh() }) { Icon(Icons.Default.Refresh, "تحديث", tint = White) }
                }
            },
            bottomBar = {
                NavigationBar(containerColor = Panel, contentColor = White) {
                    tabs.forEach { key ->
                        NavigationBarItem(
                            selected = tab == key,
                            onClick = { tab = key },
                            icon = {
                                Icon(
                                    when (key) {
                                        "home" -> Icons.Default.Home
                                        "trading" -> Icons.Default.CandlestickChart
                                        "wallet" -> Icons.Default.Wallet
                                        "profile" -> Icons.Default.AccountCircle
                                        "support" -> Icons.Default.HeadsetMic
                                        else -> Icons.Default.Security
                                    }, contentDescription = null
                                )
                            },
                            label = { Text(tabLabel(key), fontSize = 10.sp) },
                            colors = NavigationBarItemDefaults.colors(
                                selectedIconColor = Gold, selectedTextColor = Gold,
                                indicatorColor = Gold.copy(alpha = .14f),
                                unselectedIconColor = Muted, unselectedTextColor = Muted
                            )
                        )
                    }
                }
            }
        ) { padding ->
            Box(Modifier.fillMaxSize().padding(padding)) {
                when (tab) {
                    "home" -> DashboardScreen(account!!, board, loading, error)
                    "trading" -> TradingOverview(board, chart, loading)
                    "wallet" -> WalletOverview(account!!, ledger, loading)
                    "profile" -> ProfileOverview(account!!, onLogout = {
                        scope.launch {
                            try { api.logout() } catch (_: Exception) { }
                            ApiClient.clearSession(activity)
                            account = null
                            board = null
                            ledger = null
                        }
                    })
                    "support" -> SupportOverview { url ->
                        try { activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) } catch (_: Exception) { }
                    }
                    else -> NativeNotice("لوحة الإدارة", "سيتم نقل أدوات الإدارة الأصلية بعد استكمال واجهات الحساب والمحفظة والتداول.")
                }
            }
        }
    }
}

private fun tabLabel(key: String) = when (key) {
    "home" -> "الرئيسية"
    "trading" -> "التداول"
    "wallet" -> "المحفظة"
    "profile" -> "حسابي"
    "support" -> "الدعم"
    else -> "الإدارة"
}

@Composable
private fun LoginScreen(
    loading: Boolean,
    error: String?,
    onLogin: (String, String) -> Unit,
    onRegister: (String, String, String) -> Unit
) {
    var register by remember { mutableStateOf(false) }
    var name by remember { mutableStateOf("") }
    var email by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    Box(Modifier.fillMaxSize().background(Navy).padding(24.dp), contentAlignment = Alignment.Center) {
        Column(
            Modifier.fillMaxWidth().background(Panel, RoundedCornerShape(22.dp)).padding(22.dp),
            horizontalAlignment = Alignment.CenterHorizontally
        ) {
            Text("LIRTAK", color = Gold, fontWeight = FontWeight.Black, fontSize = 32.sp, letterSpacing = 2.sp)
            Text("أهلاً بك، تابع محفظتك وحركة السوق لحظة بلحظة.", color = Muted, fontSize = 13.sp)
            Spacer(Modifier.height(26.dp))
            Text(if (register) "إنشاء حساب جديد" else "تسجيل الدخول", color = White, fontSize = 21.sp, fontWeight = FontWeight.Bold)
            if (register) NativeField("الاسم", name, { name = it })
            NativeField("البريد الإلكتروني", email, { email = it }, keyboard = KeyboardType.Email)
            NativeField("كلمة المرور", password, { password = it }, secret = true)
            if (!error.isNullOrBlank()) Text(error, color = Red, fontSize = 12.sp, modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp))
            Button(
                onClick = { if (register) onRegister(name, email, password) else onLogin(email, password) },
                enabled = !loading && email.isNotBlank() && password.length >= 8 && (!register || name.isNotBlank()),
                modifier = Modifier.fillMaxWidth().height(52.dp),
                colors = ButtonDefaults.buttonColors(containerColor = Gold, contentColor = Navy)
            ) {
                if (loading) CircularProgressIndicator(Modifier.size(20.dp), color = Navy, strokeWidth = 2.dp)
                else Text(if (register) "إنشاء الحساب" else "دخول آمن", fontWeight = FontWeight.Bold)
            }
            TextButton(onClick = { register = !register }) {
                Text(if (register) "لديك حساب؟ تسجيل الدخول" else "إنشاء حساب جديد", color = Gold)
            }
            Text("اتصال مشفر · بيانات الحساب محفوظة على الخادم", color = Muted, fontSize = 10.sp)
        }
    }
}

@Composable
private fun NativeField(label: String, value: String, onChange: (String) -> Unit, keyboard: KeyboardType = KeyboardType.Text, secret: Boolean = false) {
    Column(Modifier.fillMaxWidth().padding(top = 12.dp)) {
        Text(label, color = Muted, fontSize = 12.sp)
        OutlinedTextField(
            value = value, onValueChange = onChange, modifier = Modifier.fillMaxWidth(),
            singleLine = true, visualTransformation = if (secret) PasswordVisualTransformation() else androidx.compose.ui.text.input.VisualTransformation.None,
            keyboardOptions = KeyboardOptions(keyboardType = keyboard),
            colors = OutlinedTextFieldDefaults.colors(
                focusedBorderColor = Gold, unfocusedBorderColor = Panel2,
                focusedTextColor = White, unfocusedTextColor = White,
                focusedLabelColor = Gold, cursorColor = Gold
            )
        )
    }
}

@Composable
private fun DashboardScreen(account: AccountResponse, board: MarketBoardResponse?, loading: Boolean, error: String?) {
    LazyColumn(Modifier.fillMaxSize().padding(horizontal = 16.dp), contentPadding = PaddingValues(bottom = 20.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        item {
            Column(Modifier.padding(top = 10.dp)) {
                Text("أهلاً " + (account.user?.displayName ?: ""), color = White, fontSize = 21.sp, fontWeight = FontWeight.Bold)
                Text("ملخص حسابك وحركة السوق", color = Muted, fontSize = 12.sp)
            }
        }
        item {
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                val usd = account.wallets.firstOrNull { it.symbol == "USD" }?.balanceMinor ?: 0L
                val syp = account.wallets.firstOrNull { it.symbol == "SYP" }?.balanceMinor ?: 0L
                BalanceCard("رصيد الدولار", formatUsd(usd), "USD", Modifier.weight(1f))
                BalanceCard("رصيد الليرة", formatLira(syp), "SYP", Modifier.weight(1f))
            }
        }
        item {
            Surface(color = Panel, shape = RoundedCornerShape(16.dp), modifier = Modifier.fillMaxWidth()) {
                Column(Modifier.padding(16.dp)) {
                    Text("سعر الصرف", color = Muted, fontSize = 12.sp)
                    Text("1 دولار = " + formatRate(account.exchangeRate?.rate ?: 0.0) + " ليرة", color = Gold, fontSize = 22.sp, fontWeight = FontWeight.Bold)
                    Text("السعر المعتمد من الإدارة", color = Muted, fontSize = 11.sp)
                }
            }
        }
        item {
            Surface(color = Panel, shape = RoundedCornerShape(16.dp), modifier = Modifier.fillMaxWidth()) {
                Column(Modifier.padding(16.dp)) {
                    Text("السوق", color = White, fontSize = 16.sp, fontWeight = FontWeight.Bold)
                    val price = board?.market?.firstOrNull()?.priceMicro ?: 0L
                    Text(if (price > 0) formatRate(price / 1_000_000.0) + " ليرة" else "بانتظار السعر", color = Green, fontSize = 26.sp, fontWeight = FontWeight.Bold)
                    Text("USD / SYP", color = Muted, fontSize = 11.sp)
                }
            }
        }
        item {
            val open = board?.openTrades?.size ?: 0
            val pnl = board?.unrealizedPnl?.USD ?: 0L
            Surface(color = Panel, shape = RoundedCornerShape(16.dp), modifier = Modifier.fillMaxWidth()) {
                Column(Modifier.padding(16.dp)) {
                    Text("الصفقات المفتوحة", color = Muted, fontSize = 12.sp)
                    Text(open.toString(), color = White, fontSize = 24.sp, fontWeight = FontWeight.Bold)
                    Text("الربح غير المحقق بالدولار: " + formatUsd(pnl), color = if (pnl >= 0) Green else Red, fontSize = 13.sp)
                }
            }
        }
        if (loading) item { LinearProgressIndicator(modifier = Modifier.fillMaxWidth(), color = Gold) }
        if (!error.isNullOrBlank()) item { Text(error, color = Red, fontSize = 12.sp) }
    }
}

@Composable
private fun BalanceCard(title: String, amount: String, symbol: String, modifier: Modifier = Modifier) {
    Surface(modifier = modifier, color = Panel, shape = RoundedCornerShape(16.dp)) {
        Column(Modifier.padding(14.dp)) {
            Text(title, color = Muted, fontSize = 11.sp)
            Spacer(Modifier.height(7.dp))
            Text(amount, color = White, fontSize = 20.sp, fontWeight = FontWeight.Bold, maxLines = 1)
            Text(symbol, color = Gold, fontSize = 10.sp)
        }
    }
}

@Composable
private fun TradingOverview(board: MarketBoardResponse?, chart: MarketChartResponse?, loading: Boolean) {
    val price = board?.market?.firstOrNull()?.priceMicro ?: 0L
    LazyColumn(Modifier.fillMaxSize().padding(16.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        item {
            Text("التداول", color = White, fontSize = 22.sp, fontWeight = FontWeight.Bold)
            Text("السوق الداخلي · USD/SYP", color = Muted, fontSize = 12.sp)
        }
        item {
            Surface(color = Panel, shape = RoundedCornerShape(18.dp), modifier = Modifier.fillMaxWidth()) {
                Column(Modifier.padding(16.dp)) {
                    Text("سعر الدولار مقابل الليرة", color = Muted, fontSize = 12.sp)
                    Text(if (price > 0) formatRate(price / 1_000_000.0) else "—", color = Green, fontSize = 29.sp, fontWeight = FontWeight.Bold)
                    NativePriceChart(chart?.points?.map { it.priceMicro.toFloat() } ?: emptyList())
                    Text("الصفقات المفتوحة: " + (board?.openTrades?.size ?: 0), color = White, fontSize = 13.sp)
                }
            }
        }
        item {
            Text("الصفقات المفتوحة", color = White, fontSize = 17.sp, fontWeight = FontWeight.Bold)
        }
        val openTrades = board?.openTrades ?: emptyList()
        if (openTrades.isEmpty()) {
            item { Text("لا توجد صفقات مفتوحة حالياً", color = Muted, fontSize = 12.sp) }
        } else {
            items(openTrades) { trade ->
                Surface(color = Panel, shape = RoundedCornerShape(14.dp), modifier = Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(7.dp)) {
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                            Text(if (trade.direction == "long") "شراء / Long" else "بيع / Short",
                                color = if (trade.direction == "long") Green else Red, fontWeight = FontWeight.Bold)
                            Text("${trade.leverage}x", color = Gold, fontWeight = FontWeight.Bold)
                        }
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                            Text("سعر الدخول", color = Muted, fontSize = 11.sp)
                            Text(formatRate(trade.entryPriceMicro / 1_000_000.0), color = White, fontSize = 12.sp)
                        }
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                            Text("السعر الحالي", color = Muted, fontSize = 11.sp)
                            Text(formatRate(trade.currentPriceMicro / 1_000_000.0), color = Green, fontSize = 12.sp)
                        }
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                            Text("سعر التصفية", color = Muted, fontSize = 11.sp)
                            Text(formatRate(trade.liquidationPriceMicro / 1_000_000.0), color = Red, fontSize = 12.sp)
                        }
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                            Text("الهامش", color = Muted, fontSize = 11.sp)
                            Text(if (trade.marginAssetSymbol == "USD") formatUsd(trade.marginCents) else formatLira(trade.marginCents),
                                color = White, fontSize = 12.sp)
                        }
                    }
                }
            }
        }
        item {
            NativeNotice("تنفيذ الصفقات", "نعرض بيانات الصفقات من الخادم حالياً. لن نفعّل فتح أو إغلاق الصفقات قبل استكمال ربط العمليات واختبارها دون المساس بسجلاتك الحالية.")
        }
        if (loading) item { LinearProgressIndicator(modifier = Modifier.fillMaxWidth(), color = Gold) }
    }
}

@Composable
private fun NativePriceChart(values: List<Float>) {
    Canvas(Modifier.fillMaxWidth().height(170.dp).padding(top = 12.dp)) {
        if (values.size < 2) return@Canvas
        val min = values.minOrNull() ?: return@Canvas
        val max = values.maxOrNull() ?: return@Canvas
        val range = (max - min).takeIf { it > 0f } ?: 1f
        val path = Path()
        values.forEachIndexed { index, value ->
            val x = size.width * index / (values.size - 1)
            val y = size.height - ((value - min) / range * (size.height * .82f)) - size.height * .08f
            if (index == 0) path.moveTo(x, y) else path.lineTo(x, y)
        }
        drawPath(path, Green, style = androidx.compose.ui.graphics.drawscope.Stroke(width = 3.dp.toPx(), cap = StrokeCap.Round))
        drawLine(Panel2, Offset(0f, size.height * .5f), Offset(size.width, size.height * .5f), 1.dp.toPx())
    }
}

@Composable
private fun WalletOverview(account: AccountResponse, ledger: LedgerResponse?, loading: Boolean) {
    LazyColumn(Modifier.fillMaxSize().padding(16.dp), contentPadding = PaddingValues(bottom = 20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        item {
            Text("المحفظة", color = White, fontSize = 22.sp, fontWeight = FontWeight.Bold)
            Text("أرصدتك وسجل الحركات", color = Muted, fontSize = 12.sp)
        }
        items(account.wallets) { wallet ->
            BalanceCard(if (wallet.symbol == "USD") "الدولار الأمريكي" else "الليرة السورية", if (wallet.symbol == "USD") formatUsd(wallet.balanceMinor) else formatLira(wallet.balanceMinor), wallet.symbol, Modifier.fillMaxWidth())
        }
        item { Text("آخر الحركات", color = White, fontWeight = FontWeight.Bold, fontSize = 16.sp) }
        items(ledger?.entries ?: emptyList()) { entry ->
            Surface(color = Panel, shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth()) {
                Row(Modifier.padding(14.dp), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text(entry.note ?: entry.type, color = White, fontSize = 13.sp)
                        Text(entry.createdAt ?: "", color = Muted, fontSize = 10.sp)
                    }
                    Text(if (entry.symbol == "USD") formatUsd(entry.amountMinor) else formatLira(entry.amountMinor), color = if (entry.type == "credit") Green else White, fontWeight = FontWeight.Bold)
                }
            }
        }
        if (ledger == null || ledger.entries.isEmpty()) item { Text(if (loading) "جارٍ تحميل السجل…" else "لا توجد حركات لعرضها", color = Muted, fontSize = 12.sp) }
        item { NativeNotice("عمليات المحفظة", "سيتم تفعيل الإيداع والسحب والتحويل والإرسال والاستلام في المرحلة التالية بعد ربط كل عملية واختبار استجابتها من الخادم.") }
    }
}

@Composable
private fun ProfileOverview(account: AccountResponse, onLogout: () -> Unit) {
    Column(Modifier.fillMaxSize().padding(18.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        Text("حسابي", color = White, fontSize = 22.sp, fontWeight = FontWeight.Bold)
        Surface(color = Panel, shape = RoundedCornerShape(16.dp), modifier = Modifier.fillMaxWidth()) {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(account.user?.displayName ?: "مستخدم ليرتك", color = White, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                Text(account.user?.email ?: "", color = Muted, fontSize = 12.sp)
                Text("رقم العضوية: " + (account.memberCode ?: "—"), color = Gold, fontSize = 13.sp)
                Text(if (account.user?.role == "admin") "مدير النظام" else "عضو", color = Muted, fontSize = 11.sp)
            }
        }
        OutlinedButton(onClick = onLogout, modifier = Modifier.fillMaxWidth(), colors = ButtonDefaults.outlinedButtonColors(contentColor = Red)) {
            Icon(Icons.Default.Logout, null); Spacer(Modifier.width(8.dp)); Text("تسجيل الخروج")
        }
    }
}

@Composable
private fun SupportOverview(open: (String) -> Unit) {
    Column(Modifier.fillMaxSize().padding(18.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        Text("الدعم والمجتمع", color = White, fontSize = 22.sp, fontWeight = FontWeight.Bold)
        Button(onClick = { open("https://t.me/Lirtak963") }, modifier = Modifier.fillMaxWidth(), colors = ButtonDefaults.buttonColors(containerColor = Panel2)) {
            Icon(Icons.Default.HeadsetMic, null); Spacer(Modifier.width(8.dp)); Text("التواصل مع الدعم الفني")
        }
        OutlinedButton(onClick = { open("https://t.me/lirt6k") }, modifier = Modifier.fillMaxWidth()) {
            Text("قناة ليرتك الرسمية")
        }
        Text("روابط تيليجرام الرسمية", color = Muted, fontSize = 11.sp)
    }
}

@Composable
private fun NativeNotice(title: String, body: String) {
    Surface(color = Panel, shape = RoundedCornerShape(16.dp), modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(title, color = Gold, fontWeight = FontWeight.Bold, fontSize = 16.sp)
            Text(body, color = Muted, fontSize = 13.sp, lineHeight = 20.sp)
        }
    }
}

private fun formatUsd(minor: Long): String = "$" + DecimalFormat("#,##0.00").format(minor / 100.0)
private fun formatLira(amount: Long): String = DecimalFormat("#,##0").format(amount)
private fun formatRate(rate: Double): String = DecimalFormat("#,##0.00").format(rate)
