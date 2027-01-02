package com.margelo.nitro.app.patchyviews

import android.content.DialogInterface
import android.content.res.ColorStateList
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.TextView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.shape.MaterialShapeDrawable
import com.margelo.nitro.app.patchydesktopuikit.PatchyDesktopMenuStyle
import com.margelo.nitro.renderer.AndroidHost

/**
 * A page's dialog, in the colors of the app's own. Exactly one of [onClose] and [onConfirm] runs, as
 * the page's script waits for it. Without [onConfirm] it only says something.
 */
internal class PageDialog(
  private val title: String,
  private val message: String?,
  private val onClose: () -> Unit = {},
  private val onConfirm: ((text: String) -> Unit)? = null,
  private val input: String? = null,
) {
  fun show() {
    val activity = runCatching { AndroidHost.activity }.getOrNull() ?: return onClose()
    val style = PatchyDesktopMenuStyle.resolve(activity)
    val field =
      input?.let { text ->
        EditText(activity).apply {
          setText(text)
          setTextColor(style.foreground)
          setSingleLine()
        }
      }
    val builder = MaterialAlertDialogBuilder(activity).setTitle(title).setMessage(message)
    if (field != null) {
      val side = (24 * activity.resources.displayMetrics.density).toInt()
      builder.setView(FrameLayout(activity).apply { setPadding(side, 0, side, 0); addView(field) })
    }
    var confirmed = false
    builder.setPositiveButton(android.R.string.ok) { _, _ -> confirmed = true }
    if (onConfirm != null) builder.setNegativeButton(android.R.string.cancel, null)
    val dialog = builder.create()
    // A turned phone rebuilds the screen and takes the dialog with it, without a word to the page.
    val leaving = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_DESTROY) dialog.dismiss() }
    activity.lifecycle.addObserver(leaving)
    dialog.setOnDismissListener {
      activity.lifecycle.removeObserver(leaving)
      if (confirmed && onConfirm != null) onConfirm.invoke(field?.text?.toString() ?: "") else onClose()
    }
    (builder.background as? MaterialShapeDrawable)?.apply {
      fillColor = ColorStateList.valueOf(style.background)
      elevation = 0f
    }
    dialog.show()
    dialog.findViewById<TextView>(androidx.appcompat.R.id.alertTitle)?.setTextColor(style.foreground)
    dialog.findViewById<TextView>(android.R.id.message)?.setTextColor(style.muted)
    for (which in intArrayOf(DialogInterface.BUTTON_POSITIVE, DialogInterface.BUTTON_NEGATIVE)) {
      dialog.getButton(which)?.setTextColor(style.accent)
    }
  }
}
