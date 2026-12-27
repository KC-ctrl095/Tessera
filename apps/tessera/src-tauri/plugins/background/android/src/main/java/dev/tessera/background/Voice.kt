package dev.tessera.background

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.speech.tts.Voice as SpeechVoice
import android.util.Log
import app.tauri.plugin.Channel
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import java.util.Locale

/** Never creates a network recognizer or uses a network TTS voice. */
class Voice(private val activity: Activity) {
  private companion object { const val TAG = "TesseraVoice" }
  private val main = Handler(Looper.getMainLooper())
  private var recognizer: SpeechRecognizer? = null
  private var events: Channel? = null
  private var language = "en-US"
  private var listening = false
  private var generation = 0
  private var deadline: Runnable? = null
  private var tts: TextToSpeech? = null
  private var ready = false
  private var initialized = false
  private var pending: Invoke? = null
  private var utterance = 0
  private var voiceName = ""
  // Starting a recognizer can play a tone or take audio focus, which ducks
  // or cuts the reply. While our own speech plays, a restart waits for it.
  private var speaking = false
  private var restartWanted = -1
  private val audio by lazy { activity.getSystemService(Context.AUDIO_SERVICE) as AudioManager }
  private val speech = AudioAttributes.Builder()
    .setUsage(if (Build.VERSION.SDK_INT >= 26) AudioAttributes.USAGE_ASSISTANT else AudioAttributes.USAGE_MEDIA)
    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
    .build()
  private val onFocus = AudioManager.OnAudioFocusChangeListener { }
  private var focus: Any? = null
  // After the last piece of a reply: give focus back and restart listening.
  private val settle = Runnable {
    if (!speaking) {
      letGoOfFocus()
      if (restartWanted == generation) { restartWanted = -1; restart(generation, 0) }
    }
  }
  init {
    main.post {
      tts = TextToSpeech(activity) { result -> ready = result == TextToSpeech.SUCCESS; initialized = true }
    }
  }
  fun status(language: String): JSObject {
    val result = JSObject()
    result.put("initializing", !initialized)
    result.put("listen", Build.VERSION.SDK_INT >= 31 && SpeechRecognizer.isOnDeviceRecognitionAvailable(activity))
    val engine = tts
    val voice = if (ready && engine != null) pick(engine, language) else null
    result.put("speak", voice != null)
    // Shown in Settings, so the person can see which voice speaks.
    if (voice != null) result.put("voice", voice.name)
    engine?.defaultEngine?.let { result.put("engine", it) }
    return result
  }
  fun start(invoke: Invoke, args: VoiceListenArgs) {
    if (Build.VERSION.SDK_INT < 31 || !SpeechRecognizer.isOnDeviceRecognitionAvailable(activity)) { invoke.reject("No on-device recognizer is installed. Choose Automatic or On my server."); return }
    cancel()
    language = args.language
    events = args.events
    listening = true
    val gen = ++generation
    recognizer = SpeechRecognizer.createOnDeviceSpeechRecognizer(activity)
    recognizer?.setRecognitionListener(object : RecognitionListener {
      private var lastMeter = 0L
      override fun onReadyForSpeech(params: Bundle?) {}
      override fun onBeginningOfSpeech() {}
      override fun onRmsChanged(rms: Float) {
        val now = SystemClock.elapsedRealtime()
        if (!listening || gen != generation || !rms.isFinite() || now - lastMeter < 60) return
        lastMeter = now
        val result = JSObject()
        result.put("level", ((rms - 1f) / 9f).coerceIn(0f, 1f).toDouble())
        events?.send(result)
      }
      override fun onBufferReceived(buffer: ByteArray?) {}
      override fun onEndOfSpeech() {}
      override fun onEvent(event: Int, params: Bundle?) {}
      override fun onPartialResults(results: Bundle?) { words(results, false, gen) }
      override fun onResults(results: Bundle?) { words(results, true, gen); restart(gen) }
      override fun onError(error: Int) {
        if (gen != generation) return
        if (error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT) restart(gen)
        else { listening = false; val result = JSObject(); result.put("error", "On-device recognition stopped ($error). Try On my server."); events?.send(result) }
      }
    })
    args.deadlineMs?.let { ms ->
      val limit = Runnable {
        if (gen == generation) {
          val channel = events
          cancel()
          val result = JSObject(); result.put("expired", true); channel?.send(result)
        }
      }
      deadline = limit
      main.postDelayed(limit, ms.coerceIn(1, 120000))
    }
    try { recognize() } catch (_: Exception) { cancel(); invoke.reject("Could not start on-device recognition. Try On my server."); return }
    invoke.resolve()
  }
  private fun recognize() {
    val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
    intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
    intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, language)
    intent.putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
    intent.putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
    recognizer?.startListening(intent)
  }
  private fun restart(gen: Int, delay: Long = 250) {
    if (speaking) { restartWanted = gen; return }
    main.postDelayed({
      if (listening && gen == generation) {
        if (speaking) restartWanted = gen
        else try { recognize() } catch (_: Exception) { listening = false; val result = JSObject(); result.put("error", "Could not restart on-device recognition. Try On my server."); events?.send(result) }
      }
    }, delay)
  }
  private fun words(results: Bundle?, final: Boolean, gen: Int) {
    if (gen != generation) return
    val text = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull() ?: return
    val result = JSObject(); result.put("text", text); result.put("final", final); events?.send(result)
  }
  fun finish() { listening = false; recognizer?.stopListening() }
  fun cancel() { deadline?.let { main.removeCallbacks(it) }; deadline = null; generation++; restartWanted = -1; listening = false; recognizer?.cancel(); recognizer?.destroy(); recognizer = null; events = null }
  /** The person's default voice when it fits the language and works offline,
   * else the exact locale, else the best quality. */
  private fun pick(engine: TextToSpeech, language: String): SpeechVoice? {
    val want = Locale.forLanguageTag(language)
    val offline = (try { engine.voices } catch (_: Exception) { null }).orEmpty().filter {
      !it.isNetworkConnectionRequired && it.features?.contains(TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED) != true && it.locale.language == want.language
    }
    val default = try { engine.defaultVoice } catch (_: Exception) { null }
    val voice = offline.firstOrNull { it.name == default?.name }
      ?: offline.sortedWith(compareByDescending<SpeechVoice> { it.locale.country.equals(want.country, ignoreCase = true) }.thenByDescending { it.quality }.thenBy { it.latency }).firstOrNull()
    if (voice != null && voice.name != voiceName) Log.i(TAG, "voice for $language: ${voice.name} (${engine.defaultEngine}, quality ${voice.quality})")
    return voice
  }
  @Suppress("DEPRECATION")
  private fun takeFocus() {
    if (focus != null) return
    // May-duck: music lowers under the reply rather than stopping.
    if (Build.VERSION.SDK_INT >= 26) {
      val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK).setAudioAttributes(speech).setOnAudioFocusChangeListener(onFocus).build()
      if (audio.requestAudioFocus(request) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) focus = request
    } else if (audio.requestAudioFocus(onFocus, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED) focus = onFocus
  }
  @Suppress("DEPRECATION")
  private fun letGoOfFocus() {
    val held = focus ?: return
    focus = null
    if (Build.VERSION.SDK_INT >= 26 && held is AudioFocusRequest) audio.abandonAudioFocusRequest(held) else audio.abandonAudioFocus(onFocus)
  }
  /** One piece ended. Pieces follow each other closely: wait a moment before
   * giving focus back or restarting the recognizer. */
  private fun ended() { speaking = false; main.removeCallbacks(settle); main.postDelayed(settle, 700) }
  fun say(invoke: Invoke, args: VoiceSayArgs) {
    quiet()
    val engine = tts
    val voice = if (ready && engine != null) pick(engine, args.language) else null
    if (voice == null || engine == null) { invoke.reject("No offline voice for this language is installed. Choose On my server."); return }
    // Set every time: the engine forgets it when its service restarts, and a
    // failed set would otherwise leave the engine's default for good.
    if (engine.setVoice(voice) == TextToSpeech.SUCCESS) voiceName = voice.name
    else Log.w(TAG, "could not set voice ${voice.name}")
    engine.setAudioAttributes(speech)
    main.removeCallbacks(settle)
    takeFocus()
    speaking = true
    val id = (++utterance).toString()
    pending = invoke
    engine.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
      override fun onStart(utteranceId: String?) { main.post {
        if (utteranceId == id && pending === invoke && id == utterance.toString()) {
          val result = JSObject(); result.put("started", true); args.events?.send(result)
        }
      } }
      override fun onDone(utteranceId: String?) { main.post { if (utteranceId == id && id == utterance.toString()) { pending?.resolve(); pending = null; ended() } } }
      @Deprecated("Android callback")
      override fun onError(utteranceId: String?) { main.post { if (utteranceId == id && id == utterance.toString()) { pending?.reject("Offline speech failed"); pending = null; ended() } } }
    })
    main.postDelayed({ if (pending === invoke && id == utterance.toString()) { pending = null; engine.stop(); ended(); invoke.reject("Offline speech took too long. Try On my server.") } }, 90000)
    if (engine.speak(args.text, TextToSpeech.QUEUE_FLUSH, null, id) == TextToSpeech.ERROR) { pending = null; ended(); invoke.reject("Offline speech failed") }
  }
  fun quiet() { utterance++; tts?.stop(); pending?.resolve(); pending = null; if (speaking) ended() }
  fun pause() { cancel(); quiet(); main.removeCallbacks(settle); letGoOfFocus() }
  fun destroy() { pause(); tts?.shutdown(); tts = null; ready = false }
}
