package com.margelo.nitro.app.patchyviews

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.util.Log
import androidx.core.app.ServiceCompat

/**
 * Keeps the app running while a sign-in page is over it. Android freezes an app within a minute of
 * another covering it, say while the person fetches a code from their mail, and then the page's answer
 * waits on a listener that can't take it. Android asks for the notification.
 */
class SignInService : Service() {
  override fun onBind(intent: Intent?) = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    getSystemService(NotificationManager::class.java)
      .createNotificationChannel(NotificationChannel(CHANNEL, "Signing in", NotificationManager.IMPORTANCE_LOW))
    val notification =
      Notification.Builder(this, CHANNEL)
        .setContentTitle("Waiting for your sign-in")
        .setSmallIcon(resources.getIdentifier("agent_activity_mark", "drawable", packageName))
        .setOngoing(true)
        .build()
    val type =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
      } else {
        0
      }
    // Refused once the person has left the app for good, which would otherwise end the app.
    runCatching { ServiceCompat.startForeground(this, NOTIFICATION, notification, type) }.onFailure {
      Log.w("PatchySignIn", "Android won't keep the app running for this sign-in.", it)
      stopSelf()
    }
    return START_NOT_STICKY
  }

  companion object {
    private const val CHANNEL = "patchy-sign-in"
    private const val NOTIFICATION = 7301

    /** Only while the app is in front. Without it a sign-in still works, if it is a quick one. */
    fun start(context: Context) {
      runCatching { context.startService(Intent(context, SignInService::class.java)) }
    }

    fun stop(context: Context) {
      context.stopService(Intent(context, SignInService::class.java))
    }
  }
}
