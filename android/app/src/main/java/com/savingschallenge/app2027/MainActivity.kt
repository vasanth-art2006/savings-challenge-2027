package com.savingschallenge.app2027

import android.annotation.SuppressLint
import android.app.DownloadManager
import android.content.ActivityNotFoundException
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.os.Environment
import android.webkit.CookieManager
import android.webkit.DownloadListener
import android.webkit.JavascriptInterface
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.browser.customtabs.CustomTabsIntent

class MainActivity : AppCompatActivity() {

    companion object {
        private const val APP_ORIGIN = "https://savings-challenge-2027-production.up.railway.app"
        private const val MOBILE_LOGIN_URL = "$APP_ORIGIN/mobile-login"
        private const val MOBILE_EXCHANGE_URL = "$APP_ORIGIN/api/auth/mobile-exchange"
        private const val GPAY_PACKAGE = "com.google.android.apps.nbu.paisa.user"
    }

    private lateinit var webView: WebView
    private var fileUploadCallback: ValueCallback<Array<Uri>>? = null

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        val callback = fileUploadCallback ?: return@registerForActivityResult
        fileUploadCallback = null

        val dataUri = result.data?.data
        if (result.resultCode == RESULT_OK && dataUri != null) {
            callback.onReceiveValue(arrayOf(dataUri))
        } else {
            callback.onReceiveValue(null)
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        window.statusBarColor = Color.parseColor("#0b1120")
        window.navigationBarColor = Color.parseColor("#0b1120")

        webView = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#0b1120"))
        }
        setContentView(webView)

        val cookieManager = CookieManager.getInstance()
        cookieManager.setAcceptCookie(true)
        cookieManager.setAcceptThirdPartyCookies(webView, true)

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            loadWithOverviewMode = true
            useWideViewPort = true
            cacheMode = WebSettings.LOAD_DEFAULT
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setSupportMultipleWindows(false)
        }

        // Expose native Android bridge to our trusted live site
        webView.addJavascriptInterface(AndroidBridge(), "AndroidApp")

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
                view: WebView?,
                request: WebResourceRequest?
            ): Boolean {
                val url = request?.url ?: return false
                val scheme = url.scheme?.lowercase() ?: ""

                // Handle our OAuth callback URI if triggered directly
                if (scheme == "savings2027" && url.host == "auth") {
                    handleAuthIntent(url)
                    return true
                }

                // Keep our own live app inside the WebView
                if (url.toString().startsWith(APP_ORIGIN)) {
                    return false
                }

                // Open external links (mailto, Google Help, etc.) outside the WebView
                return try {
                    startActivity(Intent(Intent.ACTION_VIEW, url))
                    true
                } catch (_: ActivityNotFoundException) {
                    true
                }
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                CookieManager.getInstance().flush()
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: WebResourceError?
            ) {
                super.onReceivedError(view, request, error)
                if (request?.isForMainFrame == true) {
                    val offlineHtml = """
                        <!DOCTYPE html>
                        <html>
                        <head>
                          <meta name="viewport" content="width=device-width,initial-scale=1">
                          <style>
                            body { margin:0; min-height:100vh; display:grid; place-items:center;
                                   background:#0b1120; color:#f1f5f9; font-family:system-ui,sans-serif;
                                   text-align:center; padding:24px; }
                            .box { max-width:340px; }
                            h2 { margin:0 0 8px; }
                            p { color:#94a3b8; font-size:14px; margin:0 0 18px; }
                            button { background:#10b981; color:#fff; border:none; border-radius:10px;
                                     padding:10px 20px; font-weight:700; font-size:15px; }
                          </style>
                        </head>
                        <body>
                          <div class="box">
                            <h2>No Connection</h2>
                            <p>Check your internet connection and try again.</p>
                            <button onclick="location.href='$APP_ORIGIN'">Retry</button>
                          </div>
                        </body>
                        </html>
                    """.trimIndent()
                    view?.loadDataWithBaseURL(APP_ORIGIN, offlineHtml, "text/html", "UTF-8", null)
                }
            }
        }

        // Support <input type="file"> for JSON backup import
        webView.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                fileUploadCallback?.onReceiveValue(null)
                fileUploadCallback = filePathCallback

                return try {
                    val intent = fileChooserParams?.createIntent()
                        ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                            addCategory(Intent.CATEGORY_OPENABLE)
                            type = "*/*"
                        }
                    fileChooserLauncher.launch(intent)
                    true
                } catch (_: Exception) {
                    fileUploadCallback = null
                    false
                }
            }
        }

        // Support authenticated JSON/CSV backup downloads via DownloadManager
        webView.setDownloadListener(
            DownloadListener { url, userAgent, contentDisposition, mimetype, _ ->
                try {
                    val fileName = URLUtil.guessFileName(url, contentDisposition, mimetype)
                    val request = DownloadManager.Request(Uri.parse(url)).apply {
                        setMimeType(mimetype)
                        addRequestHeader("Cookie", CookieManager.getInstance().getCookie(url))
                        addRequestHeader("User-Agent", userAgent)
                        setTitle(fileName)
                        setDescription("Downloading savings backup...")
                        setNotificationVisibility(
                            DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED
                        )
                        setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName)
                    }
                    val dm = getSystemService(DOWNLOAD_SERVICE) as DownloadManager
                    dm.enqueue(request)
                    Toast.makeText(this, "Downloading $fileName...", Toast.LENGTH_SHORT).show()
                } catch (_: Exception) {
                    Toast.makeText(this, "Could not start download.", Toast.LENGTH_SHORT).show()
                }
            }
        )

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (webView.canGoBack()) {
                    webView.goBack()
                } else {
                    finish()
                }
            }
        })

        // Handle launch from OAuth callback or normal app open
        val launchUri = intent?.data
        if (launchUri != null && launchUri.scheme == "savings2027" && launchUri.host == "auth") {
            handleAuthIntent(launchUri)
        } else {
            webView.loadUrl(APP_ORIGIN)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val uri = intent.data
        if (uri != null && uri.scheme == "savings2027" && uri.host == "auth") {
            handleAuthIntent(uri)
        }
    }

    private fun handleAuthIntent(uri: Uri) {
        val code = uri.getQueryParameter("code")
        if (!code.isNullOrBlank()) {
            val exchangeUrl = "$MOBILE_EXCHANGE_URL?code=${Uri.encode(code)}"
            webView.loadUrl(exchangeUrl)
        } else {
            webView.loadUrl(APP_ORIGIN)
        }
    }

    override fun onPause() {
        super.onPause()
        CookieManager.getInstance().flush()
    }

    inner class AndroidBridge {

        @JavascriptInterface
        fun openGooglePay(): Boolean {
            return try {
                val launchIntent = packageManager.getLaunchIntentForPackage(GPAY_PACKAGE)
                if (launchIntent != null) {
                    launchIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    startActivity(launchIntent)
                    true
                } else {
                    false
                }
            } catch (_: Exception) {
                false
            }
        }

        @JavascriptInterface
        fun startGoogleSignIn() {
            runOnUiThread {
                try {
                    val customTabsIntent = CustomTabsIntent.Builder()
                        .setShowTitle(true)
                        .build()
                    customTabsIntent.launchUrl(this@MainActivity, Uri.parse(MOBILE_LOGIN_URL))
                } catch (_: Exception) {
                    startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(MOBILE_LOGIN_URL)))
                }
            }
        }
    }
}
