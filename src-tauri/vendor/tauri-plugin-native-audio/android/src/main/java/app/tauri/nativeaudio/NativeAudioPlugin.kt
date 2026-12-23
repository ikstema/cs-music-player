package app.tauri.nativeaudio

import android.Manifest
import android.app.Activity
import android.app.PendingIntent
import android.content.Context
import android.content.SharedPreferences
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.app.ActivityManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import org.json.JSONObject
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.session.MediaSession
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import kotlin.math.max
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.io.FileOutputStream
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

private const val TAG = "plugin/native-audio"
private const val EVENT_STATE = "native_audio_state"
private const val NOTIFICATION_PERMISSION_REQUEST_CODE = 9512
private const val FOREGROUND_PROGRESS_TICK_MS = 25L
private const val BACKGROUND_PROGRESS_TICK_MS = 250L
private const val SEEK_INCREMENT_MS = 10_000L
private const val SEEK_STATE_STALE_MS = 1_500L
private const val PROGRESS_PERSIST_THROTTLE_MS = 1_000L
private const val PROGRESS_NEAR_START_EPSILON_SEC = 0.25
private const val PROGRESS_PERSIST_EPSILON_SEC = 0.05
private const val PROGRESS_PREFS_NAME = "tauri_native_audio_progress"
private const val PROGRESS_KEY_STORY_ID = "story_id"
private const val PROGRESS_KEY_CURRENT_TIME = "current_time"
private const val PROGRESS_KEY_UPDATED_AT_MS = "updated_at_ms"
private const val PROGRESS_KEY_STATUS = "status"
private const val PROGRESS_KEY_PLAYBACK_ID = "playback_id"

data class NativeAudioState(
    val status: String,
    val currentTime: Double,
    val duration: Double,
    val isPlaying: Boolean,
    val buffering: Boolean,
    val rate: Double,
    val error: String? = null,
    val playbackId: String? = null,
    val completedPlaybackId: String? = null,
    val kind: String? = null,
    val title: String? = null,
    val artist: String? = null,
    val coverUrl: String? = null,
    val heartbeatErrorStatus: Int? = null,
    val heartbeatErrorMessage: String? = null,
)

data class NativeAudioProgressCheckpoint(
    val id: Long,
    val currentTime: Double,
    val updatedAtMs: Long,
    val status: String? = null,
    val playbackId: String? = null,
)

@InvokeArg
class SetSourceArgs {
    var src: String? = null
    var id: Long? = null
    var title: String? = null
    var artist: String? = null
    var artworkUrl: String? = null
    var playbackId: String? = null
    var kind: String? = null
    var baseUrl: String? = null
    var cookie: String? = null
    var csrfToken: String? = null
    var appVersion: String? = null
}

@InvokeArg
class SeekToArgs {
    var position: Double? = null
}

@InvokeArg
class SetRateArgs {
    var rate: Double? = null
}

@InvokeArg
class SetVolumeArgs {
    var volume: Double? = null
    var baseUrl: String? = null
    var cookie: String? = null
    var csrfToken: String? = null
    var appVersion: String? = null
}

@InvokeArg
class SetPlaybackHeartbeatActiveArgs {
    var active: Boolean? = null
}

private data class NativePlaybackContext(
    val baseUrl: String,
    val cookie: String,
    val csrfToken: String,
    val appVersion: String,
)

private data class PreloadedNativeAudio(
    val sourceEventId: String,
    val trackId: Long,
    val file: File,
)

private data class ServerQueueItem(
    val id: String,
    val kind: String,
    val title: String,
    val artist: String,
    val duration: Double,
    val coverUrl: String,
    val audioUrl: String,
)

private class NativeHttpFailure(val status: Int, message: String) : IOException(message)

@InvokeArg
class SaveCredentialsArgs {
    var previous: String? = null
    var username: String? = null
    var password: String? = null
}

@InvokeArg
class InstallUpdateArgs {
    var url: String? = null
}

private data class PendingSeekState(
    val shouldResume: Boolean,
    val startedAtMs: Long,
)

object NativeAudioRuntime {
    private val lock = Any()
    private val tickHandler = Handler(Looper.getMainLooper())
    private val networkExecutor = Executors.newSingleThreadExecutor()
    private val heartbeatExecutor = Executors.newSingleThreadScheduledExecutor()
    private val preloadExecutor = Executors.newSingleThreadExecutor()
    private var tickScheduled = false

    private var player: ExoPlayer? = null
    private var appContext: Context? = null
    private var mediaSession: MediaSession? = null
    private var mediaSessionPlayer: Player? = null
    private var lastError: String? = null
    private var pendingSeekState: PendingSeekState? = null
    private var currentStoryId: Long? = null
    private var currentPlaybackId: String? = null
    private var currentKind: String? = null
    private var currentTitle: String? = null
    private var currentArtist: String? = null
    private var currentCoverUrl: String? = null
    private var completedPlaybackId: String? = null
    private var playbackContext: NativePlaybackContext? = null
    private var preloadedAudio: PreloadedNativeAudio? = null
    private class PendingAudio(val event: String, val context: NativePlaybackContext) {
        val done = java.util.concurrent.CountDownLatch(1)
        @Volatile var track: Long? = null
        @Volatile var cancelled = false
    }
    private var pendingAudio: PendingAudio? = null
    private var advancingPlaybackId: String? = null
    private var explicitlyPaused = false
    private var lastProgressPositionMs = 0L
    private var lastProgressAtMs = SystemClock.elapsedRealtime()
    private var hasAudioProgress = false
    private var recoveryStartedAtMs: Long? = null
    private var stallRecoveryAttempts = 0
    private var lastStallPlaybackId: String? = null
    private var lastProgressPersistedAtMs = 0L
    private var lastProgressPersistedStoryId: Long? = null
    private var lastProgressPersistedTimeSec: Double? = null
    private var playbackHeartbeatActive = false
    private var playbackHeartbeatTask: ScheduledFuture<*>? = null
    private var lastHeartbeatPlaybackState: String? = null
    private var heartbeatImmediateQueued = false
    private var heartbeatErrorStatus: Int? = null
    private var heartbeatErrorMessage: String? = null

    private val tickRunnable = object : Runnable {
        override fun run() {
            var stalledPlaybackId: String? = null
            val shouldContinue = synchronized(lock) {
                val snapshot = snapshotLocked()
                appContext?.let { persistProgressCheckpointLocked(it, snapshot, force = false) }
                val activePlayer = player
                val shouldWatchProgress = activePlayer?.playWhenReady == true &&
                    (activePlayer.isPlaying || activePlayer.playbackState == Player.STATE_BUFFERING)
                if (shouldWatchProgress) {
                    val now = SystemClock.elapsedRealtime()
                    val position = activePlayer.currentPosition
                    if (position > lastProgressPositionMs + 150L) {
                        lastProgressPositionMs = position
                        lastProgressAtMs = now
                        hasAudioProgress = true
                        recoveryStartedAtMs = null
                        stallRecoveryAttempts = 0
                        lastStallPlaybackId = currentPlaybackId
                    } else if (now - lastProgressAtMs >= 10_000L) {
                        if (recoveryStartedAtMs == null) recoveryStartedAtMs = now
                        hasAudioProgress = false
                        if (lastStallPlaybackId != currentPlaybackId) {
                            lastStallPlaybackId = currentPlaybackId
                            stallRecoveryAttempts = 0
                        }
                        if (stallRecoveryAttempts < 2) {
                            stallRecoveryAttempts += 1
                            val item = activePlayer.currentMediaItem
                            if (item != null) {
                                if (activePlayer.playbackState != Player.STATE_BUFFERING) {
                                    activePlayer.setMediaItem(item, position)
                                }
                                activePlayer.prepare()
                                activePlayer.playWhenReady = true
                                activePlayer.play()
                            }
                            lastProgressAtMs = now
                        } else {
                            stalledPlaybackId = currentPlaybackId
                        }
                    }
                }
                reportHeartbeatIfChanged(snapshot)
                NativeAudioPlugin.emitToActive(snapshot)
                val observeProgress = player?.let {
                    it.playWhenReady && (it.isPlaying || it.playbackState == Player.STATE_BUFFERING)
                } == true
                tickScheduled = observeProgress
                observeProgress
            }
            stalledPlaybackId?.let { skipFailedTrack(it, "Позиция аудио не менялась после восстановления") }
            if (shouldContinue) {
                val delay = synchronized(lock) { nextProgressTickDelayLocked() }
                tickHandler.postDelayed(this, delay)
            }
        }
    }

    private val playerListener = object : Player.Listener {
        override fun onPlaybackStateChanged(playbackState: Int) {
            var endedPlaybackId: String? = null
            if (playbackState == Player.STATE_ENDED) {
                synchronized(lock) {
                    appContext?.let { persistProgressCheckpointLocked(it, snapshotLocked(), force = true) }
                    endedPlaybackId = currentPlaybackId
                }
            }
            syncTicking()
            emitState()
            endedPlaybackId?.let(::advanceCompletedTrack)
        }

        override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
            synchronized(lock) {
                explicitlyPaused = !playWhenReady && player?.playbackState != Player.STATE_ENDED
                appContext?.let { persistProgressCheckpointLocked(it, snapshotLocked(), force = true) }
            }
            syncTicking()
            emitState()
        }

        override fun onIsPlayingChanged(isPlaying: Boolean) {
            syncTicking()
            emitState()
        }

        override fun onPlaybackParametersChanged(playbackParameters: androidx.media3.common.PlaybackParameters) {
            emitState()
        }

        override fun onPositionDiscontinuity(
            oldPosition: Player.PositionInfo,
            newPosition: Player.PositionInfo,
            reason: Int,
        ) {
            if (reason == Player.DISCONTINUITY_REASON_SEEK || reason == Player.DISCONTINUITY_REASON_SEEK_ADJUSTMENT) {
                synchronized(lock) {
                    val exoPlayer = player ?: return@synchronized
                    val pendingSeek = pendingSeekState
                    val shouldResume = pendingSeek?.shouldResume ?: exoPlayer.playWhenReady
                    if (!shouldResume && exoPlayer.playWhenReady) exoPlayer.pause()
                    val shouldRecoverPlayback =
                        shouldResume &&
                            !exoPlayer.isPlaying &&
                            exoPlayer.playbackState == Player.STATE_READY &&
                            lastError == null
                    if (shouldRecoverPlayback) exoPlayer.play()
                    appContext?.let { persistProgressCheckpointLocked(it, snapshotLocked(), force = true) }
                }
            }
            syncTicking()
            emitState()
        }

        override fun onPlayerError(error: PlaybackException) {
            Log.e(TAG, "onPlayerError code=${error.errorCodeName} message=${error.message}", error)
            val failedPlaybackId: String?
            synchronized(lock) {
                lastError = error.message ?: "unknown"
                pendingSeekState = null
                failedPlaybackId = currentPlaybackId
            }
            syncTicking()
            emitState()
            failedPlaybackId?.let { skipFailedTrack(it, error.message ?: "Ошибка декодирования") }
        }
    }

    fun ensure(context: Context) {
        synchronized(lock) {
            if (player != null && mediaSession != null) return

            val ctx = context.applicationContext
            appContext = ctx

            val audioAttributes = AudioAttributes.Builder()
                .setUsage(C.USAGE_MEDIA)
                .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                .build()

            val exoPlayer = ExoPlayer.Builder(ctx)
                .setSeekBackIncrementMs(SEEK_INCREMENT_MS)
                .setSeekForwardIncrementMs(SEEK_INCREMENT_MS)
                .build()
            exoPlayer.setAudioAttributes(audioAttributes, true)
            exoPlayer.setHandleAudioBecomingNoisy(true)
            exoPlayer.setWakeMode(C.WAKE_MODE_NETWORK)
            exoPlayer.addListener(playerListener)
            player = exoPlayer
            mediaSessionPlayer = object : ForwardingPlayer(exoPlayer) {
                override fun getAvailableCommands(): Player.Commands {
                    return super.getAvailableCommands()
                        .buildUpon()
                        .add(Player.COMMAND_SEEK_BACK)
                        .add(Player.COMMAND_SEEK_FORWARD)
                        .add(Player.COMMAND_SEEK_TO_PREVIOUS)
                        .add(Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM)
                        .add(Player.COMMAND_SEEK_TO_NEXT)
                        .add(Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM)
                        .build()
                }

                override fun isCommandAvailable(command: Int): Boolean {
                    if (command == Player.COMMAND_SEEK_BACK || command == Player.COMMAND_SEEK_FORWARD) return true
                    if (command == Player.COMMAND_SEEK_TO_PREVIOUS || command == Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM) return true
                    if (command == Player.COMMAND_SEEK_TO_NEXT || command == Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM) return true
                    return super.isCommandAvailable(command)
                }

                override fun seekToPrevious() {
                    exoPlayer.seekBack()
                }

                override fun seekToPreviousMediaItem() {
                    exoPlayer.seekBack()
                }

                override fun seekToNext() {
                    exoPlayer.seekForward()
                }

                override fun seekToNextMediaItem() {
                    exoPlayer.seekForward()
                }
            }

            val launchIntent = ctx.packageManager.getLaunchIntentForPackage(ctx.packageName)
            val pendingIntent = launchIntent?.let {
                val flags = PendingIntent.FLAG_UPDATE_CURRENT or
                    (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0)
                PendingIntent.getActivity(ctx, 0, it, flags)
            }

            val sessionPlayer = mediaSessionPlayer ?: exoPlayer
            mediaSession = MediaSession.Builder(ctx, sessionPlayer)
                .apply {
                    if (pendingIntent != null) setSessionActivity(pendingIntent)
                }
                .build()

            lastError = null
            syncTickingLocked()
        }
    }

    fun initialize(context: Context) {
        ensure(context)
        emitState()
    }

    fun hasSession(): Boolean = synchronized(lock) {
        currentPlaybackId != null && playbackContext != null
    }

    fun waitingForNextItem(): Boolean = synchronized(lock) {
        currentPlaybackId != null && !explicitlyPaused && lastError == null &&
            (advancingPlaybackId != null || player?.playbackState == Player.STATE_ENDED)
    }

    fun startService(context: Context) {
        val serviceIntent = Intent(context.applicationContext, NativeAudioService::class.java)
        runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.applicationContext.startForegroundService(serviceIntent)
            } else {
                context.applicationContext.startService(serviceIntent)
            }
        }.onFailure { error ->
            Log.w(TAG, "startService failed", error)
        }
    }

    fun stopService(context: Context) {
        val serviceIntent = Intent(context.applicationContext, NativeAudioService::class.java)
        context.applicationContext.stopService(serviceIntent)
    }

    fun setSource(
        context: Context,
        src: String,
        storyId: Long?,
        playbackId: String?,
        kind: String?,
        title: String?,
        artist: String?,
        artworkUrl: String?,
        baseUrl: String?,
        cookie: String?,
        csrfToken: String?,
        appVersion: String?,
    ) {
        val sourceEventId = synchronized(lock) {
            updatePlaybackContextLocked(baseUrl, cookie, csrfToken, appVersion)
            currentPlaybackId = playbackId?.takeIf { it.isNotBlank() }
            currentKind = kind?.takeIf { it.isNotBlank() }
            currentTitle = title
            currentArtist = artist
            currentCoverUrl = artworkUrl
            completedPlaybackId = null
            advancingPlaybackId = null
            clearPreloadedAudioLocked()
            explicitlyPaused = false
            lastProgressPositionMs = 0L
            lastProgressAtMs = SystemClock.elapsedRealtime()
            hasAudioProgress = false
            recoveryStartedAtMs = null
            stallRecoveryAttempts = 0
            currentPlaybackId
        }
        synchronized(lock) {
            ensure(context)
            val exoPlayer = player ?: return
            val previousSourcePath = exoPlayer.currentMediaItem?.localConfiguration?.uri?.path

            val mediaItem = buildMediaItem(src, title, artist, artworkUrl)

            pendingSeekState = null
            currentStoryId = storyId?.takeIf { it > 0 }
            exoPlayer.setMediaItem(mediaItem)
            previousSourcePath?.let { path ->
                runCatching {
                    val previousFile = File(path)
                    if (previousFile.parentFile?.canonicalFile == context.cacheDir.canonicalFile &&
                        previousFile.name.startsWith("cityshake-audio-") && previousFile.name.endsWith(".mp3")) {
                        previousFile.delete()
                    }
                }
            }
            exoPlayer.prepare()
            lastError = null
            syncTickingLocked()
        }
        emitState()
        sourceEventId?.let(::preloadNextTrack)
    }

    fun play(context: Context) {
        startService(context)
        synchronized(lock) {
            ensure(context)
            val exoPlayer = player ?: return
            if (exoPlayer.playbackState == Player.STATE_ENDED) {
                currentPlaybackId?.let(::advanceCompletedTrack)
                return
            }
            pendingSeekState = null
            exoPlayer.playWhenReady = true
            explicitlyPaused = false
            lastProgressAtMs = SystemClock.elapsedRealtime()
            lastProgressPositionMs = exoPlayer.currentPosition
            hasAudioProgress = false
            recoveryStartedAtMs = null
            stallRecoveryAttempts = 0
            exoPlayer.play()
            lastError = null
            syncTickingLocked()
        }
        emitState()
    }

    fun pause(context: Context) {
        synchronized(lock) {
            ensure(context)
            pendingSeekState = null
            explicitlyPaused = true
            player?.pause()
            syncTickingLocked()
            persistProgressCheckpointLocked(context.applicationContext, snapshotLocked(), force = true)
        }
        emitState()
    }

    fun seekTo(context: Context, positionSec: Double) {
        if (!positionSec.isFinite()) return
        synchronized(lock) {
            ensure(context)
            val safeMs = max(0L, (positionSec * 1000.0).toLong())
            val exoPlayer = player ?: return@synchronized
            val shouldResume = exoPlayer.playWhenReady || exoPlayer.isPlaying
            pendingSeekState = PendingSeekState(shouldResume = shouldResume, startedAtMs = System.currentTimeMillis())
            if (!shouldResume && exoPlayer.playWhenReady) exoPlayer.pause()
            exoPlayer.seekTo(safeMs)
        }
        emitState()
    }

    fun setRate(context: Context, rate: Double) {
        if (!rate.isFinite() || rate <= 0.0) return
        synchronized(lock) {
            ensure(context)
            player?.setPlaybackSpeed(rate.toFloat())
        }
        emitState()
    }

    fun setVolume(
        context: Context,
        volume: Double?,
        baseUrl: String?,
        cookie: String?,
        csrfToken: String?,
        appVersion: String?,
    ) {
        synchronized(lock) {
            ensure(context)
            updatePlaybackContextLocked(baseUrl, cookie, csrfToken, appVersion)
            if (volume?.isFinite() == true) player?.volume = volume.coerceIn(0.0, 1.0).toFloat()
        }
        emitState()
    }

    fun getState(context: Context): NativeAudioState {
        synchronized(lock) {
            ensure(context)
            return snapshotLocked()
        }
    }

    fun getProgressCheckpoint(context: Context): NativeAudioProgressCheckpoint? {
        val prefs = progressPrefs(context.applicationContext)
        val storyId = prefs.getLong(PROGRESS_KEY_STORY_ID, 0L)
        if (storyId <= 0L) return null
        val currentTime = prefs.getFloat(PROGRESS_KEY_CURRENT_TIME, 0f).toDouble()
        val updatedAtMs = prefs.getLong(PROGRESS_KEY_UPDATED_AT_MS, 0L)
        if (!currentTime.isFinite() || currentTime <= 0.0 || updatedAtMs <= 0L) return null
        val status = prefs.getString(PROGRESS_KEY_STATUS, null)
        return NativeAudioProgressCheckpoint(
            id = storyId,
            currentTime = currentTime,
            updatedAtMs = updatedAtMs,
            status = status,
            playbackId = prefs.getString(PROGRESS_KEY_PLAYBACK_ID, null),
        )
    }

    fun clearProgressCheckpoint(context: Context) {
        synchronized(lock) {
            clearProgressCheckpointLocked(context.applicationContext)
            currentPlaybackId = null
            currentKind = null
            currentTitle = null
            currentArtist = null
            currentCoverUrl = null
            completedPlaybackId = null
            advancingPlaybackId = null
            playbackContext = null
            clearPreloadedAudioLocked()
        }
    }

    private fun clearProgressCheckpointLocked(context: Context) {
        progressPrefs(context.applicationContext).edit()
            .remove(PROGRESS_KEY_STORY_ID)
            .remove(PROGRESS_KEY_CURRENT_TIME)
            .remove(PROGRESS_KEY_UPDATED_AT_MS)
            .remove(PROGRESS_KEY_STATUS)
            .remove(PROGRESS_KEY_PLAYBACK_ID)
            .apply()
        lastProgressPersistedAtMs = 0L
        lastProgressPersistedStoryId = null
        lastProgressPersistedTimeSec = null
    }

    fun dispose(context: Context) {
        setPlaybackHeartbeatActive(false)
        synchronized(lock) {
            persistProgressCheckpointLocked(context.applicationContext, snapshotLocked(), force = true)
            tickHandler.removeCallbacks(tickRunnable)
            tickScheduled = false

            player?.removeListener(playerListener)
            player?.release()
            player = null

            mediaSession?.release()
            mediaSession = null
            mediaSessionPlayer = null

            lastError = null
            pendingSeekState = null
            currentStoryId = null
            appContext = null
        }
        stopService(context)
        emitState()
    }

    fun mediaSession(): MediaSession? {
        synchronized(lock) {
            return mediaSession
        }
    }

    fun mediaSessionPlayer(): Player? {
        synchronized(lock) {
            return mediaSessionPlayer ?: player
        }
    }

    private fun syncTicking() {
        synchronized(lock) {
            syncTickingLocked()
        }
    }

    private fun syncTickingLocked() {
        val activePlayer = player
        val observeProgress = activePlayer?.let {
            it.playWhenReady && (it.isPlaying || it.playbackState == Player.STATE_BUFFERING)
        } == true
        if (observeProgress && !tickScheduled) {
            tickScheduled = true
            tickHandler.removeCallbacks(tickRunnable)
            tickHandler.post(tickRunnable)
            return
        }
        if (!observeProgress && tickScheduled) {
            tickScheduled = false
            tickHandler.removeCallbacks(tickRunnable)
        }
    }

    private fun nextProgressTickDelayLocked(): Long {
        val context = appContext ?: return BACKGROUND_PROGRESS_TICK_MS
        val isForeground = isAppInForeground()
        val isInteractive = isDeviceInteractive(context)
        return if (isForeground && isInteractive) FOREGROUND_PROGRESS_TICK_MS else BACKGROUND_PROGRESS_TICK_MS
    }

    private fun isAppInForeground(): Boolean {
        val processInfo = ActivityManager.RunningAppProcessInfo()
        ActivityManager.getMyMemoryState(processInfo)
        return processInfo.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND ||
            processInfo.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_VISIBLE
    }

    private fun isDeviceInteractive(context: Context): Boolean {
        val powerManager = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
        return powerManager?.isInteractive ?: true
    }

    private fun <T> onPlayerThread(block: () -> T): T {
        if (Looper.myLooper() == tickHandler.looper) return block()
        val task = java.util.concurrent.FutureTask<T> { block() }
        check(tickHandler.post(task))
        return task.get()
    }

    private fun emitState() {
        if (Looper.myLooper() != tickHandler.looper) {
            tickHandler.post { emitState() }
            return
        }
        val snapshot = synchronized(lock) { snapshotLocked() }
        reportHeartbeatIfChanged(snapshot)
        NativeAudioPlugin.emitToActive(snapshot)
    }

    fun setPlaybackHeartbeatActive(active: Boolean) {
        val sendImmediately = synchronized(lock) {
            if (active) {
                playbackHeartbeatActive = true
                heartbeatErrorStatus = null
                heartbeatErrorMessage = null
                lastHeartbeatPlaybackState = heartbeatPlaybackStateLocked(snapshotLocked())
                if (playbackHeartbeatTask == null || playbackHeartbeatTask?.isCancelled == true) {
                    playbackHeartbeatTask = heartbeatExecutor.scheduleAtFixedRate(
                        { sendPlaybackHeartbeat() },
                        30L,
                        30L,
                        TimeUnit.SECONDS,
                    )
                }
                true
            } else {
                playbackHeartbeatActive = false
                playbackHeartbeatTask?.cancel(false)
                playbackHeartbeatTask = null
                lastHeartbeatPlaybackState = null
                heartbeatImmediateQueued = false
                false
            }
        }
        if (sendImmediately) heartbeatExecutor.execute { sendPlaybackHeartbeat() }
        emitState()
    }

    private fun heartbeatPlaybackStateLocked(snapshot: NativeAudioState): String? {
        if (snapshot.playbackId.isNullOrBlank() || snapshot.status == "ended") return null
        if (snapshot.status == "paused") return "paused"
        if (snapshot.status == "error") return "stalled"

        val now = SystemClock.elapsedRealtime()
        val sinceProgress = now - lastProgressAtMs
        val recoveringFor = recoveryStartedAtMs?.let { now - it }
        if (snapshot.isPlaying && hasAudioProgress && sinceProgress < 15_000L) return "playing"
        if (recoveringFor != null && recoveringFor >= 60_000L) return "stalled"
        if (recoveringFor != null || snapshot.buffering || sinceProgress < 15_000L) return "recovering"
        return "stalled"
    }

    private fun reportHeartbeatIfChanged(snapshot: NativeAudioState) {
        val shouldQueue = synchronized(lock) {
            if (!playbackHeartbeatActive) return
            val current = heartbeatPlaybackStateLocked(snapshot)
            if (current == lastHeartbeatPlaybackState) return
            lastHeartbeatPlaybackState = current
            if (heartbeatImmediateQueued) false else {
                heartbeatImmediateQueued = true
                true
            }
        }
        if (shouldQueue) {
            heartbeatExecutor.execute {
                synchronized(lock) { heartbeatImmediateQueued = false }
                sendPlaybackHeartbeat()
            }
        }
    }

    private fun sendPlaybackHeartbeat() {
        val current = onPlayerThread {
            synchronized(lock) {
                if (!playbackHeartbeatActive) null
                else playbackContext to heartbeatPlaybackStateLocked(snapshotLocked())
            }
        } ?: return
        val context = current.first ?: return
        val connection = runCatching {
            (URL(URL(context.baseUrl), "api/player/heartbeat/").openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 8_000
                readTimeout = 10_000
                doOutput = true
                setRequestProperty("Accept", "application/json")
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
                setRequestProperty("Cookie", context.cookie)
                setRequestProperty("X-CSRFToken", context.csrfToken)
                setRequestProperty("Origin", originOf(context.baseUrl))
            }
        }.getOrNull() ?: return

        try {
            val payload = JSONObject()
            current.second?.let { payload.put("playback", it) }
            connection.outputStream.use { it.write(payload.toString().toByteArray(Charsets.UTF_8)) }
            val status = connection.responseCode
            if (status in 200..299) {
                val clearedError = synchronized(lock) {
                    val hadError = heartbeatErrorStatus != null || heartbeatErrorMessage != null
                    heartbeatErrorStatus = null
                    heartbeatErrorMessage = null
                    hadError
                }
                if (clearedError) emitState()
            } else if (status == 401 || status == 403 || status == 409) {
                val message = when (status) {
                    401 -> "Сессия истекла. Переподключаем плеер."
                    403 -> "Плеер отключён или доступ закрыт."
                    else -> "Плеер используется на другом устройстве."
                }
                synchronized(lock) {
                    playbackHeartbeatActive = false
                    playbackHeartbeatTask?.cancel(false)
                    playbackHeartbeatTask = null
                    heartbeatErrorStatus = status
                    heartbeatErrorMessage = message
                }
                emitState()
            }
        } catch (_: Exception) {
            // Heartbeats are intentionally not queued. The next interval uses the current audio state.
        } finally {
            connection.disconnect()
        }
    }

    private fun progressPrefs(context: Context): SharedPreferences =
        context.getSharedPreferences(PROGRESS_PREFS_NAME, Context.MODE_PRIVATE)

    private fun persistProgressCheckpointLocked(context: Context, snapshot: NativeAudioState, force: Boolean) {
        val storyId = currentStoryId ?: return
        if (storyId <= 0L) return
        if (!snapshot.currentTime.isFinite() || snapshot.currentTime <= PROGRESS_NEAR_START_EPSILON_SEC) return

        val now = System.currentTimeMillis()
        if (!force && now - lastProgressPersistedAtMs < PROGRESS_PERSIST_THROTTLE_MS) return

        val prevStoryId = lastProgressPersistedStoryId
        val prevTime = lastProgressPersistedTimeSec
        if (!force && prevStoryId == storyId && prevTime != null && kotlin.math.abs(prevTime - snapshot.currentTime) <= PROGRESS_PERSIST_EPSILON_SEC) {
            return
        }

        progressPrefs(context).edit()
            .putLong(PROGRESS_KEY_STORY_ID, storyId)
            .putFloat(PROGRESS_KEY_CURRENT_TIME, snapshot.currentTime.toFloat())
            .putLong(PROGRESS_KEY_UPDATED_AT_MS, now)
            .putString(PROGRESS_KEY_STATUS, snapshot.status)
            .putString(PROGRESS_KEY_PLAYBACK_ID, snapshot.playbackId)
            .apply()

        lastProgressPersistedAtMs = now
        lastProgressPersistedStoryId = storyId
        lastProgressPersistedTimeSec = snapshot.currentTime
    }

    private fun updatePlaybackContextLocked(
        baseUrl: String?,
        cookie: String?,
        csrfToken: String?,
        appVersion: String?,
    ) {
        val safeBase = baseUrl?.trim()?.takeIf { it.startsWith("https://") || it.startsWith("http://") } ?: return
        val safeCookie = cookie?.trim()?.takeIf { it.isNotEmpty() } ?: return
        val safeCsrf = csrfToken?.trim()?.takeIf { it.isNotEmpty() } ?: return
        playbackContext = NativePlaybackContext(safeBase, safeCookie, safeCsrf, appVersion.orEmpty())
        if (player?.playbackState == Player.STATE_ENDED && !advancingPlaybackId.isNullOrBlank()) return
        if (player?.playbackState == Player.STATE_ENDED && currentPlaybackId != null && lastError != null) {
            val eventId = currentPlaybackId
            lastError = null
            eventId?.let(::advanceCompletedTrack)
        }
    }

    private fun clearPreloadedAudioLocked() {
        preloadedAudio?.file?.delete()
        preloadedAudio = null
        pendingAudio?.let { it.cancelled = true; it.done.countDown() }
        pendingAudio = null
    }

    private fun playbackContext(): NativePlaybackContext? = synchronized(lock) { playbackContext }

    private fun preloadNextTrack(sourceEventId: String) {
        val pending = synchronized(lock) {
            val context = playbackContext ?: return
            if (currentPlaybackId != sourceEventId || pendingAudio?.event == sourceEventId ||
                preloadedAudio?.sourceEventId == sourceEventId) return
            clearPreloadedAudioLocked()
            PendingAudio(sourceEventId, context).also { pendingAudio = it }
        }
        preloadExecutor.execute {
            try {
                val context = pending.context
                val response = requestJson(
                    context,
                    "api/player/preload/",
                    JSONObject().put("event", sourceEventId),
                )
                val item = response.optJSONObject("item") ?: return@execute
                val key = item.optString("key")
                val audioUrl = item.optString("audio")
                if (!isSameOrigin(context.baseUrl, key) || !isSameOrigin(context.baseUrl, audioUrl)) return@execute
                val trackId = audioTrackId(key, context.baseUrl) ?: return@execute
                if (audioTrackId(audioUrl, context.baseUrl) != trackId) return@execute
                val stillCurrent = synchronized(lock) {
                    playbackContext == context && currentPlaybackId == sourceEventId && pendingAudio === pending
                }
                if (!stillCurrent) return@execute
                pending.track = trackId
                val file = downloadAudio(context, audioUrl, pending)
                synchronized(lock) {
                    if (playbackContext == context && currentPlaybackId == sourceEventId && pendingAudio === pending) {
                        clearPreloadedAudioLocked()
                        preloadedAudio = PreloadedNativeAudio(sourceEventId, trackId, file)
                    } else {
                        file.delete()
                    }
                }
            } catch (error: Exception) {
                Log.d(TAG, "Preload unavailable: ${error.javaClass.simpleName}")
            } finally {
                synchronized(lock) {
                    if (pendingAudio === pending) pendingAudio = null
                    pending.done.countDown()
                }
            }
        }
    }

    private fun advanceCompletedTrack(eventId: String) {
        val shouldAdvance = synchronized(lock) {
            if (currentPlaybackId != eventId || advancingPlaybackId == eventId) false
            else {
                advancingPlaybackId = eventId
                true
            }
        }
        if (!shouldAdvance) return
        networkExecutor.execute { advanceFromServer(eventId, skipCurrent = false) }
    }

    private fun skipFailedTrack(eventId: String, reason: String) {
        val shouldSkip = synchronized(lock) {
            if (currentPlaybackId != eventId || advancingPlaybackId == eventId) false
            else {
                advancingPlaybackId = eventId
                true
            }
        }
        if (!shouldSkip) return
        Log.w(TAG, "Skipping failed playback $eventId: $reason")
        networkExecutor.execute { advanceFromServer(eventId, skipCurrent = true) }
    }

    private fun advanceFromServer(firstEventId: String, skipCurrent: Boolean) {
        var eventId = firstEventId
        var shouldSkip = skipCurrent
        var retryDelay = 2_000L
        var failedItems = 0

        while (true) {
            val context = synchronized(lock) {
                if (advancingPlaybackId != eventId || currentPlaybackId != eventId) return
                playbackContext
            }
            if (context == null) {
                failAdvance("Сессия воспроизведения недоступна.")
                return
            }

            val response = try {
                val buffered = synchronized(lock) {
                    preloadedAudio?.sourceEventId == eventId || pendingAudio?.let {
                        it.event == eventId && it.context == context && it.track != null
                    } == true
                }
                requestJson(
                    context,
                    if (shouldSkip) "api/player/skip/" else "api/player/complete/",
                    JSONObject().put("event", eventId).put("buffered", buffered),
                )
            } catch (error: Exception) {
                val status = (error as? NativeHttpFailure)?.status
                Log.w(TAG, "Queue transition: ${error.javaClass.simpleName}, HTTP $status")
                if (status != null && status !in setOf(408, 409, 429) && status < 500) {
                    failAdvance("Не удалось получить следующий трек (HTTP $status).")
                    return
                }
                Thread.sleep(retryDelay)
                retryDelay = (retryDelay * 2).coerceAtMost(10_000L)
                continue
            }
            if (synchronized(lock) { currentPlaybackId != eventId || advancingPlaybackId != eventId }) return
            retryDelay = 2_000L
            val item = parseQueueItem(response.optJSONObject("item"), context.baseUrl)
            if (item == null) {
                finishEmptyQueue(if (shouldSkip) null else eventId)
                return
            }
            val started = try {
                playServerItem(
                    item,
                    context,
                    sourceEventId = eventId,
                    completedEventId = if (shouldSkip) null else eventId,
                )
            } catch (error: NativeHttpFailure) {
                if (error.status == 401 || error.status == 403 || error.status == 409) {
                    failAdvance("Не удалось загрузить трек (HTTP ${error.status}).")
                    return
                }
                if (error.status == 408 || error.status == 429 || error.status >= 500) {
                    Thread.sleep(retryDelay)
                    retryDelay = (retryDelay * 2).coerceAtMost(30_000L)
                    continue
                }
                if (error.status == 404) false else {
                    failAdvance("Не удалось загрузить трек (HTTP ${error.status}).")
                    return
                }
            } catch (error: java.util.concurrent.ExecutionException) {
                Log.e(TAG, "Player transition failed", error.cause)
                failAdvance("Не удалось запустить следующий трек.")
                return
            } catch (error: Exception) {
                Log.w(TAG, "Next audio: ${error.javaClass.simpleName}")
                Thread.sleep(retryDelay)
                retryDelay = (retryDelay * 2).coerceAtMost(30_000L)
                continue
            }
            if (started) return

            failedItems += 1
            if (failedItems >= 5) {
                failAdvance("Не удалось загрузить несколько треков подряд.")
                return
            }
            eventId = item.id
            shouldSkip = true
        }
    }

    private fun playServerItem(
        item: ServerQueueItem,
        context: NativePlaybackContext,
        sourceEventId: String,
        completedEventId: String?,
    ): Boolean {
        val file = try {
            takeMatchingPreload(item, sourceEventId) ?: downloadAudio(context, item.audioUrl)
        } catch (error: NativeHttpFailure) {
            if (error.status == 401 || error.status == 403 || error.status == 409) {
                failAdvance("Не удалось загрузить трек (HTTP ${error.status}).")
                return true
            }
            if (error.status == 404) {
                synchronized(lock) {
                    advancingPlaybackId = item.id
                    currentPlaybackId = item.id
                }
                return false
            }
            throw error
        } catch (error: Exception) {
            throw error
        }

        val audioContext = appContext ?: run {
            file.delete()
            failAdvance("Аудиосервис Android недоступен.")
            return true
        }
        val volume = try {
            val settings = requestJson(context, "api/player/volume/", null, method = "GET")
            val music = settings.optDouble("music_volume", 1.0).coerceIn(0.0, 1.0)
            val ad = settings.optDouble("ad_volume", music).coerceIn(0.0, 1.0)
            if (item.kind == "ad") ad else music
        } catch (_: Exception) {
            1.0
        }

        onPlayerThread { transitionToItem(item, context, sourceEventId, completedEventId, file, audioContext, volume) }
        return true
    }

    private fun transitionToItem(
        item: ServerQueueItem, context: NativePlaybackContext, sourceEventId: String,
        completedEventId: String?, file: File, audioContext: Context, volume: Double,
    ) {
        val transitioned = synchronized(lock) {
            if (playbackContext != context || advancingPlaybackId != sourceEventId || currentPlaybackId != sourceEventId) {
                file.delete()
                false
            } else {
                val exoPlayer = player ?: run {
                    file.delete()
                    return@synchronized false
                }
                val previousSourcePath = exoPlayer.currentMediaItem?.localConfiguration?.uri?.path
                completedPlaybackId = completedEventId
                currentPlaybackId = item.id
                currentKind = item.kind
                currentTitle = item.title
                currentArtist = item.artist
                currentCoverUrl = item.coverUrl
                currentStoryId = System.currentTimeMillis()
                explicitlyPaused = false
                lastError = null
                advancingPlaybackId = null
                stallRecoveryAttempts = 0
                lastProgressPositionMs = 0L
                lastProgressAtMs = SystemClock.elapsedRealtime()
                hasAudioProgress = false
                recoveryStartedAtMs = null
                appContext?.let(::clearProgressCheckpointLocked)
                exoPlayer.setMediaItem(buildMediaItem(Uri.fromFile(file).toString(), item.title, item.artist, item.coverUrl))
                exoPlayer.volume = volume.toFloat()
                previousSourcePath?.let { path ->
                    runCatching {
                        val previousFile = File(path)
                        if (previousFile.parentFile?.canonicalFile == audioContext.cacheDir.canonicalFile &&
                            previousFile.name.startsWith("cityshake-audio-") && previousFile.name.endsWith(".mp3") &&
                            previousFile != file
                        ) previousFile.delete()
                    }
                }
                exoPlayer.prepare()
                exoPlayer.playWhenReady = true
                exoPlayer.play()
                syncTickingLocked()
                true
            }
        }
        if (!transitioned) return
        emitState()
        preloadNextTrack(item.id)
    }

    private fun takeMatchingPreload(item: ServerQueueItem, sourceEventId: String): File? {
        val id = audioTrackId(item.audioUrl, playbackContext()?.baseUrl ?: return null) ?: return null
        // Never block the UI or heartbeat. Join only the confirmed track.
        val pending = synchronized(lock) {
            pendingAudio?.takeIf { it.event == sourceEventId && it.context == playbackContext }
        }
        if (pending != null && (pending.track == null || pending.track == id)) {
            Log.d(TAG, "Waiting for existing preload")
            pending.done.await()
        }
        val preload = synchronized(lock) {
            if (currentPlaybackId != sourceEventId || advancingPlaybackId != sourceEventId) {
                throw IOException("Track changed")
            }
            val candidate = preloadedAudio
            if (candidate?.sourceEventId == sourceEventId && candidate.trackId == id) {
                preloadedAudio = null
                candidate
            } else {
                clearPreloadedAudioLocked()
                null
            }
        }
        return preload?.file?.takeIf { it.isFile }
    }

    private fun finishEmptyQueue(completedEventId: String?) {
        synchronized(lock) {
            completedPlaybackId = completedEventId
            currentPlaybackId = null
            currentKind = null
            currentTitle = null
            currentArtist = null
            currentCoverUrl = null
            advancingPlaybackId = null
            lastError = null
            clearPreloadedAudioLocked()
        }
        emitState()
    }

    private fun failAdvance(message: String) {
        synchronized(lock) {
            advancingPlaybackId = null
            lastError = message
        }
        emitState()
    }

    private fun parseQueueItem(value: JSONObject?, baseUrl: String): ServerQueueItem? {
        value ?: return null
        val id = value.optString("id").takeIf { it.isNotBlank() } ?: return null
        val audio = value.optString("audio").takeIf { it.isNotBlank() } ?: return null
        if (!isSameOrigin(baseUrl, audio)) return null
        val cover = value.optString("cover")
        val coverUrl = if (cover.isBlank()) "" else runCatching { URL(URL(baseUrl), cover).toString() }.getOrDefault(cover)
        return ServerQueueItem(
            id = id,
            kind = value.optString("kind", "music"),
            title = value.optString("title", ""),
            artist = value.optString("artist", ""),
            duration = value.optDouble("duration", 0.0),
            coverUrl = coverUrl,
            audioUrl = audio,
        )
    }

    private fun audioTrackId(audioPath: String, baseUrl: String): Long? = runCatching {
        val url = URL(URL(baseUrl), audioPath)
        val pieces = url.path.split('/').filter { it.isNotBlank() }
        if (pieces.size < 2 || pieces[0] != "audio") null else pieces[1].toLongOrNull()
    }.getOrNull()

    private fun requestJson(
        context: NativePlaybackContext,
        path: String,
        body: JSONObject?,
        method: String = "POST",
    ): JSONObject {
        val url = URL(URL(context.baseUrl), path)
        val connection = url.openConnection() as HttpURLConnection
        connection.connectTimeout = 15_000
        connection.readTimeout = 12_000
        connection.requestMethod = method
        connection.setRequestProperty("Cookie", context.cookie)
        connection.setRequestProperty("Origin", originOf(context.baseUrl))
        connection.setRequestProperty("X-CSRFToken", context.csrfToken)
        if (body != null) {
            connection.doOutput = true
            connection.setRequestProperty("Content-Type", "application/json")
            connection.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
        }
        val code = connection.responseCode
        val stream = if (code in 200..299) connection.inputStream else connection.errorStream
        val text = stream?.bufferedReader()?.use { it.readText() }.orEmpty()
        connection.disconnect()
        if (code !in 200..299) throw NativeHttpFailure(code, text.ifBlank { "HTTP $code" })
        return if (text.isBlank()) JSONObject() else JSONObject(text)
    }

    private fun downloadAudio(context: NativePlaybackContext, audioPath: String, pending: PendingAudio? = null): File {
        fun checkActive() {
            if (pending?.cancelled == true || playbackContext() != context) throw IOException("Download cancelled")
        }
        checkActive()
        if (!isSameOrigin(context.baseUrl, audioPath)) throw IOException("Ссылка на аудио ведёт на другой сервис.")
        val url = URL(URL(context.baseUrl), audioPath)
        val connection = url.openConnection() as HttpURLConnection
        connection.connectTimeout = 15_000
        connection.readTimeout = 15_000
        connection.requestMethod = "GET"
        connection.setRequestProperty("Cookie", context.cookie)
        connection.setRequestProperty("Origin", originOf(context.baseUrl))
        connection.setRequestProperty("X-CSRFToken", context.csrfToken)
        val code = connection.responseCode
        if (code !in 200..299) {
            val message = connection.errorStream?.bufferedReader()?.use { it.readText() }.orEmpty()
            connection.disconnect()
            throw NativeHttpFailure(code, message.ifBlank { "HTTP $code" })
        }
        val expectedBytes = connection.contentLengthLong
        val app = appContext ?: throw IOException("Аудиосервис Android недоступен.")
        val target = File.createTempFile("cityshake-audio-", ".mp3", app.cacheDir)
        try {
            connection.inputStream.use { input ->
                FileOutputStream(target).use { output ->
                    val bytes = ByteArray(32768)
                    while (true) {
                        checkActive()
                        val size = input.read(bytes)
                        if (size < 0) break
                        output.write(bytes, 0, size)
                    }
                }
            }
        } catch (error: Exception) {
            target.delete()
            throw error
        } finally {
            connection.disconnect()
        }
        if (target.length() == 0L || (expectedBytes > 0 && target.length() != expectedBytes)) {
            target.delete()
            throw IOException("Аудиофайл загружен не полностью.")
        }
        return target
    }

    private fun originOf(baseUrl: String): String {
        val url = URL(baseUrl)
        val port = if (url.port >= 0 && url.port != url.defaultPort) ":${url.port}" else ""
        return "${url.protocol}://${url.host}$port"
    }

    private fun isSameOrigin(baseUrl: String, path: String): Boolean = runCatching {
        originOf(URL(URL(baseUrl), path).toString()) == originOf(baseUrl)
    }.getOrDefault(false)

    private fun buildMediaItem(src: String, title: String?, artist: String?, artworkUrl: String?): MediaItem {
        val metadataBuilder = MediaMetadata.Builder()
        if (!title.isNullOrBlank()) metadataBuilder.setTitle(title)
        if (!artist.isNullOrBlank()) metadataBuilder.setArtist(artist)
        if (!artworkUrl.isNullOrBlank()) {
            runCatching { Uri.parse(artworkUrl) }
                .onSuccess { metadataBuilder.setArtworkUri(it) }
        }
        return MediaItem.Builder()
            .setUri(src)
            .setMediaMetadata(metadataBuilder.build())
            .build()
    }

    private fun snapshotLocked(): NativeAudioState {
        val exoPlayer = player
            ?: return NativeAudioState(
                status = "idle",
                currentTime = 0.0,
                duration = 0.0,
                isPlaying = false,
                buffering = false,
                rate = 1.0,
                error = null,
                playbackId = currentPlaybackId,
                completedPlaybackId = completedPlaybackId,
                kind = currentKind,
                title = currentTitle,
                artist = currentArtist,
                coverUrl = currentCoverUrl,
                heartbeatErrorStatus = heartbeatErrorStatus,
                heartbeatErrorMessage = heartbeatErrorMessage,
            )

        val rawDurationMs = exoPlayer.duration
        val durationMs = if (rawDurationMs > 0) rawDurationMs else 0L
        val currentMs = max(0L, exoPlayer.currentPosition)
        val buffering = exoPlayer.playbackState == Player.STATE_BUFFERING

        val seekState = activeSeekStateLocked()
        if (seekState?.shouldResume == true && exoPlayer.isPlaying) pendingSeekState = null

        val hasTerminalState = lastError != null || exoPlayer.playbackState == Player.STATE_ENDED
        if (hasTerminalState) pendingSeekState = null
        val effectiveIsPlaying = if (hasTerminalState) false else (seekState?.shouldResume ?: exoPlayer.isPlaying)
        val effectiveBuffering = if (hasTerminalState || seekState?.shouldResume == false) false else buffering

        val status = when {
            lastError != null -> "error"
            exoPlayer.playbackState == Player.STATE_ENDED -> "ended"
            seekState?.shouldResume == true -> "playing"
            effectiveBuffering -> "loading"
            effectiveIsPlaying -> "playing"
            explicitlyPaused -> "paused"
            else -> "idle"
        }

        return NativeAudioState(
            status = status,
            currentTime = currentMs / 1000.0,
            duration = durationMs / 1000.0,
            isPlaying = effectiveIsPlaying,
            buffering = effectiveBuffering,
            rate = exoPlayer.playbackParameters.speed.toDouble(),
            error = lastError,
            playbackId = currentPlaybackId,
            completedPlaybackId = completedPlaybackId,
            kind = currentKind,
            title = currentTitle,
            artist = currentArtist,
            coverUrl = currentCoverUrl,
            heartbeatErrorStatus = heartbeatErrorStatus,
            heartbeatErrorMessage = heartbeatErrorMessage,
        )
    }

    private fun activeSeekStateLocked(): PendingSeekState? {
        val seekState = pendingSeekState ?: return null
        val now = System.currentTimeMillis()
        if (now - seekState.startedAtMs > SEEK_STATE_STALE_MS) {
            pendingSeekState = null
            return null
        }
        return seekState
    }
}

@TauriPlugin
class NativeAudioPlugin(private var activity: Activity) : Plugin(activity) {

    init {
        activeInstance = this
    }

    override fun onResume(activity: androidx.appcompat.app.AppCompatActivity) {
        super.onResume(activity)
        this.activity = activity
        activeInstance = this
    }

    @Command
    fun initialize(invoke: Invoke) {
        requestNotificationPermission()
        runCatching {
            NativeAudioRuntime.initialize(activity.applicationContext)
        }.onSuccess {
            invoke.resolve(toJsObject(NativeAudioRuntime.getState(activity.applicationContext)))
        }.onFailure {
            invoke.reject(it.message ?: "initialize failed")
        }
    }

    @Command
    fun register_listener(invoke: Invoke) {
        invoke.resolve()
    }

    @Command
    fun remove_listener(invoke: Invoke) {
        invoke.resolve()
    }

    @Command
    fun setSource(invoke: Invoke) {
        val args = invoke.parseArgs(SetSourceArgs::class.java)
        val src = args.src?.trim().orEmpty()
        if (src.isEmpty()) {
            invoke.reject("src is required")
            return
        }

        runCatching {
            NativeAudioRuntime.setSource(
                activity.applicationContext,
                src,
                args.id,
                args.playbackId,
                args.kind,
                args.title,
                args.artist,
                args.artworkUrl,
                args.baseUrl,
                args.cookie,
                args.csrfToken,
                args.appVersion,
            )
        }.onSuccess {
            invoke.resolve(toJsObject(NativeAudioRuntime.getState(activity.applicationContext)))
        }.onFailure {
            invoke.reject(it.message ?: "setSource failed")
        }
    }

    @Command
    fun play(invoke: Invoke) {
        runCatching {
            NativeAudioRuntime.play(activity.applicationContext)
        }.onSuccess {
            invoke.resolve(toJsObject(NativeAudioRuntime.getState(activity.applicationContext)))
        }.onFailure {
            invoke.reject(it.message ?: "play failed")
        }
    }

    @Command
    fun pause(invoke: Invoke) {
        runCatching {
            NativeAudioRuntime.pause(activity.applicationContext)
        }.onSuccess {
            invoke.resolve(toJsObject(NativeAudioRuntime.getState(activity.applicationContext)))
        }.onFailure {
            invoke.reject(it.message ?: "pause failed")
        }
    }

    @Command
    fun seekTo(invoke: Invoke) {
        val args = invoke.parseArgs(SeekToArgs::class.java)
        val position = args.position
        if (position == null || !position.isFinite()) {
            invoke.reject("position is required")
            return
        }

        runCatching {
            NativeAudioRuntime.seekTo(activity.applicationContext, position)
        }.onSuccess {
            invoke.resolve(toJsObject(NativeAudioRuntime.getState(activity.applicationContext)))
        }.onFailure {
            invoke.reject(it.message ?: "seekTo failed")
        }
    }

    @Command
    fun setRate(invoke: Invoke) {
        val args = invoke.parseArgs(SetRateArgs::class.java)
        val rate = args.rate
        if (rate == null || !rate.isFinite() || rate <= 0) {
            invoke.reject("rate must be > 0")
            return
        }

        runCatching {
            NativeAudioRuntime.setRate(activity.applicationContext, rate)
        }.onSuccess {
            invoke.resolve(toJsObject(NativeAudioRuntime.getState(activity.applicationContext)))
        }.onFailure {
            invoke.reject(it.message ?: "setRate failed")
        }
    }

    @Command
    fun setVolume(invoke: Invoke) {
        val args = invoke.parseArgs(SetVolumeArgs::class.java)
        val volume = args.volume
        if (volume != null && (!volume.isFinite() || volume !in 0.0..1.0)) {
            invoke.reject("volume must be between 0 and 1")
            return
        }

        runCatching {
            NativeAudioRuntime.setVolume(
                activity.applicationContext,
                volume,
                args.baseUrl,
                args.cookie,
                args.csrfToken,
                args.appVersion,
            )
        }.onSuccess {
            invoke.resolve(toJsObject(NativeAudioRuntime.getState(activity.applicationContext)))
        }.onFailure {
            invoke.reject(it.message ?: "setVolume failed")
        }
    }

    @Command
    fun setPlaybackHeartbeatActive(invoke: Invoke) {
        val args = invoke.parseArgs(SetPlaybackHeartbeatActiveArgs::class.java)
        val active = args.active
        if (active == null) {
            invoke.reject("active is required")
            return
        }
        NativeAudioRuntime.setPlaybackHeartbeatActive(active)
        invoke.resolve()
    }

    @Command
    fun loadCredentials(invoke: Invoke) {
        runCatching {
            NativeCredentialStore.load(activity.applicationContext)
        }.onSuccess { credentials ->
            val result = JSObject()
            result.put("hasCredentials", credentials != null)
            if (credentials != null) {
                result.put("username", credentials.username)
                result.put("password", credentials.password)
                result.put("previous", credentials.previous)
            }
            invoke.resolve(result)
        }.onFailure {
            invoke.reject(it.message ?: "loadCredentials failed")
        }
    }

    @Command
    fun saveCredentials(invoke: Invoke) {
        val args = invoke.parseArgs(SaveCredentialsArgs::class.java)
        val username = args.username?.trim().orEmpty()
        val password = args.password.orEmpty()
        if (username.isEmpty() || password.isEmpty()) {
            invoke.reject("username and password are required")
            return
        }

        runCatching {
            NativeCredentialStore.save(activity.applicationContext, username, password, args.previous.orEmpty())
        }.onSuccess {
            invoke.resolve()
        }.onFailure {
            invoke.reject(it.message ?: "saveCredentials failed")
        }
    }

    @Command
    fun clearCredentials(invoke: Invoke) {
        runCatching {
            NativeCredentialStore.clear(activity.applicationContext)
        }.onSuccess {
            invoke.resolve()
        }.onFailure {
            invoke.reject(it.message ?: "clearCredentials failed")
        }
    }

    @Command
    fun installUpdate(invoke: Invoke) {
        val args = invoke.parseArgs(InstallUpdateArgs::class.java)
        val source = args.url?.trim().orEmpty()
        val sourceUri = runCatching { Uri.parse(source) }.getOrNull()
        if (sourceUri == null || sourceUri.scheme != "https" || sourceUri.host != "github.com" ||
            !sourceUri.path.orEmpty().startsWith("/ikstema/cs-music-player/releases/download/") ||
            !sourceUri.path.orEmpty().endsWith(".apk")) {
            invoke.reject("Ссылка на обновление APK не прошла проверку.")
            return
        }

        Thread {
            val temporaryApk = File(activity.cacheDir, "cityshake-player-update.apk.part")
            try {
                val connection = (URL(source).openConnection() as HttpURLConnection).apply {
                    connectTimeout = 15_000
                    readTimeout = 60_000
                    instanceFollowRedirects = true
                    requestMethod = "GET"
                }
                try {
                    val response = connection
                    val finalUri = Uri.parse(response.url.toString())
                    val allowedHosts = setOf(
                        "github.com",
                        "release-assets.githubusercontent.com",
                        "objects.githubusercontent.com",
                    )
                    val finalHost = finalUri.host.orEmpty()
                    if (finalUri.scheme != "https" || finalHost !in allowedHosts) {
                        throw IOException("Сервер перенаправил загрузку на неизвестный адрес.")
                    }
                    if (response.responseCode !in 200..299) {
                        throw IOException("Не удалось скачать обновление (HTTP ${response.responseCode}).")
                    }
                    response.inputStream.use { input ->
                        temporaryApk.outputStream().use { output ->
                            val buffer = ByteArray(64 * 1024)
                            var total = 0L
                            while (true) {
                                val count = input.read(buffer)
                                if (count < 0) break
                                total += count
                                if (total > 300L * 1024 * 1024) {
                                    throw IOException("Файл обновления превышает допустимый размер.")
                                }
                                output.write(buffer, 0, count)
                            }
                            if (total == 0L) throw IOException("Сервер вернул пустой APK.")
                        }
                    }
                } finally {
                    connection.disconnect()
                }

                val apk = File(activity.cacheDir, "cityshake-player-update.apk")
                if (apk.exists() && !apk.delete()) throw IOException("Не удалось заменить предыдущий APK.")
                if (!temporaryApk.renameTo(apk)) throw IOException("Не удалось сохранить APK в кэш приложения.")

                val apkUri = FileProvider.getUriForFile(
                    activity.applicationContext,
                    "${activity.packageName}.fileprovider",
                    apk,
                )
                val installIntent = Intent(Intent.ACTION_VIEW).apply {
                    setDataAndType(apkUri, "application/vnd.android.package-archive")
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                activity.runOnUiThread {
                    runCatching {
                        activity.startActivity(installIntent)
                        invoke.resolve()
                    }.onFailure {
                        invoke.reject(it.message ?: "Не удалось открыть установщик Android.")
                    }
                }
            } catch (error: Exception) {
                temporaryApk.delete()
                activity.runOnUiThread {
                    invoke.reject(error.message ?: "Не удалось скачать обновление APK.")
                }
            }
        }.start()
    }

    @Command
    fun getState(invoke: Invoke) {
        runCatching {
            NativeAudioRuntime.getState(activity.applicationContext)
        }.onSuccess {
            invoke.resolve(toJsObject(it))
        }.onFailure {
            invoke.reject(it.message ?: "getState failed")
        }
    }

    @Command
    fun getProgressCheckpoint(invoke: Invoke) {
        runCatching {
            NativeAudioRuntime.getProgressCheckpoint(activity.applicationContext)
        }.onSuccess {
            invoke.resolve(it?.let { checkpoint -> toJsObject(checkpoint) })
        }.onFailure {
            invoke.reject(it.message ?: "getProgressCheckpoint failed")
        }
    }

    @Command
    fun clearProgressCheckpoint(invoke: Invoke) {
        runCatching {
            NativeAudioRuntime.clearProgressCheckpoint(activity.applicationContext)
        }.onSuccess {
            invoke.resolve()
        }.onFailure {
            invoke.reject(it.message ?: "clearProgressCheckpoint failed")
        }
    }

    @Command
    fun dispose(invoke: Invoke) {
        runCatching {
            NativeAudioRuntime.dispose(activity.applicationContext)
        }.onSuccess {
            invoke.resolve()
        }.onFailure {
            invoke.reject(it.message ?: "dispose failed")
        }
    }

    override fun onDestroy() {
        if (activeInstance === this) activeInstance = null
        super.onDestroy()
    }

    private fun requestNotificationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        if (ContextCompat.checkSelfPermission(activity, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return
        ActivityCompat.requestPermissions(
            activity,
            arrayOf(Manifest.permission.POST_NOTIFICATIONS),
            NOTIFICATION_PERMISSION_REQUEST_CODE,
        )
    }

    private fun emitState(state: NativeAudioState) {
        val payload = toJsObject(state)
        activity.runOnUiThread {
            trigger(EVENT_STATE, payload)
        }
    }

    private fun toJsObject(state: NativeAudioState): JSObject {
        val payload = JSObject()
        payload.put("status", state.status)
        payload.put("currentTime", state.currentTime)
        payload.put("duration", state.duration)
        payload.put("isPlaying", state.isPlaying)
        payload.put("buffering", state.buffering)
        payload.put("rate", state.rate)
        if (!state.error.isNullOrBlank()) payload.put("error", state.error)
        if (!state.playbackId.isNullOrBlank()) payload.put("playbackId", state.playbackId)
        if (!state.completedPlaybackId.isNullOrBlank()) payload.put("completedPlaybackId", state.completedPlaybackId)
        if (!state.kind.isNullOrBlank()) payload.put("kind", state.kind)
        if (!state.title.isNullOrBlank()) payload.put("title", state.title)
        if (!state.artist.isNullOrBlank()) payload.put("artist", state.artist)
        if (!state.coverUrl.isNullOrBlank()) payload.put("coverUrl", state.coverUrl)
        if (state.heartbeatErrorStatus != null) payload.put("heartbeatErrorStatus", state.heartbeatErrorStatus)
        if (!state.heartbeatErrorMessage.isNullOrBlank()) payload.put("heartbeatErrorMessage", state.heartbeatErrorMessage)
        return payload
    }

    private fun toJsObject(checkpoint: NativeAudioProgressCheckpoint): JSObject {
        val payload = JSObject()
        payload.put("id", checkpoint.id)
        payload.put("currentTime", checkpoint.currentTime)
        payload.put("updatedAtMs", checkpoint.updatedAtMs)
        if (!checkpoint.status.isNullOrBlank()) payload.put("status", checkpoint.status)
        if (!checkpoint.playbackId.isNullOrBlank()) payload.put("playbackId", checkpoint.playbackId)
        return payload
    }

    companion object {
        @Volatile
        private var activeInstance: NativeAudioPlugin? = null

        internal fun emitToActive(state: NativeAudioState) {
            activeInstance?.emitState(state)
        }
    }
}
