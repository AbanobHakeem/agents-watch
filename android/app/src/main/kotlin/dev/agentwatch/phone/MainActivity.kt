package dev.agentwatch.phone

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Typeface
import android.net.Uri
import android.net.http.SslError
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.webkit.SslErrorHandler
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.window.OnBackInvokedDispatcher
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning
import kotlin.concurrent.thread

/**
 * Pairs with AgentWatch on your computer, then shows its page. The page comes from your
 * computer over your own network: the app holds no copy of it, so it is always the same
 * version as the computer's.
 */
class MainActivity : Activity() {
    private var web: WebView? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        CrashReport.install(this)
        WatchService.createChannels(this)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT) {
                if (web?.canGoBack() == true) web?.goBack() else moveTaskToBack(true)
            }
        }
        // If the app closed on its own last time, say why instead of closing again.
        val crash = CrashReport.last(this)
        if (crash != null) showCrash(crash) else show()
    }

    private fun showCrash(text: String) {
        setContentView(screen {
            addView(text("The app closed unexpectedly", 24f, bold = true))
            addView(text("This is what went wrong. Send it to whoever looks after AgentWatch.", 16f))
            addView(TextView(context).apply {
                this.text = text
                textSize = 11f
                typeface = Typeface.MONOSPACE
                setTextIsSelectable(true)
            })
            addView(Button(context).apply {
                this.text = "Try again"
                setOnClickListener {
                    CrashReport.clear(this@MainActivity)
                    show()
                }
            }, MATCH_PARENT, WRAP_CONTENT)
        })
    }

    override fun onResume() {
        super.onResume()
        // Removed from the computer while away: back to pairing.
        if (web != null && Connection.load(this) == null) show()
    }

    private fun show() {
        val pairing = Connection.load(this)
        if (pairing == null) showPairing(null) else showPage(pairing)
    }

    private fun dp(value: Int) = (value * resources.displayMetrics.density).toInt()

    private fun text(content: String, size: Float, bold: Boolean = false) = TextView(this).apply {
        text = content
        textSize = size
        if (bold) setTypeface(typeface, Typeface.BOLD)
        setPadding(0, 0, 0, dp(12))
    }

    private fun screen(build: LinearLayout.() -> Unit): View {
        web?.destroy()
        web = null
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(28), dp(56), dp(28), dp(28))
            build()
        }
        return ScrollView(this).apply {
            fitsSystemWindows = true
            addView(column, MATCH_PARENT, WRAP_CONTENT)
        }
    }

    private fun showPairing(problem: String?) {
        lateinit var status: TextView
        lateinit var scan: Button
        lateinit var connect: Button

        fun pair(link: String) {
            status.text = "Connecting…"
            scan.isEnabled = false
            connect.isEnabled = false
            thread {
                try {
                    val pairing = Connection.pair(link)
                    runOnUiThread {
                        Connection.save(this, pairing)
                        showPage(pairing)
                    }
                } catch (e: Exception) {
                    // A pairing problem has its own words; anything else must not close the app.
                    runOnUiThread {
                        status.text = if (e is PairingProblem) e.message else "Could not pair: ${e.message ?: e.javaClass.simpleName}"
                        scan.isEnabled = true
                        connect.isEnabled = true
                    }
                }
            }
        }

        setContentView(screen {
            addView(ImageView(context).apply { setImageResource(R.mipmap.ic_launcher) }, LinearLayout.LayoutParams(dp(72), dp(72)).apply { bottomMargin = dp(20) })
            addView(text("Connect to your computer", 26f, bold = true))
            addView(text("AgentWatch runs on your computer. This app shows its agents, tells you when one needs you, and lets you answer, at home or away.", 16f))
            addView(text("On your computer, start AgentWatch with --phone, open its page, press Phone, then Pair a phone. Then scan the code it shows.", 16f))
            scan = Button(context).apply {
                text = "Scan the code"
                setOnClickListener {
                    val options = GmsBarcodeScannerOptions.Builder().setBarcodeFormats(Barcode.FORMAT_QR_CODE).build()
                    GmsBarcodeScanning.getClient(this@MainActivity, options).startScan()
                        .addOnSuccessListener { code -> code.rawValue?.let(::pair) }
                        .addOnFailureListener { status.text = "Scanning is not available on this phone. Paste the link under the code instead." }
                }
            }
            addView(scan, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(8); bottomMargin = dp(24) })
            addView(text("Or paste the link shown under the code", 14f))
            val link = EditText(context).apply {
                hint = "https://…#pair=…"
                inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
                isSingleLine = true
            }
            addView(link, MATCH_PARENT, WRAP_CONTENT)
            connect = Button(context).apply {
                text = "Connect"
                setOnClickListener { if (link.text.isNotBlank()) pair(link.text.toString()) }
            }
            addView(connect, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { gravity = Gravity.END })
            status = text(problem.orEmpty(), 15f).apply { setPadding(0, dp(20), 0, 0) }
            addView(status)
        })
    }

    private fun showProblem(title: String, detail: String) {
        setContentView(screen {
            addView(text(title, 24f, bold = true))
            addView(text(detail, 16f))
            addView(Button(context).apply {
                text = "Try again"
                setOnClickListener { show() }
            }, MATCH_PARENT, WRAP_CONTENT)
            addView(Button(context).apply {
                text = "Pair again"
                setOnClickListener {
                    Connection.forget(this@MainActivity)
                    Push.forget(this@MainActivity)
                    stopService(Intent(this@MainActivity, WatchService::class.java))
                    showPairing(null)
                }
            }, MATCH_PARENT, WRAP_CONTENT)
        })
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun showPage(pairing: Pairing) {
        web?.destroy()
        val view = WebView(this)
        web = view
        view.settings.javaScriptEnabled = true
        view.settings.domStorageEnabled = true
        view.webViewClient = object : WebViewClient() {
            // Only the certificate this phone paired with is accepted; any other is refused.
            override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
                val cert = error.certificate.x509Certificate
                if (cert != null && Connection.fingerprint(cert).equals(pairing.fingerprint, ignoreCase = true)) {
                    handler.proceed()
                } else {
                    handler.cancel()
                    showProblem(
                        "This is not your computer",
                        "The computer at ${pairing.host} answered with a different certificate than the one you paired with. If AgentWatch made a new one, pair again.",
                    )
                }
            }

            // Links to anywhere else open in the browser, never inside the app.
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (request.url.host == "127.0.0.1") return false
                startActivity(Intent(Intent.ACTION_VIEW, request.url))
                return true
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) {
                    showProblem(
                        "Can't reach your computer",
                        if (pairing.room != null) {
                            "Check that your computer is on and online, and that AgentWatch is running with --phone."
                        } else {
                            "Check that this phone is on the same network as your computer (${pairing.host}), and that AgentWatch is running with --phone. To reach it from anywhere, update AgentWatch on your computer and pair again."
                        },
                    )
                }
            }
        }
        view.fitsSystemWindows = true
        setContentView(view)
        // The page comes through the proxy on this phone, which reaches the computer directly or
        // through the relay. The fragment hands the page this phone's token; it never leaves the phone.
        thread {
            val url = PhoneProxy.url(pairing)
            runOnUiThread { if (web === view) view.loadUrl(url + "#device=" + Uri.encode(pairing.token)) }
        }
        startWatching()
    }

    private fun startWatching() {
        WatchService.setWatching(this, true)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), NOTIFY_REQUEST)
        } else {
            watchOrPush()
        }
    }

    /**
     * With push, the computer wakes the phone when an agent needs you, and nothing needs to run
     * in the background. Without it (no Firebase in this build, or a computer without the relay),
     * the app checks by itself every 10 seconds.
     */
    private fun watchOrPush() {
        val pairing = Connection.load(this) ?: return
        if (!Push.active(this)) WatchService.start(this)
        Push.register(this, pairing) { pushing ->
            runOnUiThread {
                if (pushing) stopService(Intent(this, WatchService::class.java)) else WatchService.start(this)
            }
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, results: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, results)
        // Without notifications it still runs, so the page keeps working; it just cannot tell you.
        if (requestCode == NOTIFY_REQUEST) watchOrPush()
    }

    @Deprecated("Used before Android 13")
    override fun onBackPressed() {
        if (web?.canGoBack() == true) web?.goBack() else moveTaskToBack(true)
    }

    override fun onDestroy() {
        web?.destroy()
        super.onDestroy()
    }

    companion object {
        private const val NOTIFY_REQUEST = 1
    }
}
