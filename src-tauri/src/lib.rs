use reqwest::cookie::{CookieStore, Jar};
use reqwest::{Client, Response, Url};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State};
use uuid::Uuid;

#[derive(Clone)]
struct PlayerSession {
    generation: Arc<()>,
    base_url: Url,
    client: Client,
    cookie_jar: Arc<Jar>,
    csrf_token: String,
    player_id: Option<i64>,
    player_info: PlayerInfo,
}

struct AppState {
    session: Mutex<Option<PlayerSession>>,
    heartbeat_stop: Mutex<Option<Arc<AtomicBool>>>,
    playback_state: tokio::sync::watch::Sender<Option<String>>,
    volume_revision: Arc<AtomicU64>,
    audio_commands: mpsc::Sender<AudioCommand>,
    preloaded_audio: Mutex<Option<PreloadedAudio>>,
    pending_audio: Mutex<Option<PendingAudio>>,
}

struct PendingAudio {
    source: String,
    track: Option<i64>,
    generation: Arc<()>,
    done: tokio::sync::watch::Receiver<()>,
    _cancel: tokio::sync::oneshot::Sender<()>,
}

struct PreloadedAudio {
    source_event_id: String,
    track_id: i64,
    generation: Arc<()>,
    path: std::path::PathBuf,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NativePlaybackContext {
    base_url: String,
    cookie: String,
    csrf_token: String,
    app_version: &'static str,
}

enum AudioCommand {
    Play {
        path: std::path::PathBuf,
        volume: f32,
        fallback_duration: Duration,
    },
    Pause,
    Resume,
    SetVolume(f32),
    Stop,
}

#[cfg(not(target_os = "android"))]
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct DesktopPlaybackProgress {
    current_time: f64,
    duration: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LoginResponse {
    csrf_token: String,
    player: PlayerInfo,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct PlayerInfo {
    #[serde(default)]
    id: Option<i64>,
    name: String,
    location: String,
    client: String,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct QueueItem {
    id: String,
    kind: String,
    title: String,
    artist: String,
    duration: u32,
    cover: String,
    audio: String,
    rotation: String,
    #[serde(default)]
    audio_url: String,
    #[serde(default)]
    cover_url: String,
}

#[derive(Deserialize)]
struct QueueResponse {
    item: Option<QueueItem>,
    message: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LoginResult {
    player: PlayerInfo,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeClientMetadata {
    platform: &'static str,
    app_version: &'static str,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct PlayerIssueEvent {
    id: String,
    time: String,
    kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    playback: Option<String>,
    platform: String,
    #[serde(rename = "app_version")]
    app_version: String,
}

#[derive(Deserialize)]
struct PlayerIssuesResponse {
    accepted: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PlaybackResult {
    item: Option<QueueItem>,
    message: String,
}

#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct PlayerVolumeSettings {
    #[serde(alias = "music_volume")]
    music_volume: f32,
    #[serde(alias = "ad_volume")]
    ad_volume: f32,
    #[serde(alias = "volume_revision")]
    volume_revision: u64,
    #[serde(default, alias = "volume_updated_at")]
    volume_updated_at: String,
}

#[derive(Deserialize)]
struct ApiError {
    error: Option<String>,
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
#[derive(Deserialize, Serialize)]
struct SavedCredentials {
    previous: Option<PriorSession>,
    username: String,
    password: String,
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn credential_entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new("com.cityshake.player", "player-account")
        .map_err(|error| format!("Не удалось открыть защищённое хранилище: {error}"))
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn save_credentials(
    username: &str,
    password: &str,
    previous: Option<PriorSession>,
) -> Result<(), String> {
    let entry = credential_entry()?;
    let value = serde_json::to_string(&SavedCredentials {
        previous,
        username: username.to_string(),
        password: password.to_string(),
    })
    .map_err(|error| error.to_string())?;
    entry
        .set_password(&value)
        .map_err(|error| format!("Не удалось сохранить вход в защищённом хранилище: {error}"))
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn load_credentials() -> Result<Option<SavedCredentials>, String> {
    let entry = credential_entry()?;
    let value = match entry.get_password() {
        Ok(value) => value,
        Err(keyring::Error::NoEntry) => return Ok(None),
        Err(error) => {
            return Err(format!("Не удалось прочитать сохранённый вход: {error}"));
        }
    };
    serde_json::from_str(&value)
        .map(Some)
        .map_err(|error| format!("Сохранённые данные входа повреждены: {error}"))
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn delete_credentials() -> Result<(), String> {
    let entry = credential_entry()?;
    match entry.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(error) => Err(format!("Не удалось удалить сохранённый вход: {error}")),
    }
}

impl AppState {
    fn new(app: &AppHandle) -> Self {
        let (audio_commands, receiver) = mpsc::channel();
        let (playback_state, _) = tokio::sync::watch::channel(None);
        spawn_audio_worker(app.clone(), receiver, playback_state.clone());
        Self {
            session: Mutex::new(None),
            heartbeat_stop: Mutex::new(None),
            playback_state,
            volume_revision: Arc::new(AtomicU64::new(u64::MAX)),
            audio_commands,
            preloaded_audio: Mutex::new(None),
            pending_audio: Mutex::new(None),
        }
    }
}

fn spawn_audio_worker(
    app: AppHandle,
    receiver: mpsc::Receiver<AudioCommand>,
    playback_state: tokio::sync::watch::Sender<Option<String>>,
) {
    #[cfg(not(target_os = "android"))]
    std::thread::spawn(move || {
        use rodio::{MixerDeviceSink, Player};
        use std::fs;
        use std::time::Instant;

        let mut _output: Option<MixerDeviceSink> = None;
        let mut sink: Option<Player> = None;
        let mut active = false;
        let mut paused = false;
        let mut current_file: Option<std::path::PathBuf> = None;
        let mut current_volume = 1.0;
        let mut current_duration = Duration::ZERO;
        let mut last_position = Duration::ZERO;
        let mut last_progress_at = Instant::now();
        let mut has_progress = false;
        let mut recovery_started_at = None;
        let mut next_progress_at = Instant::now();
        let mut next_device_check_at = Instant::now();
        let mut next_recovery_at = Instant::now();
        let mut output_device_name: Option<String> = None;

        loop {
            match receiver.recv_timeout(Duration::from_millis(120)) {
                Ok(AudioCommand::Play {
                    path,
                    volume,
                    fallback_duration,
                }) => {
                    active = false;
                    paused = false;
                    if let Some(previous) = sink.take() {
                        previous.stop();
                    }
                    if let Some(previous_file) = current_file.take() {
                        let _ = fs::remove_file(previous_file);
                    }
                    _output = None;
                    output_device_name = None;
                    match open_desktop_audio(&path, volume, Duration::ZERO, fallback_duration) {
                        Ok((stream, player, duration)) => {
                            output_device_name = default_output_device_name();
                            _output = Some(stream);
                            sink = Some(player);
                            current_duration = duration;
                            current_volume = volume.clamp(0.0, 1.0);
                            last_position = Duration::ZERO;
                            last_progress_at = Instant::now();
                            has_progress = false;
                            recovery_started_at = None;
                            next_progress_at = Instant::now();
                            next_device_check_at = Instant::now();
                            next_recovery_at = Instant::now();
                            current_file = Some(path);
                            active = true;
                        }
                        Err(error) => {
                            if error.starts_with("Не удалось открыть аудиовыход:")
                            {
                                current_volume = volume.clamp(0.0, 1.0);
                                current_duration = fallback_duration;
                                current_file = Some(path);
                                last_position = Duration::ZERO;
                                last_progress_at = Instant::now();
                                has_progress = false;
                                recovery_started_at = Some(Instant::now());
                                next_recovery_at = Instant::now() + Duration::from_secs(5);
                                active = true;
                            } else {
                                let _ = fs::remove_file(path);
                            }
                            let _ = app.emit("player-playback-error", error);
                        }
                    }
                }
                Ok(AudioCommand::Pause) => {
                    paused = true;
                    if let Some(sink) = sink.as_ref() {
                        sink.pause();
                    }
                }
                Ok(AudioCommand::Resume) => {
                    paused = false;
                    if let Some(sink) = sink.as_ref() {
                        sink.play();
                        last_position = sink.get_pos();
                        last_progress_at = Instant::now();
                        has_progress = false;
                        recovery_started_at = None;
                    } else if active {
                        recovery_started_at.get_or_insert_with(Instant::now);
                        next_recovery_at = Instant::now();
                    }
                }
                Ok(AudioCommand::SetVolume(volume)) => {
                    current_volume = volume.clamp(0.0, 1.0);
                    if let Some(sink) = sink.as_ref() {
                        sink.set_volume(current_volume);
                    }
                }
                Ok(AudioCommand::Stop) => {
                    active = false;
                    paused = false;
                    if let Some(sink) = sink.take() {
                        sink.stop();
                    }
                    if let Some(path) = current_file.take() {
                        let _ = fs::remove_file(path);
                    }
                    _output = None;
                    output_device_name = None;
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }

            if !active {
                set_playback_telemetry(&playback_state, None);
                continue;
            }

            let now = Instant::now();
            if sink.as_ref().is_some_and(Player::empty) {
                if let Some(player) = sink.as_ref() {
                    last_position = player.get_pos();
                }
                let _ = app.emit(
                    "desktop-playback-progress",
                    DesktopPlaybackProgress {
                        current_time: last_position.as_secs_f64(),
                        duration: current_duration
                            .as_secs_f64()
                            .max(last_position.as_secs_f64()),
                    },
                );
                active = false;
                sink = None;
                _output = None;
                output_device_name = None;
                if let Some(path) = current_file.take() {
                    let _ = fs::remove_file(path);
                }
                set_playback_telemetry(&playback_state, None);
                let _ = app.emit("player-track-ended", ());
                continue;
            }

            let mut should_recover = !paused && sink.is_none() && now >= next_recovery_at;
            if let Some(player) = sink.as_ref() {
                let position = player.get_pos();
                if position > last_position {
                    last_position = position;
                    last_progress_at = now;
                    has_progress = true;
                    recovery_started_at = None;
                }

                if !paused
                    && !player.is_paused()
                    && now.duration_since(last_progress_at) >= Duration::from_secs(8)
                {
                    should_recover = true;
                }
            }

            // Reopening the output starts playback. Defer device changes until resume.
            if !paused && now >= next_device_check_at {
                next_device_check_at = now + Duration::from_secs(2);
                if let (Some(current), Some(default)) =
                    (output_device_name.as_ref(), default_output_device_name())
                {
                    if current != &default {
                        should_recover = true;
                    }
                }
            }

            if should_recover && now >= next_recovery_at {
                recovery_started_at.get_or_insert(now);
                next_recovery_at = now + Duration::from_secs(5);
                if let Some(player) = sink.take() {
                    player.stop();
                }
                _output = None;
                output_device_name = None;
                let recovered = current_file
                    .as_ref()
                    .ok_or_else(|| "Не найден файл текущего трека.".to_string())
                    .and_then(|path| {
                        open_desktop_audio(path, current_volume, last_position, current_duration)
                    });
                match recovered {
                    Ok((stream, player, duration)) => {
                        output_device_name = default_output_device_name();
                        _output = Some(stream);
                        last_position = player.get_pos();
                        current_duration = duration;
                        sink = Some(player);
                        last_progress_at = Instant::now();
                        has_progress = false;
                        next_recovery_at = Instant::now() + Duration::from_secs(5);
                        let _ = app.emit("player-playback-recovered", ());
                    }
                    Err(error) => {
                        sink = None;
                        last_progress_at = Instant::now();
                        let message = if error.starts_with("Не удалось открыть аудиовыход:")
                        {
                            format!("Звуковое устройство переподключается: {error}")
                        } else {
                            active = false;
                            if let Some(path) = current_file.take() {
                                let _ = fs::remove_file(path);
                            }
                            error
                        };
                        let _ = app.emit("player-playback-error", message);
                    }
                }
            }

            let status = desktop_playback_status(
                active,
                paused,
                has_progress,
                now.duration_since(last_progress_at),
                recovery_started_at.map(|started| now.duration_since(started)),
            );
            set_playback_telemetry(&playback_state, status);

            if now >= next_progress_at {
                next_progress_at = now + Duration::from_millis(500);
                let position = sink.as_ref().map(Player::get_pos).unwrap_or(last_position);
                last_position = last_position.max(position);
                let duration = current_duration
                    .as_secs_f64()
                    .max(last_position.as_secs_f64());
                let _ = app.emit(
                    "desktop-playback-progress",
                    DesktopPlaybackProgress {
                        current_time: last_position.as_secs_f64(),
                        duration,
                    },
                );
            }
        }
    });

    #[cfg(target_os = "android")]
    {
        let _ = (app, playback_state);
        drop(receiver);
    }
}

fn desktop_playback_status(
    active: bool,
    paused: bool,
    has_progress: bool,
    since_progress: Duration,
    recovery_for: Option<Duration>,
) -> Option<&'static str> {
    const RECENT_PROGRESS: Duration = Duration::from_secs(15);
    const MAX_RECOVERY: Duration = Duration::from_secs(60);

    if !active {
        return None;
    }
    if paused {
        return Some("paused");
    }
    if has_progress && since_progress < RECENT_PROGRESS {
        return Some("playing");
    }
    if recovery_for.is_some_and(|duration| duration >= MAX_RECOVERY) {
        return Some("stalled");
    }
    if recovery_for.is_some() || since_progress < RECENT_PROGRESS {
        return Some("recovering");
    }
    Some("stalled")
}

fn set_playback_telemetry(
    sender: &tokio::sync::watch::Sender<Option<String>>,
    status: Option<&str>,
) {
    let value = status.map(str::to_string);
    if *sender.borrow() != value {
        sender.send_replace(value);
    }
}

#[cfg(not(target_os = "android"))]
fn open_desktop_audio(
    path: &std::path::Path,
    volume: f32,
    start_at: Duration,
    fallback_duration: Duration,
) -> Result<(rodio::MixerDeviceSink, rodio::Player, Duration), String> {
    use rodio::{Decoder, DeviceSinkBuilder, Player, Source};
    use std::fs::File;
    use std::io::BufReader;

    let output = DeviceSinkBuilder::open_default_sink()
        .map_err(|error| format!("Не удалось открыть аудиовыход: {error}"))?;
    let file = File::open(path).map_err(|error| format!("Не удалось открыть трек: {error}"))?;
    let mut decoder = Decoder::try_from(BufReader::new(file))
        .map_err(|error| format!("Не удалось декодировать трек: {error}"))?;
    let duration = decoder.total_duration().unwrap_or(fallback_duration);
    if !start_at.is_zero() {
        decoder
            .try_seek(start_at)
            .map_err(|error| format!("Не удалось продолжить трек с текущей позиции: {error}"))?;
    }

    let player = Player::connect_new(output.mixer());
    player.set_volume(volume.clamp(0.0, 1.0));
    player.append(decoder);
    player.play();
    Ok((output, player, duration))
}

#[cfg(not(target_os = "android"))]
fn default_output_device_name() -> Option<String> {
    use rodio::cpal::traits::{DeviceTrait, HostTrait};
    rodio::cpal::default_host()
        .default_output_device()?
        .id()
        .ok()
        .map(|id| id.to_string())
}

fn normalized_service_url(value: &str) -> Result<Url, String> {
    let value = value.trim();
    let candidate = if value.contains("://") {
        value.to_string()
    } else {
        format!("https://{value}")
    };
    let mut url =
        Url::parse(&candidate).map_err(|_| "Введите корректный адрес сервиса.".to_string())?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Используйте адрес сервиса с протоколом HTTP или HTTPS.".into());
    }
    let path = url.path().trim_end_matches('/');
    let normalized_path = if path.is_empty() {
        "/".to_string()
    } else {
        format!("{path}/")
    };
    url.set_path(&normalized_path);
    Ok(url)
}

fn service_endpoint(base_url: &Url, path: &str) -> Result<Url, String> {
    base_url.join(path).map_err(|error| error.to_string())
}

fn stop_heartbeat(state: &AppState) {
    if let Ok(mut slot) = state.heartbeat_stop.lock() {
        if let Some(stop) = slot.take() {
            stop.store(true, Ordering::Relaxed);
        }
    }
}

fn start_heartbeat(state: &AppState, session: PlayerSession, app: AppHandle) {
    #[cfg(target_os = "android")]
    {
        let _ = (state, session, app);
        return;
    }

    #[cfg(not(target_os = "android"))]
    {
        // Track transitions share the session timer, even for short ads.
        let stop = Arc::new(AtomicBool::new(false));
        {
            let Ok(mut slot) = state.heartbeat_stop.lock() else {
                return;
            };
            if slot
                .as_ref()
                .is_some_and(|flag| !flag.load(Ordering::Relaxed))
            {
                return;
            }
            *slot = Some(stop.clone());
        }
        let volume_revision = state.volume_revision.clone();
        let mut playback = state.playback_state.subscribe();

        tauri::async_runtime::spawn(async move {
            let Ok(url) = service_endpoint(&session.base_url, "api/player/heartbeat/") else {
                return;
            };
            let Ok(volume_url) = service_endpoint(&session.base_url, "api/player/volume/") else {
                return;
            };
            let period = Duration::from_secs(30);
            let mut ticks = tokio::time::interval_at(tokio::time::Instant::now() + period, period);
            ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            let mut session_conflict_reported = false;
            let mut should_send = true;
            loop {
                if stop.load(Ordering::Relaxed) {
                    break;
                }
                if !should_send {
                    tokio::select! {
                        _ = ticks.tick() => should_send = true,
                        changed = playback.changed() => {
                            if changed.is_err() { break; }
                            should_send = true;
                        }
                    }
                    continue;
                }
                should_send = false;

                let body = match (*playback.borrow_and_update()).clone() {
                    Some(status) => serde_json::json!({ "playback": status }),
                    None => serde_json::json!({}),
                };
                match session
                    .client
                    .post(url.clone())
                    .header("X-CSRFToken", &session.csrf_token)
                    .header("Origin", session.base_url.origin().ascii_serialization())
                    .json(&body)
                    .send()
                    .await
                {
                    Ok(response) if response.status().is_success() => {
                        session_conflict_reported = false;
                        let _ = app.emit("player-heartbeat-recovered", ());
                        if let Ok(response) = session.client.get(volume_url.clone()).send().await {
                            if response.status().is_success() {
                                if let Ok(settings) = response.json::<PlayerVolumeSettings>().await
                                {
                                    let previous = volume_revision
                                        .swap(settings.volume_revision, Ordering::Relaxed);
                                    if previous != settings.volume_revision {
                                        let _ = app.emit("player-volume-updated", settings);
                                    }
                                }
                            }
                        }
                    }
                    Ok(response) if response.status().as_u16() == 409 => {
                        if !session_conflict_reported {
                            session_conflict_reported = true;
                            let status = response.status().as_u16();
                            let _ = app.emit(
                                "player-issue",
                                serde_json::json!({ "kind": "session", "status": status }),
                            );
                            let message = response_error(response).await;
                            let _ = app.emit(
                                "player-session-error",
                                serde_json::json!({ "status": status, "message": message }),
                            );
                        }
                    }
                    Ok(response)
                        if response.status().as_u16() == 401
                            || response.status().as_u16() == 403 =>
                    {
                        stop.store(true, Ordering::Relaxed);
                        let status = response.status().as_u16();
                        let _ = app.emit(
                            "player-issue",
                            serde_json::json!({ "kind": "session", "status": status }),
                        );
                        let message = response_error(response).await;
                        let _ = app.emit(
                            "player-session-error",
                            serde_json::json!({ "status": status, "message": message }),
                        );
                        break;
                    }
                    Ok(response) => {
                        let _ = app.emit(
                            "player-issue",
                            serde_json::json!({
                                "kind": "heartbeat",
                                "status": response.status().as_u16(),
                            }),
                        );
                    }
                    Err(_) => {
                        let _ = app.emit("player-issue", serde_json::json!({ "kind": "offline" }));
                    }
                }
            }
        });
    }
}

async fn response_error(response: Response) -> String {
    let status = response.status();
    match response.json::<ApiError>().await {
        Ok(body) => body
            .error
            .unwrap_or_else(|| format!("Ошибка сервиса ({status}).")),
        Err(_) => format!("Ошибка сервиса ({status})."),
    }
}

async fn queue_response(
    session: &PlayerSession,
    path: &str,
    body: Option<serde_json::Value>,
) -> Result<PlaybackResult, String> {
    let url = service_endpoint(&session.base_url, path)?;
    let mut request = session
        .client
        .post(url)
        .header("X-CSRFToken", &session.csrf_token)
        .header("Origin", session.base_url.origin().ascii_serialization());
    if let Some(body) = body {
        request = request.json(&body);
    }
    let response = request
        .send()
        .await
        .map_err(|error| format!("Не удалось связаться с сервисом: {error}"))?;
    if !response.status().is_success() {
        let status = response.status().as_u16();
        let message = response_error(response).await;
        if status == 409 {
            return Err(format!("__PLAYER_SESSION_BUSY__:{message}"));
        }
        return Err(format!("{message} (HTTP {status})"));
    }
    let mut queue: QueueResponse = response
        .json()
        .await
        .map_err(|error| format!("Некорректный ответ сервиса: {error}"))?;
    if let Some(item) = queue.item.as_mut() {
        item.audio_url =
            service_endpoint(&session.base_url, item.audio.trim_start_matches('/'))?.to_string();
        item.cover_url = if item.cover.is_empty() {
            String::new()
        } else {
            service_endpoint(&session.base_url, item.cover.trim_start_matches('/'))?.to_string()
        };
    }
    Ok(PlaybackResult {
        item: queue.item,
        message: queue.message.unwrap_or_default(),
    })
}

#[tauri::command]
async fn android_release_version() -> Result<String, String> {
    let response = Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| e.to_string())?
        .get("https://github.com/ikstema/cs-music-player/releases/latest/download/latest.json")
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !response.status().is_success() {
        return Err(format!("HTTP {}", response.status().as_u16()));
    }
    let manifest: serde_json::Value = response.json().await.map_err(|e| e.to_string())?;
    manifest["version"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| "Нет версии обновления".into())
}

#[tauri::command]
async fn native_login(
    state: State<'_, AppState>,
    app: AppHandle,
    base_url: String,
    username: String,
    password: String,
    previous: Option<PriorSession>,
) -> Result<LoginResult, String> {
    authenticate_player(&state, app, base_url, &username, &password, previous).await
}

#[tauri::command]
fn get_native_client_metadata() -> NativeClientMetadata {
    NativeClientMetadata {
        platform: client_platform(),
        app_version: env!("CARGO_PKG_VERSION"),
    }
}

#[tauri::command]
async fn report_player_issues(
    state: State<'_, AppState>,
    player_id: i64,
    events: Vec<PlayerIssueEvent>,
) -> Result<Vec<String>, String> {
    let session = state
        .session
        .lock()
        .map_err(|_| "Не удалось получить сессию.".to_string())?
        .clone()
        .ok_or("Войдите в аккаунт устройства.")?;
    if session.player_id != Some(player_id) {
        return Err("Сессия принадлежит другому плееру.".into());
    }
    if !(1..=25).contains(&events.len()) {
        return Err("Некорректное количество событий.".into());
    }
    for event in &events {
        if Uuid::parse_str(&event.id).is_err()
            || event
                .playback
                .as_ref()
                .is_some_and(|id| Uuid::parse_str(id).is_err())
            || !matches!(
                event.kind.as_str(),
                "offline"
                    | "heartbeat"
                    | "start"
                    | "complete"
                    | "download"
                    | "play"
                    | "buffer"
                    | "empty"
                    | "session"
                    | "blocked"
            )
            || event
                .status
                .is_some_and(|status| !(400..=599).contains(&status))
            || !matches!(event.platform.as_str(), "android" | "macos" | "windows")
            || event.app_version.is_empty()
            || event.app_version.len() > 64
        {
            return Err("Некорректное событие плеера.".into());
        }
    }

    let body = serde_json::to_vec(&serde_json::json!({
        "player": player_id,
        "events": events,
    }))
    .map_err(|error| error.to_string())?;
    if body.len() > 16_384 {
        return Err("Слишком большой пакет событий.".into());
    }

    let url = service_endpoint(&session.base_url, "api/player/issues/")?;
    let response = session
        .client
        .post(url)
        .header("X-CSRFToken", &session.csrf_token)
        .header("Origin", session.base_url.origin().ascii_serialization())
        .header("Content-Type", "application/json")
        .body(body)
        .send()
        .await
        .map_err(|error| format!("Не удалось связаться с сервисом: {error}"))?;
    if !response.status().is_success() {
        return Err(response_error(response).await);
    }
    let response: PlayerIssuesResponse = response
        .json()
        .await
        .map_err(|error| format!("Некорректный ответ сервиса: {error}"))?;
    Ok(response.accepted)
}

#[tauri::command]
async fn restore_login(
    state: State<'_, AppState>,
    app: AppHandle,
    base_url: String,
    force: Option<bool>,
) -> Result<Option<LoginResult>, String> {
    if !force.unwrap_or(false) {
        if let Some(session) = state
            .session
            .lock()
            .map_err(|_| "Не удалось получить сессию.".to_string())?
            .clone()
        {
            return Ok(Some(LoginResult {
                player: session.player_info,
            }));
        }
    }

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        let Some(credentials) = load_credentials()? else {
            return Ok(None);
        };
        return authenticate_player(
            &state,
            app,
            base_url,
            &credentials.username,
            &credentials.password,
            credentials.previous,
        )
        .await
        .map(Some);
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (state, app, base_url);
        Ok(None)
    }
}

#[tauri::command]
async fn clear_saved_credentials() -> Result<(), String> {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        delete_credentials()
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        Ok(())
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct PriorSession {
    cookie: String,
    csrf_token: String,
}

async fn authenticate_player(
    state: &AppState,
    app: AppHandle,
    base_url: String,
    username: &str,
    password: &str,
    previous: Option<PriorSession>,
) -> Result<LoginResult, String> {
    stop_heartbeat(state);
    let base_url = normalized_service_url(&base_url)?;
    let jar = Arc::new(Jar::default());
    let client = Client::builder()
        .timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(15))
        .cookie_provider(jar.clone())
        .user_agent(format!("CityshakePlayer/{}", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|error| error.to_string())?;
    let url = service_endpoint(&base_url, "api/player/native/login/")?;
    let platform = client_platform();
    let response = client
        .post(url)
        .json(&serde_json::json!({
            "username": username.trim(),
            "password": password,
            "platform": platform,
            "client_platform": platform,
            "app_version": env!("CARGO_PKG_VERSION"),
            "app_build": env!("CARGO_PKG_VERSION"),
            "operating_system": std::env::consts::OS,
            "architecture": std::env::consts::ARCH,
        }))
        .send()
        .await
        .map_err(|error| format!("Не удалось связаться с сервисом: {error}"))?;
    if !response.status().is_success() {
        let status = response.status().as_u16();
        let message = response_error(response).await;
        return Err(format!("{message} (HTTP {status})"));
    }
    let login: LoginResponse = response
        .json()
        .await
        .map_err(|error| format!("Некорректный ответ сервиса: {error}"))?;

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        let current = jar.cookies(&base_url).and_then(|value| {
            Some(PriorSession {
                cookie: value.to_str().ok()?.to_owned(),
                csrf_token: login.csrf_token.clone(),
            })
        });
        save_credentials(username.trim(), password, current)?;
    }

    // Only after fresh authentication. Never attach the new cookie jar to logout.
    if let Some(old) = previous.filter(|_| base_url.as_str() == "https://player.cityshake.media/") {
        if let Ok(old_client) = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(5))
            .build()
        {
            let _ = old_client
                .post("https://player.cityshake.media/api/player/native/logout/")
                .header("Cookie", old.cookie)
                .header("X-CSRFToken", old.csrf_token)
                .header("Origin", "https://player.cityshake.media")
                .send()
                .await;
        }
    }

    let session = PlayerSession {
        generation: Arc::new(()),
        base_url,
        client,
        cookie_jar: jar,
        csrf_token: login.csrf_token,
        player_id: login.player.id,
        player_info: login.player.clone(),
    };
    clear_preloaded_audio(state);
    if let Ok(mut slot) = state.session.lock() {
        *slot = Some(session);
    }
    state.volume_revision.store(u64::MAX, Ordering::Relaxed);
    let _ = app.emit("player-session-ready", ());
    Ok(LoginResult {
        player: login.player,
    })
}

fn client_platform() -> &'static str {
    #[cfg(target_os = "android")]
    return "android";
    #[cfg(target_os = "macos")]
    return "macos";
    #[cfg(target_os = "windows")]
    return "windows";
    #[cfg(target_os = "ios")]
    return "ios";
    #[cfg(target_os = "linux")]
    return "linux";
    #[allow(unreachable_code)]
    "app"
}

fn emit_player_issue(app: &AppHandle, kind: &str, status: Option<u16>, playback: Option<&str>) {
    let _ = app.emit(
        "player-issue",
        serde_json::json!({ "kind": kind, "status": status, "playback": playback }),
    );
}

async fn request_player_volume(
    session: &PlayerSession,
    body: Option<serde_json::Value>,
) -> Result<PlayerVolumeSettings, String> {
    let url = service_endpoint(&session.base_url, "api/player/volume/")?;
    let request = match body {
        Some(body) => session
            .client
            .post(url)
            .header("X-CSRFToken", &session.csrf_token)
            .header("Origin", session.base_url.origin().ascii_serialization())
            .json(&body),
        None => session.client.get(url),
    };
    let response = request
        .send()
        .await
        .map_err(|error| format!("Не удалось получить настройки громкости: {error}"))?;
    if !response.status().is_success() {
        return Err(response_error(response).await);
    }
    response
        .json::<PlayerVolumeSettings>()
        .await
        .map_err(|error| format!("Некорректный ответ настроек громкости: {error}"))
}

#[tauri::command]
async fn get_player_volume(state: State<'_, AppState>) -> Result<PlayerVolumeSettings, String> {
    let session = state
        .session
        .lock()
        .map_err(|_| "Не удалось получить сессию.".to_string())?
        .clone()
        .ok_or("Войдите в аккаунт устройства.")?;
    let settings = request_player_volume(&session, None).await?;
    state
        .volume_revision
        .store(settings.volume_revision, Ordering::Relaxed);
    Ok(settings)
}

#[tauri::command]
fn get_native_playback_context(
    state: State<'_, AppState>,
) -> Result<NativePlaybackContext, String> {
    let session = state
        .session
        .lock()
        .map_err(|_| "Не удалось получить сессию.".to_string())?
        .clone()
        .ok_or("Войдите в аккаунт устройства.")?;
    let cookie = session
        .cookie_jar
        .cookies(&session.base_url)
        .ok_or("Сервис не создал cookie сессии.")?
        .to_str()
        .map_err(|_| "Некорректный cookie сессии.")?
        .to_string();
    Ok(NativePlaybackContext {
        base_url: session.base_url.as_str().to_string(),
        cookie,
        csrf_token: session.csrf_token,
        app_version: env!("CARGO_PKG_VERSION"),
    })
}

#[tauri::command]
async fn set_player_volumes(
    state: State<'_, AppState>,
    music_volume: f32,
    ad_volume: f32,
) -> Result<PlayerVolumeSettings, String> {
    if !music_volume.is_finite()
        || !ad_volume.is_finite()
        || !(0.0..=1.0).contains(&music_volume)
        || !(0.0..=1.0).contains(&ad_volume)
    {
        return Err("Громкость должна быть от 0 до 100%.".into());
    }
    let session = state
        .session
        .lock()
        .map_err(|_| "Не удалось получить сессию.".to_string())?
        .clone()
        .ok_or("Войдите в аккаунт устройства.")?;
    let settings = request_player_volume(
        &session,
        Some(serde_json::json!({
            "music_volume": music_volume,
            "ad_volume": ad_volume,
        })),
    )
    .await?;
    state
        .volume_revision
        .store(settings.volume_revision, Ordering::Relaxed);
    Ok(settings)
}

#[tauri::command]
fn autostart_supported() -> bool {
    cfg!(any(target_os = "macos", target_os = "windows"))
}

#[tauri::command]
fn get_autostart_enabled(app: AppHandle) -> Result<bool, String> {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        use tauri_plugin_autostart::ManagerExt;
        app.autolaunch()
            .is_enabled()
            .map_err(|error| error.to_string())
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = app;
        Ok(false)
    }
}

#[tauri::command]
fn set_autostart_enabled(app: AppHandle, enabled: bool) -> Result<bool, String> {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        use tauri_plugin_autostart::ManagerExt;
        let manager = app.autolaunch();
        if enabled {
            manager.enable().map_err(|error| error.to_string())?;
        } else {
            manager.disable().map_err(|error| error.to_string())?;
        }
        manager.is_enabled().map_err(|error| error.to_string())
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (app, enabled);
        Ok(false)
    }
}

#[tauri::command]
async fn native_logout(state: State<'_, AppState>) -> Result<(), String> {
    let session = state
        .session
        .lock()
        .map_err(|_| "Не удалось получить сессию.".to_string())?
        .take();
    stop_heartbeat(&state);
    clear_preloaded_audio(&state);
    if let Some(session) = session {
        let url = service_endpoint(&session.base_url, "api/player/native/logout/")?;
        let _ = session
            .client
            .post(url)
            .header("X-CSRFToken", &session.csrf_token)
            .header("Origin", session.base_url.origin().ascii_serialization())
            .send()
            .await;
    }
    let _ = state.audio_commands.send(AudioCommand::Stop);
    Ok(())
}

// Keep logout from racing the final side effect of a slow request.
fn active_session_guard<'a>(
    state: &'a AppState,
    session: &PlayerSession,
) -> Result<std::sync::MutexGuard<'a, Option<PlayerSession>>, String> {
    let guard = state
        .session
        .lock()
        .map_err(|_| "Не удалось получить сессию.".to_string())?;
    if !guard
        .as_ref()
        .is_some_and(|active| Arc::ptr_eq(&active.generation, &session.generation))
    {
        return Err("Сессия завершена.".into());
    }
    Ok(guard)
}

fn clear_preloaded_audio(state: &AppState) {
    if let Ok(mut pending) = state.pending_audio.lock() {
        pending.take();
    }
    let path = state
        .preloaded_audio
        .lock()
        .ok()
        .and_then(|mut preloaded| preloaded.take().map(|track| track.path));
    if let Some(path) = path {
        let _ = std::fs::remove_file(path);
    }
}

#[tauri::command]
async fn start_playback(
    state: State<'_, AppState>,
    app: AppHandle,
) -> Result<PlaybackResult, String> {
    let session = state
        .session
        .lock()
        .map_err(|_| "Не удалось получить сессию.".to_string())?
        .clone()
        .ok_or("Войдите в аккаунт устройства.")?;
    let result = queue_response(&session, "api/player/start/", None).await?;
    let _guard = active_session_guard(&state, &session)?;
    if result.item.is_some() {
        start_heartbeat(&state, session, app);
    } else {
        stop_heartbeat(&state);
    }
    Ok(result)
}

#[tauri::command]
async fn complete_current(
    state: State<'_, AppState>,
    app: AppHandle,
    event_id: String,
) -> Result<PlaybackResult, String> {
    let session = state
        .session
        .lock()
        .map_err(|_| "Не удалось получить сессию.".to_string())?
        .clone()
        .ok_or("Сессия завершена. Войдите снова.")?;
    let buffered = state.pending_audio.lock().is_ok_and(|slot| {
        slot.as_ref().is_some_and(|job| {
            job.source == event_id
                && job.track.is_some()
                && job.done.has_changed().is_ok()
                && Arc::ptr_eq(&session.generation, &job.generation)
        })
    }) || state.preloaded_audio.lock().is_ok_and(|cached| {
        cached.as_ref().is_some_and(|track| {
            track.source_event_id == event_id
                && Arc::ptr_eq(&session.generation, &track.generation)
                && track.path.is_file()
        })
    });
    let result = queue_response(
        &session,
        "api/player/complete/",
        Some(serde_json::json!({ "event": event_id, "buffered": buffered })),
    )
    .await?;
    let _guard = active_session_guard(&state, &session)?;
    if result.item.is_some() {
        start_heartbeat(&state, session, app);
    } else {
        stop_heartbeat(&state);
    }
    Ok(result)
}

#[tauri::command]
async fn resume_player_heartbeat(state: State<'_, AppState>, app: AppHandle) -> Result<(), String> {
    let session = state
        .session
        .lock()
        .map_err(|_| "Не удалось получить сессию.".to_string())?
        .clone()
        .ok_or("Сессия завершена. Войдите снова.")?;
    let url = service_endpoint(&session.base_url, "api/player/heartbeat/")?;
    let response = session
        .client
        .post(url)
        .header("X-CSRFToken", &session.csrf_token)
        .header("Origin", session.base_url.origin().ascii_serialization())
        .send()
        .await
        .map_err(|error| format!("Не удалось проверить сессию плеера: {error}"))?;
    if !response.status().is_success() {
        return Err(response_error(response).await);
    }
    let _guard = active_session_guard(&state, &session)?;
    start_heartbeat(&state, session, app);
    Ok(())
}

#[tauri::command]
async fn skip_current(
    state: State<'_, AppState>,
    app: AppHandle,
    event_id: String,
) -> Result<PlaybackResult, String> {
    let session = state
        .session
        .lock()
        .map_err(|_| "Не удалось получить сессию.".to_string())?
        .clone()
        .ok_or("Сессия завершена. Войдите снова.")?;
    let result = queue_response(
        &session,
        "api/player/skip/",
        Some(serde_json::json!({ "event": event_id })),
    )
    .await?;
    let _guard = active_session_guard(&state, &session)?;
    if result.item.is_some() {
        start_heartbeat(&state, session, app);
    } else {
        stop_heartbeat(&state);
    }
    Ok(result)
}

fn audio_track_id(audio_url: &str, base_url: &Url) -> Option<i64> {
    let url = Url::parse(audio_url)
        .or_else(|_| base_url.join(audio_url))
        .ok()?;
    let mut parts = url.path_segments()?;
    if parts.next()? != "audio" {
        return None;
    }
    parts.next()?.parse().ok()
}

fn take_preloaded_audio(
    state: &AppState,
    session: &PlayerSession,
    source_event_id: Option<&str>,
    audio_url: &str,
) -> Option<std::path::PathBuf> {
    let expected_track_id = audio_track_id(audio_url, &session.base_url);
    let preloaded = state.preloaded_audio.lock().ok()?.take()?;
    if expected_track_id == Some(preloaded.track_id)
        && source_event_id == Some(preloaded.source_event_id.as_str())
        && Arc::ptr_eq(&session.generation, &preloaded.generation)
        && preloaded.path.is_file()
    {
        Some(preloaded.path)
    } else {
        let _ = std::fs::remove_file(preloaded.path);
        None
    }
}

#[tauri::command]
async fn preload_next_track(
    state: State<'_, AppState>,
    app: AppHandle,
    event_id: String,
) -> Result<(), String> {
    let session = state
        .session
        .lock()
        .map_err(|_| "Не удалось получить сессию.".to_string())?
        .clone()
        .ok_or("Войдите в аккаунт устройства.")?;
    clear_preloaded_audio(&state);

    let (_completion_guard, done) = tokio::sync::watch::channel(());
    let identity = done.clone();
    let (cancel, cancelled) = tokio::sync::oneshot::channel();
    {
        let _guard = active_session_guard(&state, &session)?;
        *state.pending_audio.lock().map_err(|e| e.to_string())? = Some(PendingAudio {
            source: event_id.clone(),
            track: None,
            generation: session.generation.clone(),
            done,
            _cancel: cancel,
        });
    }
    let preload_url = service_endpoint(&session.base_url, "api/player/preload/")?;
    let response = session
        .client
        .post(preload_url)
        .header("X-CSRFToken", &session.csrf_token)
        .header("Origin", session.base_url.origin().ascii_serialization())
        .json(&serde_json::json!({ "event": event_id }))
        .send()
        .await
        .map_err(|error| format!("Не удалось подготовить следующий трек: {error}"))?;
    if !response.status().is_success() {
        return Ok(());
    }
    let body: serde_json::Value = response
        .json()
        .await
        .map_err(|error| format!("Некорректный ответ предзагрузки: {error}"))?;
    let Some(item) = body.get("item") else {
        return Ok(());
    };
    if item.is_null() {
        return Ok(());
    }
    let key = item
        .get("key")
        .and_then(serde_json::Value::as_str)
        .ok_or("В ответе предзагрузки отсутствует ключ.")?;
    let audio = item
        .get("audio")
        .and_then(serde_json::Value::as_str)
        .ok_or("В ответе предзагрузки отсутствует аудио.")?;
    let track_id =
        audio_track_id(key, &session.base_url).ok_or("Некорректный ключ предзагрузки.")?;
    if audio_track_id(audio, &session.base_url) != Some(track_id) {
        return Err("Ключ предзагрузки не совпадает с аудио.".into());
    }
    let audio_url = Url::parse(audio)
        .or_else(|_| session.base_url.join(audio))
        .map_err(|error| error.to_string())?;
    if audio_url.origin() != session.base_url.origin() {
        return Err("Ссылка предзагрузки ведёт на другой сервис.".into());
    }
    {
        let mut slot = state.pending_audio.lock().map_err(|e| e.to_string())?;
        let Some(job) = slot.as_mut().filter(|job| job.done.same_channel(&identity)) else {
            return Ok(());
        };
        job.track = Some(track_id);
    }
    let download = async {
        let response = session
            .client
            .get(audio_url)
            .timeout(Duration::from_secs(900))
            .send()
            .await?
            .error_for_status()?;
        response.bytes().await
    };
    let bytes = tokio::select! {
        _ = cancelled => return Ok(()),
        result = download => result.map_err(|e| e.to_string())?,
    };
    if bytes.is_empty() {
        return Ok(());
    }
    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|error| error.to_string())?;
    std::fs::create_dir_all(&cache_dir).map_err(|error| error.to_string())?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_nanos();
    let path = cache_dir.join(format!("cityshake-preload-{stamp}.mp3"));
    std::fs::write(&path, bytes).map_err(|error| error.to_string())?;
    let _session_guard = match active_session_guard(&state, &session) {
        Ok(guard) => guard,
        Err(error) => {
            let _ = std::fs::remove_file(path);
            return Err(error);
        }
    };
    let mut slot = state.pending_audio.lock().map_err(|e| e.to_string())?;
    if !slot
        .as_ref()
        .is_some_and(|job| job.done.same_channel(&identity))
    {
        let _ = std::fs::remove_file(path);
        return Ok(());
    }
    let previous = state
        .preloaded_audio
        .lock()
        .map_err(|_| "Не удалось сохранить следующий трек.".to_string())?
        .replace(PreloadedAudio {
            source_event_id: event_id,
            track_id,
            generation: session.generation.clone(),
            path,
        });
    slot.take();
    if let Some(previous) = previous {
        let _ = std::fs::remove_file(previous.path);
    }
    Ok(())
}

fn join_preload(
    slot: &Mutex<Option<PendingAudio>>,
    generation: &Arc<()>,
    source: Option<&str>,
    track: Option<i64>,
) -> Result<Option<tokio::sync::watch::Receiver<()>>, String> {
    let mut slot = slot.lock().map_err(|e| e.to_string())?;
    if let Some(job) = slot.as_ref().filter(|job| {
        Some(job.source.as_str()) == source
            && track.is_some()
            && (job.track.is_none() || job.track == track)
            && Arc::ptr_eq(&job.generation, generation)
    }) {
        Ok(Some(job.done.clone()))
    } else {
        slot.take();
        Ok(None)
    }
}

#[tauri::command]
async fn desktop_play(
    state: State<'_, AppState>,
    app: AppHandle,
    audio_url: String,
    volume: f32,
    duration: u32,
    playback_id: String,
    preload_from_event_id: Option<String>,
) -> Result<(), String> {
    let session = state
        .session
        .lock()
        .map_err(|_| "Не удалось получить сессию.".to_string())?
        .clone()
        .ok_or("Войдите в аккаунт устройства.")?;
    let audio_url = match Url::parse(&audio_url) {
        Ok(url) => url,
        Err(_) => {
            emit_player_issue(&app, "download", None, Some(&playback_id));
            return Err("Некорректная ссылка на аудио.".into());
        }
    };
    if audio_url.scheme() != "https" && audio_url.scheme() != "http" {
        emit_player_issue(&app, "download", None, Some(&playback_id));
        return Err("Ссылка на аудио должна использовать HTTP или HTTPS.".into());
    }
    // A closed channel means the preload has either published its file or failed.
    let pending = join_preload(
        &state.pending_audio,
        &session.generation,
        preload_from_event_id.as_deref(),
        audio_track_id(audio_url.as_str(), &session.base_url),
    )?;
    if let Some(mut done) = pending {
        let _ = done.changed().await;
        active_session_guard(&state, &session).map(drop)?;
    }
    if let Some(path) = take_preloaded_audio(
        &state,
        &session,
        preload_from_event_id.as_deref(),
        audio_url.as_str(),
    ) {
        let _guard = active_session_guard(&state, &session)?;
        if state
            .audio_commands
            .send(AudioCommand::Play {
                path,
                volume: volume.clamp(0.0, 1.0),
                fallback_duration: Duration::from_secs(duration as u64),
            })
            .is_err()
        {
            emit_player_issue(&app, "play", None, Some(&playback_id));
            return Err("Не удалось передать трек аудиосистеме.".into());
        }
        return Ok(());
    }

    let response = match session
        .client
        .get(audio_url)
        .timeout(Duration::from_secs(900))
        .send()
        .await
    {
        Ok(response) => response,
        Err(error) => {
            emit_player_issue(&app, "offline", None, Some(&playback_id));
            return Err(format!("Не удалось загрузить трек: {error}"));
        }
    };
    if !response.status().is_success() {
        emit_player_issue(
            &app,
            "download",
            Some(response.status().as_u16()),
            Some(&playback_id),
        );
        let status = response.status().as_u16();
        return Err(format!(
            "{} (HTTP {status})",
            response_error(response).await
        ));
    }
    let bytes = match response.bytes().await {
        Ok(bytes) => bytes,
        Err(error) => {
            emit_player_issue(&app, "offline", None, Some(&playback_id));
            return Err(format!("Не удалось загрузить аудио: {error}"));
        }
    };
    if bytes.is_empty() {
        emit_player_issue(&app, "download", None, Some(&playback_id));
        return Err("Сервис вернул пустой аудиофайл.".into());
    }
    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|error| error.to_string())?;
    std::fs::create_dir_all(&cache_dir).map_err(|error| error.to_string())?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_nanos();
    let _guard = active_session_guard(&state, &session)?;
    let path = cache_dir.join(format!("cityshake-{stamp}.mp3"));
    std::fs::write(&path, bytes).map_err(|error| error.to_string())?;
    if let Err(error) = state.audio_commands.send(AudioCommand::Play {
        path,
        volume: volume.clamp(0.0, 1.0),
        fallback_duration: Duration::from_secs(duration as u64),
    }) {
        emit_player_issue(&app, "play", None, Some(&playback_id));
        return Err(error.to_string());
    }
    Ok(())
}

#[tauri::command]
async fn cache_audio_track(
    state: State<'_, AppState>,
    app: AppHandle,
    audio_url: String,
    playback_id: String,
) -> Result<String, String> {
    let session = state
        .session
        .lock()
        .map_err(|_| "Не удалось получить сессию.".to_string())?
        .clone()
        .ok_or("Войдите в аккаунт устройства.")?;
    let audio_url = match Url::parse(&audio_url) {
        Ok(url) => url,
        Err(_) => {
            emit_player_issue(&app, "download", None, Some(&playback_id));
            return Err("Некорректная ссылка на аудио.".into());
        }
    };
    if audio_url.origin() != session.base_url.origin()
        || (audio_url.scheme() != "https" && audio_url.scheme() != "http")
    {
        emit_player_issue(&app, "download", None, Some(&playback_id));
        return Err("Ссылка на аудио не относится к сервису Cityshake.".into());
    }
    let response = match session
        .client
        .get(audio_url)
        .timeout(Duration::from_secs(900))
        .send()
        .await
    {
        Ok(response) => response,
        Err(error) => {
            emit_player_issue(&app, "offline", None, Some(&playback_id));
            return Err(format!("Не удалось загрузить трек: {error}"));
        }
    };
    if !response.status().is_success() {
        emit_player_issue(
            &app,
            "download",
            Some(response.status().as_u16()),
            Some(&playback_id),
        );
        let status = response.status().as_u16();
        return Err(format!(
            "{} (HTTP {status})",
            response_error(response).await
        ));
    }
    let bytes = match response.bytes().await {
        Ok(bytes) => bytes,
        Err(error) => {
            emit_player_issue(&app, "offline", None, Some(&playback_id));
            return Err(format!("Не удалось загрузить аудио: {error}"));
        }
    };
    if bytes.is_empty() {
        emit_player_issue(&app, "download", None, Some(&playback_id));
        return Err("Сервис вернул пустой аудиофайл.".into());
    }
    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|error| error.to_string())?;
    std::fs::create_dir_all(&cache_dir).map_err(|error| error.to_string())?;
    if let Ok(entries) = std::fs::read_dir(&cache_dir) {
        let stale_before =
            std::time::SystemTime::now().checked_sub(Duration::from_secs(72 * 60 * 60));
        for entry in entries.flatten() {
            let path = entry.path();
            if !path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with("cityshake-audio-") && name.ends_with(".mp3"))
            {
                continue;
            }
            let stale = stale_before
                .zip(
                    entry
                        .metadata()
                        .ok()
                        .and_then(|metadata| metadata.modified().ok()),
                )
                .is_some_and(|(cutoff, modified)| modified < cutoff);
            if stale {
                let _ = std::fs::remove_file(path);
            }
        }
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_nanos();
    let path = cache_dir.join(format!("cityshake-audio-{stamp}.mp3"));
    std::fs::write(&path, bytes).map_err(|error| error.to_string())?;
    Url::from_file_path(path)
        .map(|url| url.to_string())
        .map_err(|_| "Не удалось подготовить локальный файл аудио.".to_string())
}

#[tauri::command]
fn desktop_set_volume(state: State<'_, AppState>, volume: f32) -> Result<(), String> {
    state
        .audio_commands
        .send(AudioCommand::SetVolume(volume.clamp(0.0, 1.0)))
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn desktop_pause(state: State<'_, AppState>) -> Result<(), String> {
    state
        .audio_commands
        .send(AudioCommand::Pause)
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn desktop_resume(state: State<'_, AppState>) -> Result<(), String> {
    state
        .audio_commands
        .send(AudioCommand::Resume)
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn desktop_stop(state: State<'_, AppState>) -> Result<(), String> {
    state
        .audio_commands
        .send(AudioCommand::Stop)
        .map_err(|error| error.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_native_audio::init())
        .plugin(tauri_plugin_opener::init());

    #[cfg(any(target_os = "macos", target_os = "windows"))]
    let builder = builder
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build());

    builder
        .setup(|app| {
            app.manage(AppState::new(app.handle()));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            native_login,
            android_release_version,
            get_native_client_metadata,
            report_player_issues,
            restore_login,
            get_native_playback_context,
            clear_saved_credentials,
            native_logout,
            autostart_supported,
            get_autostart_enabled,
            set_autostart_enabled,
            get_player_volume,
            set_player_volumes,
            start_playback,
            complete_current,
            resume_player_heartbeat,
            skip_current,
            preload_next_track,
            desktop_play,
            cache_audio_track,
            desktop_set_volume,
            desktop_pause,
            desktop_resume,
            desktop_stop
        ])
        .run(tauri::generate_context!())
        .expect("failed to run Cityshake Player");
}

#[cfg(test)]
mod playback_telemetry_tests {
    use super::desktop_playback_status;
    use std::time::Duration;

    #[test]
    fn reports_only_recent_audio_progress_as_playing() {
        assert_eq!(
            desktop_playback_status(true, false, true, Duration::from_secs(14), None),
            Some("playing")
        );
        assert_eq!(
            desktop_playback_status(true, false, false, Duration::from_secs(4), None),
            Some("recovering")
        );
    }

    #[test]
    fn reports_explicit_pause_even_when_progress_is_old() {
        assert_eq!(
            desktop_playback_status(true, true, true, Duration::from_secs(90), None),
            Some("paused")
        );
    }

    #[test]
    fn stalled_without_recovery_or_after_long_recovery() {
        assert_eq!(
            desktop_playback_status(true, false, true, Duration::from_secs(15), None),
            Some("stalled")
        );
        assert_eq!(
            desktop_playback_status(
                true,
                false,
                true,
                Duration::from_secs(70),
                Some(Duration::from_secs(59)),
            ),
            Some("recovering")
        );
        assert_eq!(
            desktop_playback_status(
                true,
                false,
                true,
                Duration::from_secs(70),
                Some(Duration::from_secs(60)),
            ),
            Some("stalled")
        );
    }

    #[test]
    fn no_active_track_has_no_playback_telemetry() {
        assert_eq!(
            desktop_playback_status(false, false, false, Duration::ZERO, None),
            None
        );
    }
}

#[cfg(test)]
mod download_tests {
    use super::*;
    #[tokio::test]
    async fn matching_download_waits_and_mismatches_cancel() {
        let session = Arc::new(());
        for (generation, source, track, matches) in [
            (session.clone(), "event", 7, true),
            (session.clone(), "ad", 7, false),
            (session.clone(), "event", 8, false),
            (Arc::new(()), "event", 7, false),
        ] {
            let (finish, done) = tokio::sync::watch::channel(());
            let (cancel, cancelled) = tokio::sync::oneshot::channel();
            let slot = Mutex::new(Some(PendingAudio {
                source: "event".into(),
                track: Some(7),
                generation: session.clone(),
                done,
                _cancel: cancel,
            }));
            let result = join_preload(&slot, &generation, Some(source), Some(track)).unwrap();
            assert_eq!(result.is_some(), matches);
            if let Some(mut receiver) = result {
                assert!(
                    tokio::time::timeout(Duration::from_millis(5), receiver.changed())
                        .await
                        .is_err()
                );
                drop(finish);
                assert!(receiver.changed().await.is_err());
            } else {
                assert!(cancelled.await.is_err());
            }
        }
    }
}
