package com.margelo.nitro.app.patchyviews

import android.app.Activity
import android.app.Application
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.SystemClock
import androidx.browser.customtabs.CustomTabsIntent
import androidx.lifecycle.withResumed
import com.margelo.nitro.core.Promise
import com.margelo.nitro.renderer.AndroidHost
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.Collections
import java.util.concurrent.Executors
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

class HybridPatchySignIn : HybridPatchySignInSpec() {
  /** The address the page came back to, or null once the person closed it. */
  private val answer = CompletableDeferred<String?>()

  override fun open(page: String, redirectUri: String, state: String): Promise<String?> =
    Promise.async {
      val address = Uri.parse(page)
      val redirect = Uri.parse(redirectUri)
      if (address.scheme !in setOf("http", "https") || redirect.port !in 1..65535) {
        throw IllegalArgumentException("The sign-in page's address can't be opened.")
      }
      val listener = SignInListener(redirect, state) { answer.complete(it) }
      try {
        // Before the page opens, so an answer always has somewhere to go.
        withContext(Dispatchers.IO) { listener.start() }
        if (!answer.isCompleted) show(address) else answer.await()
      } finally {
        listener.stop()
      }
    }

  override fun cancel() {
    answer.complete(null)
  }

  /**
   * The page in the browser's own tab over the app, with the browser's sign-ins. Android never says
   * that the tab closed, only that the app is in front again.
   */
  private suspend fun show(page: Uri): String? = coroutineScope {
    val app = AndroidHost.context.applicationContext as Application
    val returns = Returns { launch { delay(CLOSING_MS); answer.complete(null) } }
    val asked = SystemClock.elapsedRealtime()
    var opened = false
    try {
      withContext(Dispatchers.Main) {
        val activity = AndroidHost.activity
        // Android opens nothing for an app the person left while the computer got the address.
        activity.withResumed {
          if (SystemClock.elapsedRealtime() - asked > LONGEST_MS) answer.complete(null)
          if (answer.isCompleted) return@withResumed
          opened = true
          SignInService.start(app)
          app.registerActivityLifecycleCallbacks(returns)
          CustomTabsIntent.Builder()
            .setShowTitle(true)
            .setShareState(CustomTabsIntent.SHARE_STATE_OFF)
            .build()
            .launchUrl(activity, page)
        }
      }
      val reached = withTimeoutOrNull(LONGEST_MS) { answer.await() }
      if (opened) withContext(Dispatchers.Main) { closeTab() }
      reached
    } finally {
      app.unregisterActivityLifecycleCallbacks(returns)
      SignInService.stop(app)
      coroutineContext.cancelChildren()
    }
  }

  /** The tab sits on top of the app's own screen, so coming to the front closes it. */
  private fun closeTab() {
    val activity = runCatching { AndroidHost.activity }.getOrNull() ?: return
    if (activity.hasWindowFocus()) return
    activity.startActivity(
      Intent(activity, activity.javaClass)
        .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
    )
  }

  companion object : HybridPatchySignInSpec.Companion {
    /** An answer can arrive just as the tab closes, and counts. */
    private const val CLOSING_MS = 700L

    /** The computer drops an attempt after ten minutes. */
    private const val LONGEST_MS = 10 * 60 * 1000L

    override fun constructor() = HybridPatchySignIn()
  }
}

/** Calls [back] when the app's screen is in front again after something covered it. */
private class Returns(private val back: () -> Unit) : Application.ActivityLifecycleCallbacks {
  private var covered = false

  override fun onActivityPaused(activity: Activity) {
    covered = true
  }

  override fun onActivityResumed(activity: Activity) {
    if (covered) back()
  }

  override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {}

  override fun onActivityStarted(activity: Activity) {}

  override fun onActivityStopped(activity: Activity) {}

  override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}

  override fun onActivityDestroyed(activity: Activity) {}
}

/**
 * Waits on this device alone for the sign-in's answer. Any app here can connect, so only a request
 * for [redirect] that carries this sign-in's [state] counts. The port is taken before the page opens,
 * so no other app can be listening on it.
 */
private class SignInListener(
  private val redirect: Uri,
  private val state: String,
  private val onAnswer: (String) -> Unit,
) {
  private val listeners = ArrayList<ServerSocket>()
  private val unanswered: MutableSet<Socket> = Collections.synchronizedSet(HashSet())
  private val work = Executors.newCachedThreadPool { Thread(it, "patchy-sign-in").apply { isDaemon = true } }

  fun start() {
    val hosts = if (redirect.host == "localhost") listOf("127.0.0.1", "::1") else listOf("127.0.0.1")
    for (host in hosts) {
      val listener =
        try {
          ServerSocket(redirect.port, 16, InetAddress.getByName(host))
        } catch (error: IOException) {
          // A device can have no IPv6 at all. A port that is taken is another matter.
          if (host == "::1" && error.message?.contains("EADDRINUSE") != true) continue
          stop()
          throw error
        }
      listeners.add(listener)
      work.execute { accept(listener) }
    }
  }

  fun stop() {
    // First, so a connection that arrives meanwhile is refused below or is among those closed here.
    work.shutdown()
    listeners.forEach { runCatching { it.close() } }
    synchronized(unanswered) { unanswered.forEach { runCatching { it.close() } } }
  }

  private fun accept(listener: ServerSocket) {
    while (!listener.isClosed) {
      val socket = runCatching { listener.accept() }.getOrNull() ?: return
      // A browser can open one early and never send a request on it.
      if (unanswered.size >= MOST_WAITING) {
        runCatching { socket.close() }
        continue
      }
      unanswered.add(socket)
      // Refused once the wait is over.
      runCatching { work.execute { reply(socket) } }.onFailure { socket.close() }
    }
  }

  /** Anything but this sign-in's own answer is turned away, and the wait goes on. */
  private fun reply(socket: Socket) {
    try {
      socket.use {
        it.soTimeout = READ_MS
        val target = readTarget(it) ?: return
        val ours = isAnswer(target)
        val body = if (ours) "Signed in. Go back to Patchy." else "This isn't the sign-in Patchy is waiting for."
        val response =
          listOf(
            "HTTP/1.1 ${if (ours) "200 OK" else "404 Not Found"}",
            "Content-Type: text/plain; charset=utf-8",
            "Content-Length: ${body.toByteArray().size}",
            "Cache-Control: no-store",
            "Referrer-Policy: no-referrer",
            "Connection: close",
            "",
            body,
          )
        // No longer unanswered, so stopping can't cut the reply off.
        if (ours) unanswered.remove(it)
        it.getOutputStream().apply { write(response.joinToString("\r\n").toByteArray()); flush() }
        if (ours) onAnswer("http://${redirect.encodedAuthority}$target")
      }
    } catch (_: IOException) {
      // The browser went away. It asks again when the person does.
    } finally {
      unanswered.remove(socket)
    }
  }

  /** The address a whole GET request asks for. */
  private fun readTarget(socket: Socket): String? {
    val request = StringBuilder()
    val buffer = ByteArray(4096)
    val input = socket.getInputStream()
    while ("\r\n\r\n" !in request) {
      val read = input.read(buffer)
      if (read < 0 || request.length + read > LONGEST_REQUEST) return null
      request.append(String(buffer, 0, read, Charsets.ISO_8859_1))
    }
    val line = request.lineSequence().first().split(" ")
    return if (line.size == 3 && line[0] == "GET") line[1] else null
  }

  private fun isAnswer(target: String): Boolean {
    if (!target.startsWith("/")) return false
    val address = Uri.parse("http://${redirect.encodedAuthority}$target")
    // A form-encoded query writes a space as a plus.
    val query = address.buildUpon().encodedQuery(address.encodedQuery?.replace("+", "%20")).build()
    return address.path == redirect.path && query.getQueryParameters("state") == listOf(state)
  }

  private companion object {
    const val LONGEST_REQUEST = 32 * 1024
    const val MOST_WAITING = 32
    const val READ_MS = 30_000
  }
}
