package com.cityshake.player

import android.os.Bundle
import android.view.ViewGroup
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge

class MainActivity : TauriActivity() {
  // Wry normally destroys the last Rust window and exits the process on swipe.
  // Reattach the same window on the next launch while native audio owns the session.
  private companion object { var retainedWindow: Int? = null }
  private var retainingWindow = false
  private var page: WebView? = null

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    page = webView
  }

  override fun isChangingConfigurations(): Boolean =
    retainingWindow || super.isChangingConfigurations()

  override fun onDestroy() {
    retainingWindow = isFinishing && app.tauri.nativeaudio.NativeAudioRuntime.hasSession()
    if (retainingWindow) {
      retainedWindow = id
      // MIUI terminates the renderer on task removal. Detach it before that
      // happens so Chromium doesn't terminate the native playback process.
      page?.let {
        (it.parent as? ViewGroup)?.removeView(it)
        it.destroy()
      }
      page = null
    }
    super.onDestroy()
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    retainedWindow?.let { intent.putExtra("__wryActivityId", it) }
    retainedWindow = null
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    val content = findViewById<ViewGroup>(android.R.id.content)
    content.setBackgroundColor(0xff141715.toInt())
    WindowCompat.getInsetsController(window, window.decorView).apply {
      isAppearanceLightStatusBars = false
      isAppearanceLightNavigationBars = false
    }
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      val safe = insets.getInsets(WindowInsetsCompat.Type.systemBars() or
        WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
      view.setPadding(safe.left, safe.top, safe.right, safe.bottom)
      WindowInsetsCompat.CONSUMED
    }
    ViewCompat.requestApplyInsets(content)
  }
}
