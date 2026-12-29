package dev.tessera.app

import android.content.Intent
import android.graphics.Color
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Bundle
import android.util.Base64
import android.view.View
import android.webkit.WebView
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ContentInfoCompat
import androidx.core.view.OnReceiveContentListener
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import dev.tessera.background.ConnectionCost
import dev.tessera.background.ShareTarget
import org.json.JSONArray
import org.json.JSONObject

class MainActivity : TauriActivity() {
  // Back goes to the page first. Tauri itself listens for it in the first activity only: in one Android had made anew
  // (another font or display size) the first press left the app.
  override val handleBackNavigation: Boolean = true

  override fun onCreate(savedInstanceState: Bundle?) {
    // Before the window library sees the intent, here and below.
    ShareTarget.receive(this, intent, savedInstanceState != null)
    // Dark chrome with light system-bar icons to match the app.
    enableEdgeToEdge(
      statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
      navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
    )
    super.onCreate(savedInstanceState)
    window.decorView.setBackgroundColor(Color.parseColor("#0b0b0c"))
    // Edge-to-edge windows no longer resize for the keyboard: pad the content
    // by the system bars, display cutout and IME so the composer stays visible.
    val content = findViewById<android.view.View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { v, insets ->
      val types = WindowInsetsCompat.Type.systemBars() or
        WindowInsetsCompat.Type.displayCutout() or
        WindowInsetsCompat.Type.ime()
      val i = insets.getInsets(types)
      v.setPadding(i.left, i.top, i.right, i.bottom)
      WindowInsetsCompat.CONSUMED
    }
  }

  override fun onNewIntent(intent: Intent) {
    ShareTarget.receive(this, intent, false)
    super.onNewIntent(intent)
  }

  private val networkChanges = object : ConnectivityManager.NetworkCallback() {
    override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) = runOnUiThread(cost::changed)
    override fun onLost(network: Network) = runOnUiThread(cost::changed)
  }
  private val cost: ConnectionCost = ConnectionCost({
    runCatching {
      val cm = getSystemService(ConnectivityManager::class.java)
      if (cm?.activeNetwork == null) null else cm.isActiveNetworkMetered
    }.getOrNull()
  }) { listen ->
    runCatching {
      getSystemService(ConnectivityManager::class.java)?.run {
        if (listen) registerDefaultNetworkCallback(networkChanges) else unregisterNetworkCallback(networkChanges)
      }
    }
  }

  override fun onStart() {
    super.onStart()
    cost.shown(true)
  }

  override fun onStop() {
    cost.shown(false)
    super.onStop()
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
      // Only the app's main document can subscribe. No network identifiers
      // leave Android, and the page in a remote browser gets no bridge at all.
      WebViewCompat.addWebMessageListener(webView, "tesseraNetworkCost",
        setOf("http://tauri.localhost", "https://tauri.localhost")) { _, _, _, main, reply ->
        if (main) cost.ask(reply::postMessage)
      }
    }
    // Keyboards insert images (their clipboard, GIFs, stickers) through the
    // platform's receive-content API, which the web view turns down in a text
    // box ("Tessera does not support image pasting here"). Take them here and
    // hand them to the page: the composer adds them like picked files.
    ViewCompat.setOnReceiveContentListener(webView, KeyboardImages.TYPES, KeyboardImages)
  }
}

/** Images a keyboard inserts, to the page as a `tessera:content` event (lib/clipboard.ts). */
private object KeyboardImages : OnReceiveContentListener {
  val TYPES = arrayOf("image/png", "image/jpeg", "image/gif", "image/webp")
  /** The server takes files up to 25 MB. */
  private const val MAX_BYTES = 25 shl 20

  override fun onReceiveContent(view: View, payload: ContentInfoCompat): ContentInfoCompat? {
    // Pastes and drops reach the page through the web view itself.
    if (payload.source != ContentInfoCompat.SOURCE_INPUT_METHOD) return payload
    val split = payload.partition { it.uri != null }
    val images = split.first ?: return split.second
    val clip = images.clip
    val uris = (0 until clip.itemCount).mapNotNull { clip.getItemAt(it).uri }
    val resolver = view.context.applicationContext.contentResolver
    Thread {
      val items = JSONArray()
      for (uri in uris) {
        try {
          val mime = resolver.getType(uri) ?: clip.description.getMimeType(0)
          if (mime !in TYPES) continue
          val bytes = resolver.openInputStream(uri)?.use { s ->
            val out = java.io.ByteArrayOutputStream()
            val buf = ByteArray(64 shl 10)
            while (true) {
              val n = s.read(buf)
              if (n < 0) break
              out.write(buf, 0, n)
              if (out.size() > MAX_BYTES) return@use null
            }
            out.toByteArray()
          } ?: continue
          items.put(JSONObject().put("mime", mime).put("data", Base64.encodeToString(bytes, Base64.NO_WRAP)))
        } catch (e: Exception) {
          android.util.Log.w("Tessera", "couldn't read an inserted image: $e")
        }
      }
      if (items.length() == 0) return@Thread
      val detail = JSONObject().put("items", items).toString()
      view.post {
        (view as WebView).evaluateJavascript(
          "window.dispatchEvent(new CustomEvent('tessera:content',{detail:$detail}))",
          null,
        )
      }
    }.start()
    return split.second
  }
}
