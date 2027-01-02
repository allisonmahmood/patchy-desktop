package com.margelo.nitro.app.patchyviews

import android.app.Activity
import android.app.Application
import android.content.ActivityNotFoundException
import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitroui.runtime.NitroActivity

/**
 * Asks the person for files, once, and always answers: with none when they choose none.
 *
 * A phone turned while it shows the picker rebuilds the app's screen, and the files go to the new one.
 * NitroActivity gives that one no saved state and tells its views about it only once it is laid out,
 * which is after the files came. So this listens from the moment it is created, and brings the request.
 */
internal class FilePicker(
  private val several: Boolean,
  private val onAnswer: (List<Uri>) -> Unit,
) : Application.ActivityLifecycleCallbacks {
  private val request = Bundle()
  private var launcher: ActivityResultLauncher<Array<String>>? = null

  fun open(types: List<String>) {
    // None for a moment while a turned phone rebuilds it.
    val activity = runCatching { AndroidHost.activity }.getOrNull() ?: return answer(emptyList())
    listen(activity)
    try {
      launcher?.launch(types.ifEmpty { listOf("*/*") }.toTypedArray())
    } catch (_: ActivityNotFoundException) {
      return answer(emptyList())
    }
    activity.activityResultRegistry.onSaveInstanceState(request)
    activity.application.registerActivityLifecycleCallbacks(this)
  }

  /** Takes the question back, as far as the page is concerned. */
  fun cancel() = answer(emptyList())

  private fun listen(activity: ComponentActivity) {
    val registry = activity.activityResultRegistry
    launcher =
      if (several) {
        registry.register(KEY, ActivityResultContracts.OpenMultipleDocuments(), ::answer)
      } else {
        registry.register(KEY, ActivityResultContracts.OpenDocument()) { answer(listOfNotNull(it)) }
      }
  }

  private var answered = false

  private fun answer(files: List<Uri>) {
    if (answered) return
    answered = true
    launcher?.unregister()
    // It holds on to the screen it was made for.
    launcher = null
    (AndroidHost.context.applicationContext as Application).unregisterActivityLifecycleCallbacks(this)
    onAnswer(files)
  }

  override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {
    if (activity !is NitroActivity) return
    activity.activityResultRegistry.onRestoreInstanceState(request)
    listen(activity)
  }

  override fun onActivityStarted(activity: Activity) {}

  override fun onActivityResumed(activity: Activity) {}

  override fun onActivityPaused(activity: Activity) {}

  override fun onActivityStopped(activity: Activity) {}

  override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}

  override fun onActivityDestroyed(activity: Activity) {}

  private companion object {
    const val KEY = "patchy_page_files"
  }
}
