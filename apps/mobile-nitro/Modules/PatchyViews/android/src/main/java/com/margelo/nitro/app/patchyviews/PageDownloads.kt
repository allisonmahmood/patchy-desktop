package com.margelo.nitro.app.patchyviews

import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.util.Base64
import android.view.View
import android.webkit.CookieManager
import android.webkit.MimeTypeMap
import android.webkit.URLUtil
import android.webkit.WebView
import androidx.core.content.FileProvider
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.URLUtilCompat
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.google.android.material.snackbar.Snackbar
import com.margelo.nitro.renderer.AndroidHost
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID
import java.util.concurrent.Executors
import org.json.JSONObject

/**
 * Saves what a page downloads to the device's Downloads, as an Android browser does. iOS offers its
 * share sheet instead, which is where a file goes there.
 *
 * Android hands over only an address. Most of a tool's files are a `blob:`, which nothing outside the
 * page can read, and the page's own policy stops a script from fetching it. So a script keeps each
 * Blob and each download's name as the page makes them, and passes the one asked for over in pieces,
 * the next once the last is written.
 */
internal class PageDownloads(private val page: View) {
  /** Each file the page still has a part in, by its id. Only the main thread touches these. */
  private val incoming = HashMap<String, Incoming>()
  private var heard: WebView? = null
  private var heardFrom: Uri? = null

  /** Runs once the last of them is over. */
  var onIdle: () -> Unit = {}
  val busy: Boolean get() = incoming.isNotEmpty()

  private class Incoming(val type: String?) {
    /** Known before any of it comes. */
    var name = ""

    /** Both belong to the files thread. */
    var file: SavedFile? = null
    var over = false
  }

  /** Before the page loads, and only for pages of [instance] itself. */
  fun listen(view: WebView, instance: Uri) {
    if (!supported || (heard === view && heardFrom == instance)) return
    if (heard === view) WebViewCompat.removeWebMessageListener(view, CHANNEL)
    heard = view
    heardFrom = instance
    val port = if (instance.port == -1) "" else ":${instance.port}"
    val origins = setOf("${instance.scheme}://${instance.host}$port")
    WebViewCompat.addWebMessageListener(view, CHANNEL, origins) { _, message, _, isMainFrame, reply ->
      if (!isMainFrame || message.type != WebMessageCompat.TYPE_STRING) return@addWebMessageListener
      runCatching { JSONObject(message.data ?: "") }.getOrNull()?.let { receive(it, reply) }
    }
    WebViewCompat.addDocumentStartJavaScript(view, KEEP_BLOBS, origins)
  }

  fun save(view: WebView, url: String, disposition: String?, type: String?) {
    val quoted = JSONObject.quote(url)
    val agent = view.settings.userAgentString
    val id = UUID.randomUUID().toString()
    incoming[id] = Incoming(type)
    view.evaluateJavascript("globalThis.__patchyFiles?.name($quoted) ?? ''") { answer ->
      val current = incoming[id] ?: return@evaluateJavascript
      val given = runCatching { JSONObject("{\"name\":$answer}").getString("name") }.getOrDefault("")
      val name = fileName(given, url, disposition, type)
      current.name = name
      if (!url.startsWith("blob:")) {
        take(id)
        fetches.execute { finish(runCatching { fetch(url, name, type, agent) }) }
        return@evaluateJavascript
      }
      view.evaluateJavascript("!!globalThis.__patchyFiles?.send($quoted, '$id')") { sending ->
        if (sending != "true") giveUp(id)
      }
    }
  }

  /** The page that was passing these over is gone, so no more of them comes. */
  fun abandon() = incoming.keys.toList().forEach(::giveUp)

  private fun giveUp(id: String) {
    val lost = take(id) ?: return
    files.execute { drop(lost) }
    fail()
  }

  private fun take(id: String): Incoming? {
    val taken = incoming.remove(id) ?: return null
    if (incoming.isEmpty()) onIdle()
    return taken
  }

  private fun receive(message: JSONObject, reply: JavaScriptReplyProxy) {
    val id = message.optString("id")
    val current = incoming[id] ?: return
    val data = message.optString("data")
    when (message.optString("kind")) {
      "piece" ->
        files.execute {
          if (current.over) return@execute
          try {
            val file = current.file ?: SavedFile.create(context, current.name, current.type).also { current.file = it }
            file.stream.write(Base64.decode(data, Base64.DEFAULT))
            main.post { reply.postMessage(written(id, more = true)) }
          } catch (_: Exception) {
            main.post {
              reply.postMessage(written(id, more = false))
              giveUp(id)
            }
          }
        }
      "done" -> {
        take(id)
        files.execute {
          if (current.over) return@execute
          finish(
            runCatching {
              // An empty file sends no pieces.
              current.file ?: SavedFile.create(context, current.name, current.type)
            },
          )
        }
      }
      else -> giveUp(id)
    }
  }

  private fun written(id: String, more: Boolean) = JSONObject().put("id", id).put("more", more).toString()

  /** Follows redirects itself, so each host gets its own cookies and never another's. */
  private fun fetch(address: String, name: String, type: String?, agent: String): SavedFile {
    val cookies = CookieManager.getInstance()
    var url = URL(address)
    repeat(6) {
      if (url.protocol != "https" && url.protocol != "http") throw IOException("Not a web address.")
      val connection = url.openConnection() as HttpURLConnection
      try {
        connection.instanceFollowRedirects = false
        connection.connectTimeout = 15_000
        connection.readTimeout = 30_000
        connection.setRequestProperty("User-Agent", agent)
        cookies.getCookie(url.toString())?.let { connection.setRequestProperty("Cookie", it) }
        for ((header, values) in connection.headerFields) {
          if (header.equals("Set-Cookie", ignoreCase = true)) values.forEach { cookies.setCookie(url.toString(), it) }
        }
        val next = connection.getHeaderField("Location")
        if (connection.responseCode in 300..399 && next != null) {
          url = URL(url, next)
          return@repeat
        }
        if (connection.responseCode !in 200..299) throw IOException("HTTP ${connection.responseCode}")
        return connection.inputStream.use { SavedFile.from(context, name, type, it) }
      } finally {
        connection.disconnect()
      }
    }
    throw IOException("Too many redirects.")
  }

  private fun drop(file: Incoming) {
    file.over = true
    file.file?.discard()
  }

  private fun finish(saved: Result<SavedFile>) {
    val file =
      saved.mapCatching { it.apply { close() } }.getOrElse {
        saved.getOrNull()?.discard()
        return fail()
      }
    main.post {
      if (!file.inDownloads) return@post share(file)
      say("Saved ${file.name} to Downloads") { setAction("Open") { open(file, Intent.ACTION_VIEW) } }
    }
  }

  private fun fail() {
    main.post { say("Couldn’t save the file") }
  }

  /** Over the page, or over the app once the person has left it. */
  private fun say(text: String, more: Snackbar.() -> Unit = {}) {
    val over =
      if (page.isAttachedToWindow) page
      else runCatching { AndroidHost.activity }.getOrNull()?.findViewById(android.R.id.content) ?: return
    Snackbar.make(over, text, Snackbar.LENGTH_LONG).apply(more).show()
  }

  /** Android 9 and older ask for a permission to write to Downloads, so there it is shared instead. */
  private fun share(file: SavedFile) = open(file, Intent.ACTION_SEND)

  private fun open(file: SavedFile, action: String) {
    val intent =
      Intent(action).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION).apply {
        if (action == Intent.ACTION_SEND) setType(file.type).putExtra(Intent.EXTRA_STREAM, file.uri)
        else setDataAndType(file.uri, file.type)
      }
    runCatching { AndroidHost.activity.startActivity(Intent.createChooser(intent, file.name)) }
  }

  private val context: Context get() = page.context.applicationContext

  private fun fileName(given: String, url: String, disposition: String?, type: String?): String {
    val name =
      disposition?.let(URLUtilCompat::getFilenameFromContentDisposition)
        ?: given.ifEmpty { URLUtil.guessFileName(url.removePrefix("blob:"), disposition, type) }
    // The name is the page's, so it can't choose a folder.
    return name.replace(Regex("[/\\\\:*?\"<>|\\p{Cntrl}]"), "_").trimStart('.').take(120).ifBlank { "download" }
  }

  companion object {
    private val main = Handler(Looper.getMainLooper())
    private val files = Executors.newSingleThreadExecutor(::daemon)
    /** Apart from the others, which a slow server would hold up. */
    private val fetches = Executors.newCachedThreadPool(::daemon)
    private const val CHANNEL = "__patchyFilesPort"

    private fun daemon(work: Runnable) = Thread(work, "patchy-page-files").apply { isDaemon = true }

    private val supported: Boolean
      get() =
        WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) &&
          WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)

    private const val KEEP_BLOBS =
      """
      (() => {
        if (window !== top) return;
        const port = globalThis.$CHANNEL;
        const blobs = new Map(), names = new Map(), written = new Map();
        port.onmessage = (event) => {
          const { id, more } = JSON.parse(event.data);
          written.get(id)?.(more);
        };
        const { createObjectURL, revokeObjectURL } = URL;
        URL.createObjectURL = (object) => {
          const url = createObjectURL.call(URL, object);
          if (object instanceof Blob) blobs.set(url, object);
          return url;
        };
        URL.revokeObjectURL = (url) => {
          revokeObjectURL.call(URL, url);
          // A page lets go as soon as the download starts, which is before this app asks for it.
          setTimeout(() => { blobs.delete(url); names.delete(url); }, 60000);
        };
        addEventListener("click", (event) => {
          const link = event.target instanceof Element ? event.target.closest("a[download]") : null;
          if (link) names.set(link.href, link.download);
        }, true);
        const base64 = (blob) => new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(blob);
        });
        const send = async (blob, id) => {
          const step = 1 << 20;
          for (let at = 0; at < blob.size; at += step) {
            const data = await base64(blob.slice(at, at + step));
            const taken = new Promise((resolve) => written.set(id, resolve));
            port.postMessage(JSON.stringify({ id, kind: "piece", data }));
            const more = await taken;
            written.delete(id);
            if (!more) return;
          }
          port.postMessage(JSON.stringify({ id, kind: "done" }));
        };
        Object.defineProperty(globalThis, "__patchyFiles", { value: Object.freeze({
          name: (url) => names.get(url) ?? "",
          send: (url, id) => {
            const blob = blobs.get(url);
            if (blob === undefined) return false;
            send(blob, id).catch(() => port.postMessage(JSON.stringify({ id, kind: "failed" })));
            return true;
          },
        }) });
      })();
      """
  }
}

/** One file being written. It shows up in Downloads only once it is whole. */
private class SavedFile(
  private val context: Context,
  val name: String,
  val type: String,
  val uri: Uri,
  val stream: OutputStream,
  val inDownloads: Boolean,
) {
  fun close() {
    stream.close()
    if (!inDownloads) return
    val whole = ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }
    context.contentResolver.update(uri, whole, null, null)
  }

  fun discard() {
    runCatching { stream.close() }
    runCatching { context.contentResolver.delete(uri, null, null) }
  }

  companion object {
    fun from(context: Context, name: String, type: String?, body: InputStream): SavedFile {
      val file = create(context, name, type)
      try {
        body.copyTo(file.stream)
      } catch (error: Exception) {
        file.discard()
        throw error
      }
      return file
    }

    fun create(context: Context, name: String, given: String?): SavedFile {
      // The name decides: Android adds an ending of its own to a name that disagrees with its type.
      val extension = name.substringAfterLast('.', "").lowercase()
      val type =
        MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension)
          ?: given?.substringBefore(';')?.trim()?.takeIf { extension.isEmpty() && it.isNotEmpty() }
          ?: "application/octet-stream"
      val resolver = context.contentResolver
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        val row =
          ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, name)
            put(MediaStore.MediaColumns.MIME_TYPE, type)
            put(MediaStore.MediaColumns.IS_PENDING, 1)
          }
        val uri =
          resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, row)
            ?: throw IOException("Downloads isn't available.")
        val stream =
          runCatching { resolver.openOutputStream(uri) }.getOrNull()
            ?: run {
              resolver.delete(uri, null, null)
              throw IOException("Downloads can't be written.")
            }
        return SavedFile(context, name, type, uri, stream, inDownloads = true)
      }
      val folder = File(context.cacheDir, "patchy-desktop/shared/${UUID.randomUUID()}").apply { mkdirs() }
      val file = File(folder, name)
      val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
      return SavedFile(context, name, type, uri, file.outputStream(), inDownloads = false)
    }
  }
}
