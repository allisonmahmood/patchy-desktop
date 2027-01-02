package com.margelo.nitro.app.patchyviews

import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.graphics.Bitmap
import android.graphics.Color
import android.net.ConnectivityManager
import android.net.Uri
import android.net.http.SslError
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.view.MotionEvent
import android.view.View
import android.view.WindowInsets
import android.webkit.CookieManager
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.MimeTypeMap
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.OnBackPressedCallback
import androidx.activity.findViewTreeOnBackPressedDispatcherOwner
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import java.io.ByteArrayInputStream
import kotlin.math.max

/** The same page as ios/HybridPatchyPage.swift: keep what each allows, blocks and says in step. */
class HybridPatchyPage
private constructor(
  private val page: PatchyPageView,
  override val nativeState: ViewState,
) : HybridPatchyPageSpec(), NativeView, ViewOperations by nativeState {
  override var instance: String = ""
    set(value) {
      if (field == value) return
      field = value
      page.load(url, value)
    }

  override var url: String = ""
    set(value) {
      if (field == value) return
      field = value
      page.load(value, instance)
    }

  override var background: String = ""
    set(value) {
      if (field == value) return
      field = value
      page.setPageBackground(value)
    }

  override fun reload() = page.reload()

  override fun goBack() = page.goBack()

  override fun setOnNavigation(listener: Callback<(navigation: PatchyPageNavigation) -> Unit>?) {
    page.onNavigation = listener
    if (listener == null) page.endOnceLeft()
  }

  override fun setOnError(listener: Callback<(error: PatchyPageError) -> Unit>?) {
    page.onError = listener
  }

  init {
    nativeState.bind(this)
  }

  companion object : HybridPatchyPageSpec.Companion {
    override fun constructor(): HybridPatchyPage {
      val page = PatchyPageView(AndroidHost.context)
      return HybridPatchyPage(page, ViewState(page))
    }
  }
}

@SuppressLint("ViewConstructor")
internal class PatchyPageView(context: Context) : FrameLayout(context) {
  var onNavigation: Callback<(navigation: PatchyPageNavigation) -> Unit>? = null
  var onError: Callback<(error: PatchyPageError) -> Unit>? = null

  /** Read off the main thread too, where the web view asks about each request. */
  @Volatile private var instance: Uri? = null
  private var requested: String? = null
  private var loading = false
  private var painted = false
  private var signingIn = false
  private var pageBackground = Color.TRANSPARENT
  private val downloads = PageDownloads(this).apply { onIdle = ::endOnceLeft }
  private var webView = newWebView()

  /** Back goes through the page's own history before it leaves the screen. */
  private val back =
    object : OnBackPressedCallback(false) {
      override fun handleOnBackPressed() = goBack()
    }

  // region Loading

  /** Loads once both are known, whichever is set first. */
  fun load(address: String, instanceAddress: String) {
    val home = Uri.parse(instanceAddress)
    if (home.scheme != "https" && home.scheme != "http") return
    instance = home
    if (address.isEmpty() || !isOwnSite(Uri.parse(address))) return
    requested = address
    downloads.listen(webView, home)
    webView.loadUrl(address)
  }

  fun setPageBackground(hex: String) {
    pageBackground = runCatching { Color.parseColor(hex) }.getOrNull() ?: return
    setBackgroundColor(pageBackground)
    webView.setBackgroundColor(pageBackground)
  }

  fun goBack() = webView.goBack()

  fun reload() {
    val address = requested
    if (webView.url == null && address != null) webView.loadUrl(address) else webView.reload()
  }

  private fun report() {
    back.isEnabled = webView.canGoBack() && isShown
    onNavigation?.callAndForget(
      PatchyPageNavigation(
        url = webView.url ?: requested ?: "",
        title = webView.title ?: "",
        loading = loading,
        canGoBack = webView.canGoBack(),
      ),
    )
  }

  private fun fail(description: String) {
    // What the web view reports after this is about its own error page, not about one on its way.
    loading = false
    val network = context.getSystemService(ConnectivityManager::class.java)
    onError?.callAndForget(
      PatchyPageError(description = description, offline = network?.activeNetwork == null),
    )
  }

  // endregion
  // region What may open where

  /**
   * The addresses this view may show: Patchy's own, and the two beside it its sign-in runs on
   * (accounts.patchyhq.com and clerk.patchyhq.com beside cloud.patchyhq.com).
   */
  private fun isOwnSite(url: Uri): Boolean {
    if (url.toString() == "about:blank") return true
    val home = instance ?: return false
    val own = home.host?.lowercase() ?: return false
    val host = url.host?.lowercase() ?: return false
    if (url.scheme?.lowercase() != home.scheme?.lowercase()) return false
    if (host == own) return url.port == home.port
    val labels = own.split(".")
    if (labels.size <= 2) return false
    val parent = labels.drop(1).joinToString(".")
    return url.port == -1 && (host == "accounts.$parent" || host == "clerk.$parent")
  }

  /** Hands an address to the system: a web page to the browser, else only mail, phone and messages. */
  private fun openOutside(url: Uri) {
    if (url.scheme?.lowercase() !in setOf("http", "https", "mailto", "tel", "sms")) return
    // None for a moment while a turned phone rebuilds it. The person taps again.
    val activity = runCatching { AndroidHost.activity }.getOrNull() ?: return
    val intent = Intent(Intent.ACTION_VIEW, url).addCategory(Intent.CATEGORY_BROWSABLE)
    try {
      activity.startActivity(intent)
    } catch (_: ActivityNotFoundException) {
      // Nothing here opens it, a tablet asked to call say.
    }
  }

  /** Says why a page went nowhere: signing in with Google leaves for a site this view won't show. */
  private fun sayBlocked(url: Uri) {
    val host = url.host ?: return
    val note = if (signingIn) "Sign in with an email code." else null
    PageDialog(host + " doesn’t open in this app.", note).show()
  }

  /**
   * Whether the person's last tap was on a link, which to a phone number or an address has a type of
   * its own. A script that leaves after a tap on a button, as "Continue with Google" does, isn't one.
   */
  private fun WebView.tappedLink(): Boolean =
    hitTestResult.type in
      setOf(
        WebView.HitTestResult.SRC_ANCHOR_TYPE,
        WebView.HitTestResult.SRC_IMAGE_ANCHOR_TYPE,
        WebView.HitTestResult.PHONE_TYPE,
        WebView.HitTestResult.EMAIL_TYPE,
      )

  private inner class PageClient : WebViewClient() {
    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
      val url = request.url
      val scheme = url.scheme?.lowercase() ?: ""
      val isWeb = scheme in setOf("http", "https", "about", "blob", "data")
      // A frame inside a page may show another site. A new window is decided when it is asked for.
      if (!request.isForMainFrame) return !isWeb
      // The page itself stays on Patchy, through every redirect.
      if (isOwnSite(url)) return false
      if (request.hasGesture() && !request.isRedirect && view.tappedLink()) openOutside(url)
      else if (scheme.startsWith("http")) sayBlocked(url)
      return true
    }

    /**
     * A form sent to another site never reaches the check above, which Android skips for a POST. With
     * nothing in the answer, the page stays as it is.
     */
    override fun shouldInterceptRequest(
      view: WebView,
      request: WebResourceRequest,
    ): WebResourceResponse? {
      val url = request.url
      if (!request.isForMainFrame || isOwnSite(url)) return null
      post { sayBlocked(url) }
      return WebResourceResponse("text/plain", "utf-8", 204, "No Content", emptyMap(), ByteArrayInputStream(ByteArray(0)))
    }

    override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
      val address = Uri.parse(url)
      if (!isOwnSite(address)) {
        // A POST that Patchy's own server sends on is asked about nowhere above. Its page goes no further.
        view.stopLoading()
        view.post { if (view.canGoBack()) view.goBack() else requested?.let(view::loadUrl) }
        return sayBlocked(address)
      }
      downloads.abandon()
      loading = true
      report()
    }

    override fun onPageCommitVisible(view: WebView, url: String) {
      painted = true
    }

    override fun onPageFinished(view: WebView, url: String) {
      loading = false
      report()
    }

    override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) {
      val address = Uri.parse(url)
      if (!isOwnSite(address)) return
      val home = address.host?.lowercase() == instance?.host?.lowercase()
      // Back from a page would otherwise lead into the sign-in, which sends the person forward again.
      if (signingIn && home) view.clearHistory()
      signingIn = !home
      report()
    }

    override fun onReceivedError(
      view: WebView,
      request: WebResourceRequest,
      error: WebResourceError,
    ) {
      // A cancelled load, or one that became a download, isn't a failure.
      if (request.isForMainFrame && error.description != "net::ERR_ABORTED") {
        fail(error.description.toString())
      }
    }

    override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: SslError) {
      handler.cancel()
      if (error.url == view.url || error.url == requested) fail("The connection isn’t secure.")
    }

    /** The web view can't be used again. One that dies before it shows a page isn't tried twice. */
    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
      if (view !== webView) return true
      val address = view.url ?: requested
      val shown = painted
      downloads.abandon()
      removeView(view)
      view.destroy()
      webView = newWebView()
      instance?.let { downloads.listen(webView, it) }
      if (shown && address != null) webView.loadUrl(address) else fail("The page stopped.")
      return true
    }
  }

  // endregion
  // region Windows, dialogs and files

  private inner class PageChrome : WebChromeClient() {
    override fun onReceivedTitle(view: WebView, title: String?) = report()

    /** A page asking for a new window: one of Patchy's own opens here, any other in the browser. */
    override fun onCreateWindow(
      view: WebView,
      isDialog: Boolean,
      isUserGesture: Boolean,
      resultMsg: Message,
    ): Boolean {
      // A tool can't ask: its frame's sandbox allows no windows. Patchy's own page asks the person first.
      if (!isUserGesture) return false
      val tappedLink = view.tappedLink()
      // Android names the address only to the new window, so this one reads it and goes.
      val asked = WebView(context)
      asked.settings.blockNetworkLoads = true
      asked.webViewClient =
        object : WebViewClient() {
          override fun shouldOverrideUrlLoading(
            window: WebView,
            request: WebResourceRequest,
          ): Boolean {
            val url = request.url
            if (isOwnSite(url)) webView.loadUrl(url.toString())
            // A tool's button may open a web page, but not place a call.
            else if (tappedLink || url.scheme?.lowercase()?.startsWith("http") == true) openOutside(url)
            return true
          }

          override fun onRenderProcessGone(window: WebView, detail: RenderProcessGoneDetail) = true
        }
      // Long after it has asked, if it ever does.
      main.postDelayed(asked::destroy, 10_000)
      (resultMsg.obj as WebView.WebViewTransport).webView = asked
      resultMsg.sendToTarget()
      return true
    }

    // Headed by who is asking, so a page's dialog never reads as the app's own.
    override fun onJsAlert(view: WebView, url: String, message: String, result: JsResult): Boolean {
      PageDialog(Uri.parse(url).host ?: "", message, onClose = { result.confirm() }).show()
      return true
    }

    override fun onJsConfirm(view: WebView, url: String, message: String, result: JsResult): Boolean {
      PageDialog(
        Uri.parse(url).host ?: "",
        message,
        onClose = { result.cancel() },
        onConfirm = { result.confirm() },
      ).show()
      return true
    }

    override fun onJsPrompt(
      view: WebView,
      url: String,
      message: String,
      defaultValue: String?,
      result: JsPromptResult,
    ): Boolean {
      PageDialog(
        Uri.parse(url).host ?: "",
        message,
        onClose = { result.cancel() },
        onConfirm = { text -> result.confirm(text) },
        input = defaultValue ?: "",
      ).show()
      return true
    }

    override fun onShowFileChooser(
      view: WebView,
      callback: ValueCallback<Array<Uri>>,
      params: FileChooserParams,
    ): Boolean {
      // The page asks for nothing more until this is answered, so an older question is answered first.
      picker?.cancel()
      val several = params.mode == FileChooserParams.MODE_OPEN_MULTIPLE
      val asked =
        FilePicker(several) { files ->
          picker = null
          callback.onReceiveValue(files.toTypedArray().takeIf { it.isNotEmpty() })
        }
      picker = asked
      asked.open(params.acceptTypes.orEmpty().flatMap { it.split(",") }.mapNotNull(::mimeType))
      return true
    }
  }

  private var picker: FilePicker? = null

  /** `.csv` or `text/csv`, as a page may write either. */
  private fun mimeType(accepted: String): String? {
    val type = accepted.trim().lowercase()
    if (type.startsWith(".")) {
      return MimeTypeMap.getSingleton().getMimeTypeFromExtension(type.drop(1))
    }
    return type.takeIf { "/" in it }
  }

  // endregion
  // region The view

  @SuppressLint("SetJavaScriptEnabled")
  private fun newWebView(): WebView {
    val debuggable = context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0
    WebView.setWebContentsDebuggingEnabled(debuggable)
    val view = WebView(context)
    // Android's renderer crashes on a web view with nothing of it to draw (GLFunctorDrawable). With its own
    // layer, no screen around it that slides or rounds its corners can leave it that way. See onLayout too.
    view.setLayerType(View.LAYER_TYPE_HARDWARE, null)
    view.setBackgroundColor(pageBackground)
    view.settings.apply {
      javaScriptEnabled = true
      domStorageEnabled = true
      setSupportMultipleWindows(true)
      useWideViewPort = true
      loadWithOverviewMode = true
      builtInZoomControls = true
      displayZoomControls = false
      mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
      allowFileAccess = false
      allowContentAccess = false
    }
    view.webViewClient = PageClient()
    view.webChromeClient = PageChrome()
    view.setDownloadListener { url, _, disposition, type, _ ->
      downloads.save(view, url, disposition, type)
    }
    painted = false
    loading = false
    addView(view, LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT))
    return view
  }

  /** In a sheet, a drag scrolls the page. The sheet closes from its handle and header. */
  override fun dispatchTouchEvent(event: MotionEvent): Boolean {
    if (event.actionMasked == MotionEvent.ACTION_DOWN) parent?.requestDisallowInterceptTouchEvent(true)
    return super.dispatchTouchEvent(event)
  }

  /** Kept from the web view, which would leave the same room for the keyboard a second time. */
  override fun dispatchApplyWindowInsets(insets: WindowInsets): WindowInsets {
    post(::fitBottom)
    return insets
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    super.onLayout(changed, left, top, right, bottom)
    // A turned phone lays the page out with no size first, and without one it gets no layer of its own.
    val sized = webView.width > 0 && webView.height > 0
    webView.visibility = if (sized) VISIBLE else INVISIBLE
    if (changed) post(::fitBottom)
  }

  /** Ends the page above the system's bar and the keyboard, whichever reaches higher. */
  private fun fitBottom() {
    val insets = ViewCompat.getRootWindowInsets(this) ?: return
    val covered = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime()).bottom
    val spot = IntArray(2).also(::getLocationInWindow)
    val next = max(0, covered - (rootView.height - spot[1] - height))
    if (next == paddingBottom) return
    setPadding(0, 0, 0, next)
    // The renderer lays its views out itself, so nothing above measures this one again.
    measure(
      MeasureSpec.makeMeasureSpec(width, MeasureSpec.EXACTLY),
      MeasureSpec.makeMeasureSpec(height, MeasureSpec.EXACTLY),
    )
    layout(left, top, right, bottom)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    findViewTreeOnBackPressedDispatcherOwner()?.onBackPressedDispatcher?.addCallback(back)
    webView.onResume()
  }

  override fun onDetachedFromWindow() {
    back.remove()
    webView.onPause()
    CookieManager.getInstance().flush()
    super.onDetachedFromWindow()
    endOnceLeft()
  }

  /**
   * Ends the page once its screen is gone for good, or its scripts would run on. A screen sliding away
   * still shows it, a turned phone takes it off the screen and brings it back, and a file on its way
   * out of it comes first.
   */
  fun endOnceLeft() {
    main.post {
      if (onNavigation != null || isAttachedToWindow || downloads.busy) return@post
      picker?.cancel()
      removeView(webView)
      webView.destroy()
    }
  }

  /** A screen over this one takes Back itself. */
  override fun onVisibilityAggregated(isVisible: Boolean) {
    super.onVisibilityAggregated(isVisible)
    back.isEnabled = isVisible && webView.canGoBack()
  }

  private companion object {
    val main = Handler(Looper.getMainLooper())
  }
}
