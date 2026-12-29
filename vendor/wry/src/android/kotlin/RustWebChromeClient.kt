// Copyright 2020-2023 Tauri Programme within The Commons Conservancy
// SPDX-License-Identifier: Apache-2.0
// SPDX-License-Identifier: MIT
// Based on Capacitor, Copyright 2015-present Drifty Co., MIT License
// (vendor/wry/LICENSE-CAPACITOR).

@file:Suppress("ObsoleteSdkInt", "RedundantOverride", "QueryPermissionsNeeded", "SimpleDateFormat")

package {{package}}

// taken from https://github.com/ionic-team/capacitor/blob/6658bca41e78239347e458175b14ca8bd5c1d6e8/android/capacitor/src/main/java/com/getcapacitor/BridgeWebChromeClient.java

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.DialogInterface
import android.content.Intent
import android.content.pm.ActivityInfo
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.*
import android.widget.EditText
import androidx.core.content.FileProvider
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import java.io.File
import java.io.IOException
import java.text.SimpleDateFormat
import java.util.*

class RustWebChromeClient(private val activity: WryActivity, private val webViewId: String) : WebChromeClient() {
  private companion object {
    const val PERMISSION_REQUEST_DEFAULT = 0
    const val PERMISSION_REQUEST_ALLOW = 1
    const val PERMISSION_REQUEST_DENY = 2

    // TESSERA: where photos from the camera go, and how long one is kept (see createImageFile).
    const val CAPTURE_DIR = "camera"
    const val CAPTURE_KEEP_MS = 10 * 60 * 1000L
  }

  init {
    // TESSERA: photos the last run left behind.
    cleanCaptures(0)
  }

  /**
   * Render web content in `view`.
   *
   * Both this method and [.onHideCustomView] are required for
   * rendering web content in full screen.
   *
   * @see [](https://developer.android.com/reference/android/webkit/WebChromeClient.onShowCustomView
  ) */
  override fun onShowCustomView(view: View, callback: CustomViewCallback) {
    // TESSERA: upstream turns it down at once, so a page's full-screen button did nothing. Here the
    // view lies over everything, without the system's bars; Back reaches the page as always.
    if (fullView != null) {
      callback.onCustomViewHidden()
      return
    }
    val window = activity.window
    fullView = view
    orientationBefore = activity.requestedOrientation
    view.setBackgroundColor(Color.BLACK)
    view.keepScreenOn = true
    (window.decorView as ViewGroup).addView(view, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      cutoutBefore = window.attributes.layoutInDisplayCutoutMode
      window.attributes = window.attributes.apply { layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES }
    }
    WindowInsetsControllerCompat(window, window.decorView).run {
      systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
      hide(WindowInsetsCompat.Type.systemBars())
    }
    view.requestFocus()
    // A phone turns for what is wider than tall (the page marks it); a tablet or an open Fold doesn't need to.
    if (activity.resources.configuration.smallestScreenWidthDp < 600) {
      pageView()?.evaluateJavascript("!!document.querySelector('[data-turn]')") { turn ->
        if (turn == "true" && fullView === view) activity.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
      }
    }
  }

  // TESSERA: what is full screen now, and what to put back after it.
  private var fullView: View? = null
  private var orientationBefore = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
  private var cutoutBefore = 0
  private fun pageView(): WebView? {
    val content = activity.findViewById<ViewGroup>(android.R.id.content)
    return (0 until content.childCount).firstNotNullOfOrNull { content.getChildAt(it) as? WebView }
  }

  /**
   * Render web content in the original Web View again.
   *
   * Do not remove this method--@see #onShowCustomView(View, CustomViewCallback).
   */
  override fun onHideCustomView() {
    // TESSERA: everything back as it was.
    val view = fullView ?: return
    val window = activity.window
    fullView = null
    (view.parent as? ViewGroup)?.removeView(view)
    activity.requestedOrientation = orientationBefore
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      window.attributes = window.attributes.apply { layoutInDisplayCutoutMode = cutoutBefore }
    }
    WindowInsetsControllerCompat(window, window.decorView).show(WindowInsetsCompat.Type.systemBars())
    pageView()?.requestFocus()
  }

  override fun onPermissionRequest(request: PermissionRequest) {
    val requestedResources = request.resources
    if (requestedResources.isEmpty()) {
      request.deny()
      return
    }

    val allowedResources = ArrayList<String>()
    val defaultResources = ArrayList<String>()

    for (resource in requestedResources) {
      when (onPermissionRequestNative(webViewId, resource)) {
        PERMISSION_REQUEST_DENY -> {}
        PERMISSION_REQUEST_ALLOW -> allowedResources.add(resource)
        PERMISSION_REQUEST_DEFAULT -> defaultResources.add(resource)
      }
    }

    val resources =
      allowedResources.plus(filterKnownPermissions(defaultResources)).toList().toTypedArray()
    grantPermissionRequest(request, resources)
  }

  private fun grantPermissionRequest(request: PermissionRequest, resources: Array<String>) {
    if (resources.isEmpty()) {
      request.deny()
      return
    }

    val isRequestPermissionRequired = Build.VERSION.SDK_INT >= Build.VERSION_CODES.M
    val permissionList = androidPermissionsForResources(resources)
    if (permissionList.isNotEmpty() && isRequestPermissionRequired) {
      val permissions = permissionList.toTypedArray()
      activity.requestPermissions(permissions) { isGranted ->
        if (isGranted == true) {
          request.grant(resources)
        } else {
          request.deny()
        }
      }
    } else {
      request.grant(resources)
    }
  }

  private fun androidPermissionsForResources(resources: Array<String>): MutableList<String> {
    val permissionList: MutableList<String> = ArrayList()
    if (resources.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)) {
      permissionList.add(Manifest.permission.CAMERA)
    }
    if (resources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) {
      permissionList.add(Manifest.permission.MODIFY_AUDIO_SETTINGS)
      permissionList.add(Manifest.permission.RECORD_AUDIO)
    }
    return permissionList
  }

  /**
   * @return one of the PERMISSION_REQUEST_* constants.
   */
  private external fun onPermissionRequestNative(webviewId: String, resource: String): Int

  override fun getDefaultVideoPoster(): Bitmap {
    // Return a transparent bitmap so Chromium doesn't paint its default gray play-button placeholder on <video> elements.
    // Matches react-native-webview's approach — see https://github.com/react-native-webview/react-native-webview/blob/58daac9e2e532ca1dcb49003b86568218b9b2b1d/android/src/main/java/com/reactnativecommunity/webview/RNCWebViewManager.kt
    return Bitmap.createBitmap(50, 50, Bitmap.Config.ARGB_8888)
  }

  /**
   * @return true when Rust denies geolocation; false continues the normal Android permission flow.
   */
  private external fun onGeolocationPermissionRequestNative(webviewId: String, origin: String): Boolean

  /**
   * Show the browser alert modal
   * @param view
   * @param url
   * @param message
   * @param result
   * @return
   */
  override fun onJsAlert(view: WebView, url: String, message: String, result: JsResult): Boolean {
    if (activity.isFinishing) {
      return true
    }
    val builder = AlertDialog.Builder(view.context)
    builder
      .setMessage(message)
      .setPositiveButton(
        "OK"
      ) { dialog: DialogInterface, _: Int ->
        dialog.dismiss()
        result.confirm()
      }
      .setOnCancelListener { dialog: DialogInterface ->
        dialog.dismiss()
        result.cancel()
      }
    val dialog = builder.create()
    dialog.show()
    return true
  }

  /**
   * Show the browser confirm modal
   * @param view
   * @param url
   * @param message
   * @param result
   * @return
   */
  override fun onJsConfirm(view: WebView, url: String, message: String, result: JsResult): Boolean {
    if (activity.isFinishing) {
      return true
    }
    val builder = AlertDialog.Builder(view.context)
    builder
      .setMessage(message)
      .setPositiveButton(
        "OK"
      ) { dialog: DialogInterface, _: Int ->
        dialog.dismiss()
        result.confirm()
      }
      .setNegativeButton(
        "Cancel"
      ) { dialog: DialogInterface, _: Int ->
        dialog.dismiss()
        result.cancel()
      }
      .setOnCancelListener { dialog: DialogInterface ->
        dialog.dismiss()
        result.cancel()
      }
    val dialog = builder.create()
    dialog.show()
    return true
  }

  /**
   * Show the browser prompt modal
   * @param view
   * @param url
   * @param message
   * @param defaultValue
   * @param result
   * @return
   */
  override fun onJsPrompt(
    view: WebView,
    url: String,
    message: String,
    defaultValue: String,
    result: JsPromptResult
  ): Boolean {
    if (activity.isFinishing) {
      return true
    }
    val builder = AlertDialog.Builder(view.context)
    val input = EditText(view.context)
    builder
      .setMessage(message)
      .setView(input)
      .setPositiveButton(
        "OK"
      ) { dialog: DialogInterface, _: Int ->
        dialog.dismiss()
        val inputText1 = input.text.toString().trim { it <= ' ' }
        result.confirm(inputText1)
      }
      .setNegativeButton(
        "Cancel"
      ) { dialog: DialogInterface, _: Int ->
        dialog.dismiss()
        result.cancel()
      }
      .setOnCancelListener { dialog: DialogInterface ->
        dialog.dismiss()
        result.cancel()
      }
    val dialog = builder.create()
    dialog.show()
    return true
  }

  /**
   * Handle the browser geolocation permission prompt
   * @param origin
   * @param callback
   */
  override fun onGeolocationPermissionsShowPrompt(
    origin: String,
    callback: GeolocationPermissions.Callback
  ) {
    super.onGeolocationPermissionsShowPrompt(origin, callback)
    if (onGeolocationPermissionRequestNative(webViewId, origin)) {
      callback.invoke(origin, false, false)
      return
    }

    Logger.debug("onGeolocationPermissionsShowPrompt: DOING IT HERE FOR ORIGIN: $origin")
    val geoPermissions = definedGeolocationPermissions()
    if (geoPermissions.isEmpty()) {
      callback.invoke(origin, false, false)
      return
    }

    if (!PermissionHelper.hasPermissions(activity, geoPermissions)) {
      activity.requestPermissions(geoPermissions) { isGranted ->
        if (isGranted == true) {
          callback.invoke(origin, true, false)
        } else {
          val coarsePermission =
            arrayOf(Manifest.permission.ACCESS_COARSE_LOCATION)
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
            PermissionHelper.hasPermissions(activity, coarsePermission)
          ) {
            callback.invoke(origin, true, false)
          } else {
            callback.invoke(origin, false, false)
          }
        }
      }
    } else {
      // permission is already granted
      callback.invoke(origin, true, false)
      Logger.debug("onGeolocationPermissionsShowPrompt: has required permission")
    }
  }

  private fun filterKnownPermissions(resources: List<String>): Array<String> {
    return resources.filter {
      it == PermissionRequest.RESOURCE_AUDIO_CAPTURE ||
        it == PermissionRequest.RESOURCE_VIDEO_CAPTURE ||
        it == PermissionRequest.RESOURCE_PROTECTED_MEDIA_ID ||
        it == PermissionRequest.RESOURCE_MIDI_SYSEX
    }.toTypedArray()
  }

  private fun definedGeolocationPermissions(): Array<String> {
    val permissions = ArrayList<String>()
    if (PermissionHelper.hasDefinedPermission(activity, Manifest.permission.ACCESS_COARSE_LOCATION)) {
      permissions.add(Manifest.permission.ACCESS_COARSE_LOCATION)
    }
    if (PermissionHelper.hasDefinedPermission(activity, Manifest.permission.ACCESS_FINE_LOCATION)) {
      permissions.add(Manifest.permission.ACCESS_FINE_LOCATION)
    }
    return permissions.toTypedArray()
  }

  override fun onShowFileChooser(
    webView: WebView,
    filePathCallback: ValueCallback<Array<Uri?>?>,
    fileChooserParams: FileChooserParams
  ): Boolean {
    val acceptTypes = listOf(*fileChooserParams.acceptTypes)
    val captureEnabled = fileChooserParams.isCaptureEnabled
    val capturePhoto = captureEnabled && acceptTypes.contains("image/*")
    val captureVideo = captureEnabled && acceptTypes.contains("video/*")
    if (capturePhoto || captureVideo) {
      if (isMediaCaptureSupported) {
        showMediaCaptureOrFilePicker(filePathCallback, fileChooserParams, captureVideo)
      } else {
        val camPermission = arrayOf(Manifest.permission.CAMERA)
        activity.requestPermissions(camPermission) { isGranted ->
          if (isGranted == true) {
            showMediaCaptureOrFilePicker(filePathCallback, fileChooserParams, captureVideo)
          } else {
            Logger.warn(Logger.tags("FileChooser"), "Camera permission not granted")
            filePathCallback.onReceiveValue(null)
          }
        }
      }
    } else {
      showFilePicker(filePathCallback, fileChooserParams)
    }
    return true
  }

  private val isMediaCaptureSupported: Boolean
    get() {
      val permissions = arrayOf(Manifest.permission.CAMERA)
      return PermissionHelper.hasPermissions(activity, permissions) ||
        !PermissionHelper.hasDefinedPermission(activity, Manifest.permission.CAMERA)
    }

  private fun showMediaCaptureOrFilePicker(
    filePathCallback: ValueCallback<Array<Uri?>?>,
    fileChooserParams: FileChooserParams,
    isVideo: Boolean
  ) {
    val isVideoCaptureSupported = true
    val shown = if (isVideo && isVideoCaptureSupported) {
      showVideoCapturePicker(filePathCallback)
    } else {
      showImageCapturePicker(filePathCallback)
    }
    if (!shown) {
      Logger.warn(
        Logger.tags("FileChooser"),
        "Media capture intent could not be launched. Falling back to default file picker."
      )
      showFilePicker(filePathCallback, fileChooserParams)
    }
  }

  private fun showImageCapturePicker(filePathCallback: ValueCallback<Array<Uri?>?>): Boolean {
    val takePictureIntent = Intent(MediaStore.ACTION_IMAGE_CAPTURE)
    if (takePictureIntent.resolveActivity(activity.packageManager) == null) {
      return false
    }
    val (photoFile, imageFileUri) = try {
      val file = createImageFile(activity)
      Pair(file, FileProvider.getUriForFile(activity, activity.packageName + ".fileprovider", file))
    } catch (ex: Exception) {
      Logger.error("Unable to create temporary media capture file: " + ex.message)
      return false
    }
    takePictureIntent.putExtra(MediaStore.EXTRA_OUTPUT, imageFileUri)
    try {
      activity.launchActivityForResult(takePictureIntent) { result ->
        var res: Array<Uri?>? = null
        // TESSERA: a cancelled or empty shot leaves no file behind, and the page
        // is always answered (null = nothing chosen), or the input would stay stuck.
        if (result?.resultCode == Activity.RESULT_OK && photoFile.length() > 0) {
          res = arrayOf(imageFileUri)
        } else {
          photoFile.delete()
        }
        filePathCallback.onReceiveValue(res)
      }
    } catch (e: ActivityNotFoundException) {
      photoFile.delete()
      return false
    }
    return true
  }

  private fun showVideoCapturePicker(filePathCallback: ValueCallback<Array<Uri?>?>): Boolean {
    val takeVideoIntent = Intent(MediaStore.ACTION_VIDEO_CAPTURE)
    if (takeVideoIntent.resolveActivity(activity.packageManager) == null) {
      return false
    }
    activity.launchActivityForResult(takeVideoIntent) { result ->
      var res: Array<Uri?>? = null
      if (result?.resultCode == Activity.RESULT_OK) {
        res = arrayOf(result.data!!.data)
      }
      filePathCallback.onReceiveValue(res)
    }
    return true
  }

  private fun showFilePicker(
    filePathCallback: ValueCallback<Array<Uri?>?>,
    fileChooserParams: FileChooserParams
  ) {
    val intent = fileChooserParams.createIntent()
    if (fileChooserParams.mode == FileChooserParams.MODE_OPEN_MULTIPLE) {
      intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
    }
    if (fileChooserParams.acceptTypes.size > 1 || intent.type!!.startsWith(".")) {
      val validTypes = getValidTypes(fileChooserParams.acceptTypes)
      intent.putExtra(Intent.EXTRA_MIME_TYPES, validTypes)
      if (intent.type!!.startsWith(".")) {
        intent.type = validTypes[0]
      }
    }
    try {
      activity.launchActivityForResult(intent) { result ->
        val res: Array<Uri?>?
        val resultIntent = result?.data
        if (result?.resultCode == Activity.RESULT_OK && resultIntent!!.clipData != null) {
          val numFiles = resultIntent.clipData!!.itemCount
          res = arrayOfNulls(numFiles)
          for (i in 0 until numFiles) {
            res[i] = resultIntent.clipData!!.getItemAt(i).uri
          }
        } else {
          res = FileChooserParams.parseResult(
            result?.resultCode ?: 0,
            resultIntent
          )
        }
        filePathCallback.onReceiveValue(res)
      }
    } catch (e: ActivityNotFoundException) {
      filePathCallback.onReceiveValue(null)
    }
  }

  private fun getValidTypes(currentTypes: Array<String>): Array<String> {
    val validTypes: MutableList<String> = ArrayList()
    val mtm = MimeTypeMap.getSingleton()
    for (mime in currentTypes) {
      if (mime.startsWith(".")) {
        val extension = mime.substring(1)
        val extensionMime = mtm.getMimeTypeFromExtension(extension)
        if (extensionMime != null && !validTypes.contains(extensionMime)) {
          validTypes.add(extensionMime)
        }
      } else if (!validTypes.contains(mime)) {
        validTypes.add(mime)
      }
    }
    val validObj: Array<Any> = validTypes.toTypedArray()
    return Arrays.copyOf(
      validObj, validObj.size,
      Array<String>::class.java
    )
  }

  override fun onConsoleMessage(consoleMessage: ConsoleMessage): Boolean {
    val tag: String = Logger.tags("Console")
    if (consoleMessage.message() != null && isValidMsg(consoleMessage.message())) {
      val msg = String.format(
        "File: %s - Line %d - Msg: %s",
        consoleMessage.sourceId(),
        consoleMessage.lineNumber(),
        consoleMessage.message()
      )
      val level = consoleMessage.messageLevel().name
      if ("ERROR".equals(level, ignoreCase = true)) {
        Logger.error(tag, msg, null)
      } else if ("WARNING".equals(level, ignoreCase = true)) {
        Logger.warn(tag, msg)
      } else if ("TIP".equals(level, ignoreCase = true)) {
        Logger.debug(tag, msg)
      } else {
        Logger.info(tag, msg)
      }
    }
    return true
  }

  private fun isValidMsg(msg: String): Boolean {
    return !(msg.contains("%cresult %c") ||
      msg.contains("%cnative %c") ||
      msg.equals("[object Object]", ignoreCase = true) ||
      msg.equals("console.groupEnd", ignoreCase = true))
  }

  // TESSERA: upstream puts the photo in the app's permanent picture folder and never
  // removes it. Here it goes to the cache folder (the file provider's paths list
  // it as camera/), and photos older than CAPTURE_KEEP_MS are removed each time
  // the camera opens, and all of them when the app starts. The page reads the
  // photo right away, so nothing needs it for longer.
  @Throws(IOException::class)
  private fun createImageFile(activity: Activity): File {
    val storageDir = File(activity.cacheDir, CAPTURE_DIR)
    storageDir.mkdirs()
    cleanCaptures(CAPTURE_KEEP_MS)
    val timeStamp = SimpleDateFormat("yyyyMMdd_HHmmss", Locale.US).format(Date())
    return File.createTempFile("photo-" + timeStamp + "-", ".jpg", storageDir)
  }

  private fun cleanCaptures(olderThanMs: Long) {
    val now = System.currentTimeMillis()
    File(activity.cacheDir, CAPTURE_DIR).listFiles()?.forEach {
      if (now - it.lastModified() >= olderThanMs) it.delete()
    }
  }

  override fun onReceivedTitle(
      view: WebView,
      title: String
  ) {
    Rust.handleReceivedTitle((view as RustWebView).id, title)
  }
}
