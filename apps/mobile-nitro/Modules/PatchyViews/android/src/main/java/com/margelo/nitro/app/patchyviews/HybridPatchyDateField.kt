package com.margelo.nitro.app.patchyviews

import android.content.Context
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.icu.text.DateFormat
import android.icu.text.SimpleDateFormat
import android.icu.util.TimeZone
import android.icu.util.ULocale
import android.util.TypedValue
import android.view.Gravity
import android.view.ViewGroup
import android.view.accessibility.AccessibilityNodeInfo
import android.widget.Button
import android.widget.FrameLayout
import android.widget.TextView
import androidx.fragment.app.DialogFragment
import com.google.android.material.datepicker.MaterialDatePicker
import com.google.android.material.timepicker.MaterialTimePicker
import com.google.android.material.timepicker.TimeFormat
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import java.time.Instant
import java.time.LocalDateTime
import java.time.LocalTime
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Date
import java.util.Locale

class HybridPatchyDateField
private constructor(
  private val control: PatchyDateFieldView,
  override val nativeState: ViewState,
) : HybridPatchyDateFieldSpec(), NativeView, ViewOperations by nativeState {
  override var mode: String = "time"
    set(value) {
      field = value
      control.mode = value
    }

  override var value: String = ""
    set(value) {
      field = value
      control.show(value)
    }

  override var dark: Boolean = false
    set(value) {
      field = value
      control.dark = value
    }

  override var locale: String = ""
    set(value) {
      field = value
      control.localeTag = value
    }

  override fun setOnChange(listener: Callback<(value: String) -> Unit>?) {
    control.onChange = listener
  }

  init {
    nativeState.bind(this)
  }

  companion object : HybridPatchyDateFieldSpec.Companion {
    override fun constructor(): HybridPatchyDateField {
      val control = PatchyDateFieldView(AndroidHost.context)
      return HybridPatchyDateField(control, ViewState(control))
    }
  }
}

/**
 * The field iOS draws, opening Material's own day and time dialogs. It is as wide as its text, at the
 * leading edge of the space it is given.
 */
internal class PatchyDateFieldView(context: Context) : FrameLayout(context) {
  var onChange: Callback<(value: String) -> Unit>? = null

  var mode: String = "time"
    set(value) {
      field = value
      draw()
    }

  var dark: Boolean = false
    set(value) {
      field = value
      draw()
    }

  var localeTag: String = ""
    set(value) {
      field = value
      draw()
    }

  private var shown: LocalDateTime? = null
  private val fill = GradientDrawable().apply { cornerRadius = dp(8f) }
  private val text =
    TextView(context).apply {
      gravity = Gravity.CENTER
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f)
      setPadding(dp(11f).toInt(), dp(6f).toInt(), dp(11f).toInt(), dp(6f).toInt())
      maxLines = 1
      background = fill
    }

  init {
    val wrap = ViewGroup.LayoutParams.WRAP_CONTENT
    addView(text, LayoutParams(wrap, wrap, Gravity.CENTER_VERTICAL or Gravity.START))
    setOnClickListener { pick() }
    draw()
  }

  fun show(value: String) {
    shown = runCatching { LocalDateTime.parse(value, wallClock) }.getOrNull() ?: return
    draw()
  }

  private fun dp(value: Float): Float = value * resources.displayMetrics.density

  private val locale: ULocale
    get() = if (localeTag.isEmpty()) ULocale.getDefault() else ULocale.forLanguageTag(localeTag)

  private fun format(skeleton: String): DateFormat =
    DateFormat.getInstanceForSkeleton(skeleton, locale).apply { timeZone = TimeZone.GMT_ZONE }

  private fun draw() {
    fill.setColor(if (dark) 0x3D767680 else 0x1F767680)
    text.setTextColor(if (dark) Color.WHITE else Color.BLACK)
    val at = shown ?: return
    val label = format(if (mode == "date") "yMMMd" else "jm").format(Date.from(at.toInstant(ZoneOffset.UTC)))
    if (text.text == label) return
    text.text = label
    contentDescription = label
    // The renderer lays its views out itself, so a longer text needs this field to do it.
    if (width > 0) {
      measure(
        MeasureSpec.makeMeasureSpec(width, MeasureSpec.EXACTLY),
        MeasureSpec.makeMeasureSpec(height, MeasureSpec.EXACTLY),
      )
      layout(left, top, right, bottom)
    }
  }

  private fun pick() {
    val at = shown ?: return
    val manager = runCatching { AndroidHost.activity }.getOrNull()?.supportFragmentManager ?: return
    if (manager.isStateSaved || manager.findFragmentByTag(PICKER_TAG) != null) return
    val picker: DialogFragment =
      if (mode == "date") {
        // Material counts days in UTC, as the value does.
        val day = at.toLocalDate().atStartOfDay().toInstant(ZoneOffset.UTC).toEpochMilli()
        MaterialDatePicker.Builder.datePicker().setSelection(day).build().apply {
          addOnPositiveButtonClickListener { picked ->
            choose(Instant.ofEpochMilli(picked).atOffset(ZoneOffset.UTC).toLocalDate().atTime(at.toLocalTime()))
          }
        }
      } else {
        val pattern = (format("jm") as? SimpleDateFormat)?.toPattern() ?: ""
        val clock = if ('H' in pattern || 'k' in pattern) TimeFormat.CLOCK_24H else TimeFormat.CLOCK_12H
        MaterialTimePicker.Builder()
          .setTimeFormat(clock)
          .setHour(at.hour)
          .setMinute(at.minute)
          .build()
          .apply {
            addOnPositiveButtonClickListener { choose(at.toLocalDate().atTime(LocalTime.of(hour, minute))) }
          }
      }
    picker.show(manager, PICKER_TAG)
  }

  private fun choose(next: LocalDateTime) {
    shown = next
    draw()
    onChange?.callAndForget(next.format(wallClock))
  }

  override fun onInitializeAccessibilityNodeInfo(info: AccessibilityNodeInfo) {
    super.onInitializeAccessibilityNodeInfo(info)
    info.className = Button::class.java.name
  }

  private companion object {
    const val PICKER_TAG = "patchy_date_field"
    val wallClock: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm", Locale.ROOT)
  }
}
