import { checkAborted, extractHttpStatus, isTransient, withRecovery } from './recovery.js'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { getVersion } from '@tauri-apps/api/app'
import { getCurrentWindow, LogicalSize } from '@tauri-apps/api/window'
import { IssueReporter } from './issue-reporter.js'
import {
  addStateListener,
  clearProgressCheckpoint,
  dispose,
  getProgressCheckpoint,
  getState,
  initialize,
  pause as pauseNative,
  play as playNative,
  setSource,
} from 'tauri-plugin-native-audio-api'
import './styles.css'

const SERVICE_URL = 'https://player.cityshake.media'
const MUSIC_VOLUME_KEY = 'cityshake-player.music-volume'
const AD_VOLUME_KEY = 'cityshake-player.ad-volume'
const AUTOSTART_ASKED_KEY = 'cityshake-player.autostart-asked'
const WINDOW_SIZE_KEY = 'cityshake-player.window-size'
const isAndroid = /Android/i.test(navigator.userAgent)
if (isAndroid) {
  document.documentElement.dataset.clientPlatform = 'android'
  document.documentElement.dataset.mobileScreen = 'home'
}
const loginForm = document.querySelector('#connect-form')
const usernameInput = document.querySelector('#player-username')
const passwordInput = document.querySelector('#player-password')
const formError = document.querySelector('#form-error')
const loginCopy = document.querySelector('#login-copy')
const restoreActions = document.querySelector('#restore-actions')
const restoreMessage = document.querySelector('#restore-message')
const submitButton = loginForm.querySelector('button[type="submit"]')
const submitLabel = document.querySelector('#submit-label')
const connectView = document.querySelector('#connect-view')
const playerView = document.querySelector('#player-view')
const playerError = document.querySelector('#player-error')
const playButton = document.querySelector('#play-toggle')
const playLabel = document.querySelector('#play-label')
const playDescription = document.querySelector('#play-description')
const musicVolumeInput = document.querySelector('#music-volume')
const adVolumeInput = document.querySelector('#ad-volume')
const historyList = document.querySelector('#history-list')
const historyEmpty = document.querySelector('#history-empty')
const autostartSetting = document.querySelector('#autostart-setting')
const autostartToggle = document.querySelector('#autostart-toggle')
const autostartDialog = document.querySelector('#autostart-dialog')
const autostartEnableButton = document.querySelector('#autostart-enable')
const autostartSkipButton = document.querySelector('#autostart-skip')
const checkUpdatesButton = document.querySelector('#check-updates')
const playerSettings = document.querySelector('.player-settings')
const updateStatus = document.querySelector('#update-status')
const updateDialog = document.querySelector('#update-dialog')
const updateMessage = document.querySelector('#update-message')
const updateLaterButton = document.querySelector('#update-later')
const updateInstallButton = document.querySelector('#update-install')
const logoutDialog = document.querySelector('#logout-dialog')
const logoutCancelButton = document.querySelector('#logout-cancel')
const logoutConfirmButton = document.querySelector('#logout-confirm')
const mobileNavigation = document.querySelector('#player-navigation')
const mobileSettingsContent = document.querySelector('#mobile-settings-content')
const mobileNavigationButtons = [...mobileNavigation.querySelectorAll('[data-mobile-screen]')]

if (isAndroid) {
  mobileSettingsContent.append(playerSettings)
  playerSettings.open = true
}

const initialMusicVolume = readVolume(MUSIC_VOLUME_KEY, 0.8)
let adVolumeSaved = hasSavedVolume(AD_VOLUME_KEY)
let autostartSupported = false
let pendingDesktopUpdate = null
let pendingAndroidUpdate = null
let checkingForUpdates = false
let playbackRetryTimer = null
let playbackRetryAttempt = 0
let restoreRetryTimer = null
let isLoggingOut = false
let sessionRecoveryPromise = null
let heartbeatResumeTimer = null
let lastNativeCompletedPlaybackId = null
let lastNativeHeartbeatErrorStatus = null
let consecutivePlaybackFailures = 0
let desktopSkippingPlaybackId = null
let playbackController = new AbortController()
let volumeSyncTimer = null

const state = {
  player: null,
  currentItem: null,
  nativeContext: null,
  pendingAndroidCheckpoint: null,
  isPlaying: false,
  isCompleting: false,
  nativeReady: false,
  nativeCurrentTime: null,
  nativeDuration: null,
  elapsedBase: 0,
  startedAt: null,
  history: [],
  musicVolume: initialMusicVolume,
  adVolume: readVolume(AD_VOLUME_KEY, initialMusicVolume),
  volumeRevision: null,
}

const issueReporter = new IssueReporter({
  sendBatch: ({ playerId, events }) => invoke('report_player_issues', {
    playerId: Number(playerId),
    events,
  }),
})
let issueRetryTimer = null

window.addEventListener('offline', () => reportPlayerIssue('offline'))
window.addEventListener('online', () => { void issueReporter.flush() })

musicVolumeInput.value = String(state.musicVolume)
adVolumeInput.value = String(state.adVolume)
setTheme(localStorage.getItem('cityshake-player-theme') === 'light')
document.querySelector('#light-theme-toggle').checked = document.documentElement.dataset.playerTheme === 'light'
document.querySelector('#autoplay-on-entry').checked = localStorage.getItem('cityshake-player-autoplay') === 'true'

loginForm.addEventListener('submit', login)
loginForm.hidden = true
playButton.addEventListener('click', togglePlayback)
document.querySelector('#logout-button').addEventListener('click', requestLogout)
document.querySelector('#restore-logout').addEventListener('click', requestLogout)
logoutCancelButton.addEventListener('click', () => logoutDialog.close())
logoutConfirmButton.addEventListener('click', async () => {
  logoutDialog.close()
  await logout()
})
if (!isAndroid) {
  document.addEventListener('pointerdown', (event) => {
    if (playerSettings.open && !playerSettings.contains(event.target)) playerSettings.open = false
  })
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && playerSettings.open) playerSettings.open = false
  })
}
mobileNavigation.addEventListener('click', (event) => {
  const button = event.target.closest('[data-mobile-screen]')
  if (!button || !isAndroid) return
  document.documentElement.dataset.mobileScreen = button.dataset.mobileScreen
  mobileNavigationButtons.forEach((item) => {
    if (item === button) item.setAttribute('aria-current', 'page')
    else item.removeAttribute('aria-current')
  })
  window.scrollTo(0, 0)
})
document.querySelector('#retry-restore').addEventListener('click', restoreSavedAccount)
autostartToggle.addEventListener('change', updateAutostartSetting)
autostartEnableButton.addEventListener('click', enableAutostartFromPrompt)
autostartSkipButton.addEventListener('click', dismissAutostartPrompt)
autostartDialog.addEventListener('cancel', () => localStorage.setItem(AUTOSTART_ASKED_KEY, 'true'))
checkUpdatesButton.addEventListener('click', () => {
  checkForUpdates(true)
})
updateLaterButton.addEventListener('click', () => updateDialog.close())
updateInstallButton.addEventListener('click', installAvailableUpdate)
document.querySelector('#light-theme-toggle').addEventListener('change', (event) => setTheme(event.currentTarget.checked))
document.querySelector('#autoplay-on-entry').addEventListener('change', (event) => {
  localStorage.setItem('cityshake-player-autoplay', String(event.currentTarget.checked))
})
musicVolumeInput.addEventListener('input', () => updateVolume('music', musicVolumeInput.value))
adVolumeInput.addEventListener('input', () => updateVolume('ad', adVolumeInput.value))
bindPlaybackEvents().catch((error) => showError(error))
initializeApp().catch((error) => showRestoreError(error))
window.setInterval(updateProgress, 500)

async function saveAndroidAccount({ username, password }) {
  const { cookie, csrfToken } = await invoke('get_native_playback_context')
  await invoke('plugin:native-audio|save_credentials', {
    username, password, previous: JSON.stringify({ cookie, csrfToken }),
  })
}

async function restoreAndroidAccount(saved) {
  const result = await invoke('native_login', {
    baseUrl: SERVICE_URL, username: saved.username, password: saved.password,
    previous: saved.previous ? JSON.parse(saved.previous) : null,
  })
  if (!isLoggingOut) await saveAndroidAccount(saved)
  return result
}

async function bindPlaybackEvents() {
  await listen('player-session-error', ({ payload }) => {
    showError(payload?.message || payload)
    if (Number(payload?.status) === 401) void recoverPlayerSession()
  })
  await listen('player-issue', ({ payload }) => {
    reportPlayerIssue(payload.kind, { status: payload.status, playback: payload.playback })
  })
  await listen('player-heartbeat-recovered', () => {
    issueReporter.recover('heartbeat', 'offline')
    void issueReporter.flush()
  })
  await listen('player-volume-updated', ({ payload }) => applyPlayerVolumeSettings(payload))
  if (isAndroid) {
    await addStateListener((nativeState) => {
      syncAndroidNativeState(nativeState)
    })
    return
  }

  await listen('player-track-ended', () => handleTrackEnded())
  await listen('desktop-playback-progress', ({ payload }) => {
    state.nativeCurrentTime = payload.currentTime
    state.nativeDuration = payload.duration
    updateProgress()
  })
  await listen('player-playback-error', ({ payload }) => {
    const failedItem = state.currentItem
    state.startedAt = null
    setPlaybackState(false)
    if (failedItem) {
      reportPlayerIssue('play', { playback: failedItem.id })
      void skipFailedItem(failedItem, payload, playbackController.signal)
    } else {
      showError(payload)
    }
  })
  await listen('player-playback-recovered', () => {
    playerError.textContent = ''
    state.startedAt = Date.now()
    issueReporter.recover('play', 'offline')
    setPlaybackState(true)
  })
}

async function login(event) {
  event.preventDefault()
  hideFormError()
  if (!usernameInput.value.trim() || !passwordInput.value) {
    showFormError('Введите логин и пароль устройства.')
    return
  }

  setLoginBusy(true, 'Подключаемся…')
  try {
    const result = await invoke('native_login', {
      baseUrl: SERVICE_URL,
      username: usernameInput.value.trim(),
      password: passwordInput.value,
    })
    if (isAndroid) {
      try {
        await saveAndroidAccount({
          username: usernameInput.value.trim(),
          password: passwordInput.value,
        })
      } catch (error) {
        await invoke('native_logout').catch(() => {})
        throw error
      }
    }
    passwordInput.value = ''
    await enterPlayer(result)
  } catch (error) {
    showFormError(errorText(error))
  } finally {
    setLoginBusy(false)
  }
}

async function initializeApp() {
  await restoreDesktopWindowSize().catch((error) => console.warn('Не удалось восстановить размер окна:', error))
  try {
    await initializeAutostartSetting()
  } catch {
    autostartSupported = false
    autostartSetting.hidden = true
  }
  await restoreSavedAccount()
  window.setTimeout(() => checkForUpdates(), 1200)
}

async function checkForUpdates(manual = false) {
  if (checkingForUpdates) return
  checkingForUpdates = true
  checkUpdatesButton.disabled = true
  if (manual) {
    checkUpdatesButton.textContent = 'Проверяю…'
    setUpdateStatus('Проверяем новую версию…', 'checking')
  }

  try {
    if (isAndroid) {
      await checkAndroidRelease()
    } else {
      await checkDesktopRelease()
    }
  } catch (error) {
    console.warn('Не удалось проверить обновления Cityshake Player:', error)
    setUpdateStatus(updateCheckErrorMessage(error), 'error')
  } finally {
    checkingForUpdates = false
    checkUpdatesButton.disabled = false
    checkUpdatesButton.textContent = 'Проверить'
  }
}

async function checkDesktopRelease() {
  const { check } = await import('@tauri-apps/plugin-updater')
  pendingDesktopUpdate = await check()
  pendingAndroidUpdate = null

  if (!pendingDesktopUpdate) {
    setUpdateStatus(`Версия ${await getVersion()} актуальна.`, 'success')
    return
  }

  setUpdateStatus(`Доступна версия ${pendingDesktopUpdate.version}.`, 'available')
  await showUpdatePrompt({
    version: pendingDesktopUpdate.version,
    actionLabel: 'Установить',
  })
}

async function checkAndroidRelease() {
  pendingDesktopUpdate = null
  pendingAndroidUpdate = null
  const version = (await invoke('android_release_version')).replace(/^v/, '')
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Некорректная версия обновления')
  const currentVersion = await getVersion()
  if (!isVersionNewer(version, currentVersion)) {
    setUpdateStatus(`Версия ${currentVersion} актуальна.`, 'success')
    return
  }
  const downloadUrl = `https://github.com/ikstema/cs-music-player/releases/download/v${version}/cityshake-player-android-arm64.apk`
  pendingAndroidUpdate = { version, downloadUrl }
  setUpdateStatus(`Доступна версия ${release.tag_name}.`, 'available')
  await showUpdatePrompt({ version: release.tag_name, actionLabel: 'Обновить' })
}

function setUpdateStatus(message, state) {
  updateStatus.textContent = message
  updateStatus.dataset.state = state
}

function updateCheckErrorMessage(error) {
  const message = errorText(error)
  if (
    navigator.onLine === false
    || error?.name === 'TypeError'
    || /failed to fetch|network|connection|connect|dns|resolve|unreachable|no route to host|timed?\s*out|offline/i.test(message)
  ) {
    return 'Нет связи с сервером обновлений. Проверьте интернет и повторите проверку.'
  }

  const status = message.match(/\bHTTP\s+(\d{3})\b/i)
  if (status) return `Сервис обновлений ответил ошибкой ${status[1]}. Попробуйте позже.`
  return `Не удалось проверить обновления: ${message}`
}

async function showUpdatePrompt({ version, actionLabel }) {
  if (autostartDialog.open) {
    await new Promise((resolve) => autostartDialog.addEventListener('close', resolve, { once: true }))
  }
  if (updateDialog.open) return

  updateMessage.textContent = `Доступна версия ${version}. Установить обновление сейчас?`
  updateInstallButton.textContent = actionLabel
  updateInstallButton.disabled = false
  updateDialog.showModal()
}

async function installAvailableUpdate() {
  updateInstallButton.disabled = true
  if (pendingAndroidUpdate) {
    updateInstallButton.textContent = 'Скачиваем обновление…'
    try {
      await invoke('plugin:native-audio|install_update', { url: pendingAndroidUpdate.downloadUrl })
      updateDialog.close()
      setUpdateStatus('Подтвердите установку в системном окне Android.', 'success')
    } catch (error) {
      setUpdateStatus(`Не удалось установить обновление: ${errorText(error)}`, 'error')
      updateInstallButton.textContent = 'Повторить'
      updateInstallButton.disabled = false
    }
    return
  }

  if (!pendingDesktopUpdate) return
  updateInstallButton.textContent = 'Скачиваем обновление…'
  try {
    await pendingDesktopUpdate.downloadAndInstall()
    const { relaunch } = await import('@tauri-apps/plugin-process')
    await relaunch()
  } catch (error) {
    setUpdateStatus(`Не удалось установить обновление: ${errorText(error)}`, 'error')
    updateInstallButton.textContent = 'Повторить'
    updateInstallButton.disabled = false
  }
}

function isVersionNewer(candidate, current) {
  const parts = (value) => String(value).trim().replace(/^[vV]/, '').split(/[.+-]/).slice(0, 3).map((part) => Number.parseInt(part, 10) || 0)
  const candidateParts = parts(candidate)
  const currentParts = parts(current)
  for (let index = 0; index < 3; index += 1) {
    if (candidateParts[index] !== currentParts[index]) return candidateParts[index] > currentParts[index]
  }
  return false
}

async function initializeAutostartSetting() {
  autostartSupported = await invoke('autostart_supported')
  autostartSetting.hidden = !autostartSupported
  if (autostartSupported) {
    autostartToggle.checked = await invoke('get_autostart_enabled')
  }
}

async function maybePromptAutostart() {
  if (!autostartSupported) return

  const enabled = await invoke('get_autostart_enabled')
  autostartToggle.checked = enabled
  if (enabled) {
    localStorage.setItem(AUTOSTART_ASKED_KEY, 'true')
    return
  }
  if (localStorage.getItem(AUTOSTART_ASKED_KEY) !== 'true' && !autostartDialog.open) {
    autostartDialog.showModal()
  }
}

async function updateAutostartSetting() {
  if (!autostartSupported) return
  const requested = autostartToggle.checked
  autostartToggle.disabled = true
  try {
    autostartToggle.checked = await invoke('set_autostart_enabled', { enabled: requested })
    if (autostartToggle.checked) localStorage.setItem(AUTOSTART_ASKED_KEY, 'true')
  } catch (error) {
    autostartToggle.checked = !requested
    showError(error)
  } finally {
    autostartToggle.disabled = false
  }
}

async function enableAutostartFromPrompt() {
  autostartEnableButton.disabled = true
  try {
    autostartToggle.checked = await invoke('set_autostart_enabled', { enabled: true })
    localStorage.setItem(AUTOSTART_ASKED_KEY, 'true')
    autostartDialog.close()
  } catch (error) {
    showError(error)
  } finally {
    autostartEnableButton.disabled = false
  }
}

function dismissAutostartPrompt() {
  localStorage.setItem(AUTOSTART_ASKED_KEY, 'true')
  autostartDialog.close()
}

async function restoreSavedAccount() {
  clearTimeout(restoreRetryTimer)
  if (isLoggingOut || state.player) return
  loginForm.hidden = true
  restoreActions.hidden = true
  loginCopy.textContent = 'Проверяем сохранённый вход…'

  try {
    let result = await invoke('restore_login', { baseUrl: SERVICE_URL })
    if (!result && isAndroid) {
      const saved = await invoke('plugin:native-audio|load_credentials')
      if (!saved?.hasCredentials) {
        showFreshLogin()
        return
      }
      result = await restoreAndroidAccount(saved)
    }
    if (!result) {
      showFreshLogin()
      return
    }

    await enterPlayer(result)
  } catch (error) {
    if (!state.player && isTransient(error)) {
      showRestoreError('Нет связи с сервисом. Повторим подключение через 15 с.')
      restoreRetryTimer = window.setTimeout(restoreSavedAccount, 15_000)
    } else {
      showRestoreError(error)
    }
  }
}

function showFreshLogin() {
  loginCopy.textContent = 'Войдите с доступом, выданным администратором.'
  loginForm.hidden = false
  restoreActions.hidden = true
}

function showRestoreError(error) {
  loginCopy.textContent = 'Не удалось восстановить подключение к сохранённому аккаунту.'
  restoreMessage.textContent = errorText(error)
  restoreActions.hidden = false
  loginForm.hidden = true
}

async function enterPlayer(result) {
  const identity = normalizePlayerIdentity(result.player)
  playbackController = new AbortController()
  state.player = { ...result.player, ...identity }
  state.volumeRevision = null
  persistInitialVolumeLevels()
  try {
    applyPlayerVolumeSettings(await invoke('get_player_volume'))
  } catch (error) {
    console.warn('Не удалось получить настройки громкости плеера:', error)
    if (Number(extractHttpStatus(error)) === 401) await recoverPlayerSession()
  }
  document.querySelector('#connection-label').textContent = [identity.client, identity.location, identity.name]
    .filter(Boolean)
    .join(' · ')
  document.querySelector('#footer-location').textContent = identity.location
  document.querySelector('#track-overline').textContent = `ВАШ ЭФИР · ${(identity.location || 'CITYSHAKE').toUpperCase()}`
  connectView.hidden = true
  playerView.hidden = false
  if (isAndroid) {
    try {
      if (!state.nativeReady) {
        await initialize()
        state.nativeReady = true
      }
      state.nativeContext = await invoke('get_native_playback_context')
      await invoke('plugin:native-audio|set_volume', { ...state.nativeContext })
      const nativeState = await getState()
      state.pendingAndroidCheckpoint = await getProgressCheckpoint()
      syncAndroidNativeState(nativeState)
      if (nativeState.playbackId) await resumeHeartbeatWhenAccepted()
    } catch (error) {
      console.warn('Не удалось восстановить фоновый плеер:', error)
      setTrack(null)
      setPlaybackState(false)
    }
  } else {
    setTrack(null)
    setPlaybackState(false)
  }
  await configureIssueReporting(state.player.id)
  try {
    await maybePromptAutostart()
  } catch (error) {
    showError(error)
  }
  const hasNativeAndroidTrack = isAndroid && Boolean(state.currentItem?.id)
  const hasRecentAndroidCheckpoint = isAndroid && isRecentPlaybackCheckpoint(state.pendingAndroidCheckpoint)
  if (!hasNativeAndroidTrack && (hasRecentAndroidCheckpoint || document.querySelector('#autoplay-on-entry').checked)) {
    await startOrRetry()
  }
}

function isRecentPlaybackCheckpoint(checkpoint) {
  return checkpoint?.playbackId
    && Date.now() - Number(checkpoint.updatedAtMs) < 6 * 60 * 60 * 1000
    && ['playing', 'paused', 'ended'].includes(checkpoint.status)
}

function syncAndroidNativeState(nativeState) {
  if (!nativeState) return
  const heartbeatErrorStatus = Number(nativeState.heartbeatErrorStatus) || null
  if (heartbeatErrorStatus == null) {
    lastNativeHeartbeatErrorStatus = null
  } else if (heartbeatErrorStatus !== lastNativeHeartbeatErrorStatus) {
    lastNativeHeartbeatErrorStatus = heartbeatErrorStatus
    const message = nativeState.heartbeatErrorMessage || `Ошибка heartbeat (${heartbeatErrorStatus}).`
    if (heartbeatErrorStatus === 401) {
      void recoverPlayerSession()
    } else if (heartbeatErrorStatus === 409) {
      playerError.textContent = 'Ждём подтверждения сессии от сервера…'
      void resumeHeartbeatWhenAccepted()
    } else {
      showError(message)
    }
  }
  state.nativeCurrentTime = Number(nativeState.currentTime) || 0
  state.nativeDuration = Number(nativeState.duration) || 0
  const completedPlaybackId = nativeState.status === 'ended' ? nativeState.playbackId : nativeState.completedPlaybackId
  if (completedPlaybackId && completedPlaybackId !== lastNativeCompletedPlaybackId) {
    if (state.currentItem?.id === completedPlaybackId) addHistoryItem(state.currentItem)
    lastNativeCompletedPlaybackId = completedPlaybackId
  }

  if (nativeState.playbackId) {
    if (state.currentItem?.id !== nativeState.playbackId) {
      state.currentItem = {
        id: nativeState.playbackId,
        kind: nativeState.kind || 'music',
        title: nativeState.title || 'Воспроизведение',
        artist: nativeState.artist || 'Cityshake Media',
        coverUrl: nativeState.coverUrl || '',
        duration: state.nativeDuration,
        audioUrl: '',
      }
      setTrack(state.currentItem)
    }
    state.elapsedBase = state.nativeCurrentTime
    state.startedAt = nativeState.status === 'playing' ? Date.now() : null
  } else if (!['loading', 'error'].includes(nativeState.status)) {
    state.currentItem = null
    state.startedAt = null
    setTrack(null)
  }

  setPlaybackState(nativeState.status === 'playing')
  if (nativeState.status === 'ended' && nativeState.playbackId) {
    document.querySelector('#live-label').textContent = 'ПОДКЛЮЧЕНИЕ'
    playLabel.textContent = 'Ожидаем следующий трек'
    playDescription.textContent = 'Эфир продолжится автоматически'
  }
  if (nativeState.status === 'error' && nativeState.error) {
    reportPlayerFailure('play', nativeState.error, nativeState.playbackId)
    showError(nativeState.error)
    if (extractHttpStatus(nativeState.error) === 401) void recoverPlayerSession()
  } else if (nativeState.status === 'playing' || nativeState.status === 'paused') {
    playerError.textContent = ''
  }
  updateProgress()
}

async function recoverPlayerSession() {
  if (sessionRecoveryPromise || isLoggingOut || !state.player) return sessionRecoveryPromise
  sessionRecoveryPromise = (async () => {
    let result
    if (isAndroid) {
      const saved = await invoke('plugin:native-audio|load_credentials')
      if (!saved?.hasCredentials) throw new Error('Сессия истекла. Войдите в аккаунт снова.')
      result = await restoreAndroidAccount(saved)
    } else {
      result = await invoke('restore_login', { baseUrl: SERVICE_URL, force: true })
    }
    if (!result) throw new Error('Не удалось восстановить сессию. Войдите в аккаунт снова.')
    state.player = { ...result.player, ...normalizePlayerIdentity(result.player) }
    if (isAndroid) {
      state.nativeContext = await invoke('get_native_playback_context')
      await invoke('plugin:native-audio|set_volume', { ...state.nativeContext })
    }
    try {
      applyPlayerVolumeSettings(await invoke('get_player_volume'))
    } catch {}
    await resumeHeartbeatWhenAccepted()
    await configureIssueReporting(state.player.id)
    playerError.textContent = ''
  })().catch((error) => {
    showError(error)
  }).finally(() => {
    sessionRecoveryPromise = null
  })
  return sessionRecoveryPromise
}

async function resumeHeartbeatWhenAccepted() {
  if (heartbeatResumeTimer !== null) {
    clearTimeout(heartbeatResumeTimer)
    heartbeatResumeTimer = null
  }
  try {
    await invoke('resume_player_heartbeat')
    if (isAndroid) {
      await invoke('plugin:native-audio|set_playback_heartbeat_active', { active: true })
    }
    return true
  } catch (error) {
    if (Number(extractHttpStatus(error)) === 409 && !isLoggingOut) {
      playerError.textContent = 'Ждём подтверждения сессии от сервера…'
      heartbeatResumeTimer = window.setTimeout(() => {
        heartbeatResumeTimer = null
        void resumeHeartbeatWhenAccepted()
      }, 30_000)
      return false
    }
    if (Number(extractHttpStatus(error)) === 401) void recoverPlayerSession()
    else showError(error)
    return false
  }
}

let issueConnectGeneration = 0

async function configureIssueReporting(playerId) {
  const generation = ++issueConnectGeneration
  issueReporter.disconnect()
  if (issueRetryTimer !== null) {
    clearInterval(issueRetryTimer)
    issueRetryTimer = null
  }
  if (playerId == null) {
    stopIssueReporting()
    return
  }

  try {
    const metadata = await invoke('get_native_client_metadata')
    if (generation !== issueConnectGeneration || state.player?.id !== playerId || isLoggingOut) return
    const connected = issueReporter.connect({
      playerId,
      platform: metadata.platform,
      appVersion: metadata.appVersion,
    })
    if (!connected) return
    if (issueRetryTimer !== null) clearInterval(issueRetryTimer)
    issueRetryTimer = window.setInterval(() => { void issueReporter.flush() }, 30_000)
    void issueReporter.flush()
  } catch (error) {
    console.warn('Не удалось подготовить очередь отчётов плеера:', error)
  }
}

function stopIssueReporting() {
  issueConnectGeneration += 1
  issueReporter.disconnect()
  if (issueRetryTimer !== null) {
    clearInterval(issueRetryTimer)
    issueRetryTimer = null
  }
}

function normalizePlayerIdentity(player) {
  const client = String(player?.client || '').trim()
  const rawLocation = String(player?.location || '').trim()
  const rawPlayer = String(player?.name || '').trim()
  return {
    client,
    location: removeIdentityPrefix(rawLocation, client),
    name: removeIdentityPrefix(rawPlayer, rawLocation),
  }
}

function removeIdentityPrefix(value, prefix) {
  if (!value || !prefix) return value
  const expected = `${prefix} · `
  return value.toLocaleLowerCase().startsWith(expected.toLocaleLowerCase())
    ? value.slice(expected.length).trim()
    : value
}

async function startOrRetry() {
  if (!state.player || isLoggingOut || state.isCompleting || playButton.disabled) return
  clearPlaybackRetry()
  playerError.textContent = ''
  setPlayBusy(true, 'Подготавливаем эфир…')
  const { signal } = playbackController
  let startRequestStarted = false
  let startRequestCompleted = false
  try {
    if (isAndroid && !state.nativeReady) {
      await initialize()
      state.nativeReady = true
    }
    startRequestStarted = true
    const result = await withRecovery(() => invoke('start_playback'), signal, retryNotice('start'))
    startRequestCompleted = true
    issueReporter.recover('start', 'offline')
    if (!result.item) {
      if (isPlayerSessionBusy(result.message)) {
        schedulePlaybackRetry()
        return
      }
      reportPlayerIssue('empty')
      clearPlaybackRetry(true)
      setTrack(null)
      setPlaybackState(false)
      showError(result.message || 'В плейлисте пока нет доступных треков.')
      return
    }
    if (isAndroid) await invoke('plugin:native-audio|set_playback_heartbeat_active', { active: true })
    issueReporter.recover('empty')
    clearPlaybackRetry(true)
    const checkpoint = state.pendingAndroidCheckpoint
    state.pendingAndroidCheckpoint = null
    if (isAndroid && checkpoint?.playbackId === result.item.id && checkpoint.status === 'ended') {
      state.currentItem = result.item
      await handleTrackEnded()
    } else {
      const resumeCheckpoint = isAndroid && checkpoint?.playbackId === result.item.id
        ? checkpoint
        : null
      await playWithRecovery(result.item, signal, { resumeCheckpoint })
    }
  } catch (error) {
    if (signal.aborted) return
    setTrack(null)
    if (isPlayerSessionBusy(error)) schedulePlaybackRetry()
    else {
      if (startRequestStarted && !startRequestCompleted) reportPlayerFailure('start', error)
      clearPlaybackRetry(true)
      showError(error)
    }
  } finally {
    if (!signal.aborted) setPlayBusy(false)
  }
}

function isPlayerSessionBusy(error) {
  const message = errorText(error)
  return message.startsWith('__PLAYER_SESSION_BUSY__:')
    || /плеер.{0,80}(?:используется на другом устройстве|занят)|player.{0,80}(?:already in use|in use by another device)/i.test(message)
}

function clearPlaybackRetry(resetAttempt = false) {
  if (playbackRetryTimer !== null) {
    clearTimeout(playbackRetryTimer)
    playbackRetryTimer = null
  }
  if (resetAttempt) playbackRetryAttempt = 0
}

function schedulePlaybackRetry(retry = () => startOrRetry()) {
  if (!state.player || isLoggingOut || playbackRetryTimer !== null) return
  const delayMs = Math.min(10_000, 2_000 + playbackRetryAttempt * 1_500)
  playbackRetryAttempt += 1
  playerError.textContent = 'Предыдущая сессия ещё завершается. Повторяем подключение…'
  playbackRetryTimer = window.setTimeout(() => {
    playbackRetryTimer = null
    if (state.player && !isLoggingOut && !state.isPlaying && !state.isCompleting) {
      void retry()
    }
  }, delayMs)
}

function retryNotice(kind, id) {
  return (error, delay) => {
    if (kind !== 'download') reportPlayerFailure(kind, error, id)
    setPlaybackState(false)
    setPlayBusy(true, 'Восстанавливаем эфир…')
    playerError.textContent = `Нет связи с сервисом. Повтор через ${delay / 1000} с.`
  }
}

async function playWithRecovery(item, signal, options = {}) {
  try {
    await withRecovery(() => playItem(item, signal, options), signal, retryNotice('download', item.id))
    consecutivePlaybackFailures = 0
    playerError.textContent = ''
  } catch (error) {
    if (!signal.aborted && Number(extractHttpStatus(error)) === 401 && !options.sessionRecovered) {
      await recoverPlayerSession()
      return playWithRecovery(item, signal, { ...options, sessionRecovered: true })
    }
    if (isSkippablePlaybackError(error)) {
      await skipFailedItem(item, error, signal)
      return
    }
    throw error
  }
}

function isSkippablePlaybackError(error) {
  if (isTransient(error) || isPlayerSessionBusy(error)) return false
  if (/звуков.{0,30}устройств|аудиовыход|output device/i.test(errorText(error))) return false
  const status = extractHttpStatus(error)
  return status === 404 || (status !== 401 && status !== 403 && status !== 409 && status !== 408 && status !== 429 && (status == null || status < 500))
}

async function skipFailedItem(item, error, signal) {
  if (!item?.id || signal.aborted || isLoggingOut || desktopSkippingPlaybackId === item.id) return
  desktopSkippingPlaybackId = item.id
  consecutivePlaybackFailures += 1
  if (consecutivePlaybackFailures > 5) {
    showError('Несколько треков подряд не удалось воспроизвести. Проверьте соединение и настройки плеера.')
    desktopSkippingPlaybackId = null
    return
  }
  try {
    const result = await withRecovery(
      () => invoke('skip_current', { eventId: item.id }),
      signal,
      retryNotice('skip', item.id),
    )
    if (result.item) {
      await playWithRecovery(result.item, signal, { preloadFromEventId: item.id })
    } else {
      setTrack(null)
      setPlaybackState(false)
      showError(result.message || 'Плейлист закончился.')
    }
  } catch (skipError) {
    if (!signal.aborted && isPlayerSessionBusy(skipError)) {
      playerError.textContent = 'Ждём подтверждения сессии от сервера…'
      schedulePlaybackRetry(() => skipFailedItem(item, error, signal))
      return
    }
    if (!signal.aborted) showError(skipError)
  } finally {
    if (desktopSkippingPlaybackId === item.id) desktopSkippingPlaybackId = null
  }
}

async function playItem(item, signal, options = {}) {
  state.currentItem = item
  state.elapsedBase = 0
  state.startedAt = null
  state.nativeCurrentTime = 0
  state.nativeDuration = 0
  setTrack(item)
  setPlaybackState(false, 'Загружаем аудио…')

  const volume = volumeForItem(item)
  const bufferTimer = window.setTimeout(() => {
    reportPlayerIssue('buffer', { playback: item.id })
  }, 15_000)
  try {
    if (isAndroid) {
      const cachedAudioUrl = await invoke('cache_audio_track', {
        audioUrl: item.audioUrl,
        playbackId: item.id,
      })
      try {
        checkAborted(signal)
        await setSource({
          src: cachedAudioUrl,
          id: Date.now(),
          playbackId: item.id,
          kind: item.kind,
          title: item.title,
          artist: item.artist || 'Cityshake Media',
          artworkUrl: item.coverUrl || undefined,
          ...state.nativeContext,
        })
        checkAborted(signal)
        await invoke('plugin:native-audio|set_volume', { volume, ...state.nativeContext })
        checkAborted(signal)
        const checkpoint = options.resumeCheckpoint
        if (checkpoint && Number(checkpoint.currentTime) > 0) {
          await invoke('plugin:native-audio|seek_to', { position: Number(checkpoint.currentTime) })
        }
        if (checkpoint?.status === 'paused') await pauseNative()
        else await playNative()
      } catch (error) {
        if (extractHttpStatus(error) == null) reportPlayerFailure('play', error, item.id)
        throw error
      }
    } else {
      await invoke('desktop_play', {
        audioUrl: item.audioUrl,
        volume,
        duration: Math.max(0, Math.floor(Number(item.duration) || 0)),
        playbackId: item.id,
        preloadFromEventId: options.preloadFromEventId,
      })
      void invoke('preload_next_track', { eventId: item.id }).catch(() => {})
    }
    checkAborted(signal)
    state.startedAt = Date.now()
    issueReporter.recover('buffer', 'download', 'play', 'offline')
    setPlaybackState(true)
  } finally {
    clearTimeout(bufferTimer)
  }
}

async function handleTrackEnded() {
  if (!state.currentItem || state.isCompleting || isLoggingOut) return
  const { signal } = playbackController
  state.isCompleting = true
  const finishedItem = state.currentItem
  addHistoryItem(finishedItem)
  state.elapsedBase = elapsedSeconds()
  state.startedAt = null
  setPlaybackState(false)
  setPlayBusy(true, 'Подготавливаем следующий трек…')
  let completed = false
  try {
    const result = await withRecovery(
      () => invoke('complete_current', { eventId: finishedItem.id }),
      signal, retryNotice('complete', finishedItem.id),
    )
    completed = true
    playerError.textContent = ''
    issueReporter.recover('complete', 'offline')
    if (result.item) {
      await playWithRecovery(result.item, signal, { preloadFromEventId: finishedItem.id })
    } else {
      setTrack(null)
      setPlaybackState(false)
      showError(result.message || 'Плейлист закончился.')
    }
  } catch (error) {
    if (signal.aborted) return
    if (isPlayerSessionBusy(error)) {
      reportPlayerIssue('session', { status: 409, playback: finishedItem.id })
      schedulePlaybackRetry(() => handleTrackEnded())
      return
    }
    setTrack(null)
    if (!completed) reportPlayerFailure('complete', error, finishedItem.id)
    showError(error)
  } finally {
    if (!signal.aborted) {
      state.isCompleting = false
      setPlayBusy(false)
    }
  }
}

async function togglePlayback() {
  if (!state.currentItem) return startOrRetry()
  if (playButton.disabled) return
  playerError.textContent = ''
  setPlayBusy(true, state.isPlaying ? 'Приостанавливаем…' : 'Продолжаем…')
  try {
    if (state.isPlaying) {
      if (isAndroid) await pauseNative()
      else await invoke('desktop_pause')
      state.elapsedBase = elapsedSeconds()
      state.startedAt = null
      setPlaybackState(false)
    } else {
      if (isAndroid) await playNative()
      else await invoke('desktop_resume')
      state.startedAt = Date.now()
      setPlaybackState(true)
    }
  } catch (error) {
    reportPlayerFailure('play', error, state.currentItem?.id)
    showError(error)
  } finally {
    setPlayBusy(false)
  }
}

async function logout() {
  if (isLoggingOut) return
  isLoggingOut = true
  if (heartbeatResumeTimer !== null) {
    clearTimeout(heartbeatResumeTimer)
    heartbeatResumeTimer = null
  }
  await sessionRecoveryPromise?.catch(() => {})
  clearPlaybackRetry(true)
  if (volumeSyncTimer !== null) {
    clearTimeout(volumeSyncTimer)
    volumeSyncTimer = null
  }
  playerError.textContent = ''
  if (isAndroid && state.nativeReady) {
    await invoke('plugin:native-audio|set_playback_heartbeat_active', { active: false }).catch(() => {})
  }
  try {
    if (isAndroid) await invoke('plugin:native-audio|clear_credentials')
    else await invoke('clear_saved_credentials')
  } catch (error) {
    isLoggingOut = false
    showError(error)
    return
  }

  clearTimeout(restoreRetryTimer)
  playbackController.abort()
  state.isCompleting = false
  setPlayBusy(false)
  stopIssueReporting()
  try {
    if (isAndroid && state.nativeReady) {
      await dispose()
      await clearProgressCheckpoint()
      state.nativeReady = false
    } else if (!isAndroid) {
      await invoke('desktop_stop')
    }
    await invoke('native_logout')
  } catch (error) {
    showError(error)
  }
  state.player = null
  state.nativeContext = null
  state.pendingAndroidCheckpoint = null
  state.volumeRevision = null
  isLoggingOut = false
  state.history = []
  setTrack(null)
  renderHistory()
  playerView.hidden = true
  connectView.hidden = false
  restoreActions.hidden = true
  loginCopy.textContent = 'Войдите с доступом, выданным администратором.'
  loginForm.hidden = false
  passwordInput.value = ''
  usernameInput.focus()
}

function requestLogout() {
  if (!logoutDialog.open && !isLoggingOut) logoutDialog.showModal()
}

function setTrack(item) {
  state.currentItem = item
  state.nativeCurrentTime = 0
  state.nativeDuration = 0
  state.elapsedBase = 0
  state.startedAt = null
  document.querySelector('#track-title').textContent = item?.title || 'Готовы включить музыку?'
  document.querySelector('#track-artist').textContent = item
    ? item.kind === 'ad'
      ? `Рекламный ролик${item.rotation ? ` · ${item.rotation}` : ''}`
      : item.artist?.trim() || 'CITYSHAKE MEDIA'
    : 'Нажмите кнопку, чтобы начать воспроизведение'
  if (item && item.kind === 'ad') document.querySelector('#track-overline').textContent = 'РЕКЛАМНЫЙ БЛОК · СЕЙЧАС В ЭФИРЕ'
  else if (state.player) document.querySelector('#track-overline').textContent = `ВАШ ЭФИР · ${(state.player.location || 'CITYSHAKE').toUpperCase()}`

  const cover = document.querySelector('#album-cover')
  const fallback = document.querySelector('#cover-fallback')
  cover.querySelector('.cover-image')?.remove()
  fallback.hidden = false
  if (item?.coverUrl) {
    const image = document.createElement('img')
    image.className = 'cover-image'
    image.alt = ''
    image.src = item.coverUrl
    image.addEventListener('error', () => { image.remove(); fallback.hidden = false }, { once: true })
    cover.append(image)
    fallback.hidden = true
  }

  const duration = Number(item?.duration || 0)
  document.querySelector('#track-duration').textContent = duration > 0 ? formatTime(duration) : '--:--'
  document.querySelector('#elapsed-time').textContent = '00:00'
  document.querySelector('#progress-fill').style.width = '0%'
  updateProgress()
}

function setPlaybackState(isPlaying) {
  state.isPlaying = isPlaying
  const liveIndicator = document.querySelector('#live-indicator')
  const liveLabel = document.querySelector('#live-label')
  liveIndicator.classList.toggle('is-live', isPlaying)
  liveLabel.textContent = isPlaying ? 'В ЭФИРЕ' : state.currentItem ? 'НА ПАУЗЕ' : 'ГОТОВ К ЭФИРУ'
  document.querySelector('#play-icon').className = isPlaying ? 'pause-icon' : 'play-icon'
  playButton.setAttribute('aria-label', isPlaying ? 'Приостановить эфир' : state.currentItem ? 'Продолжить эфир' : 'Начать эфир')
  playLabel.textContent = isPlaying ? 'Приостановить эфир' : state.currentItem ? 'Продолжить эфир' : 'Начать эфир'
  playDescription.textContent = isPlaying
    ? 'Ваш эфир звучит'
    : state.currentItem
      ? 'Эфир приостановлен'
      : 'Воспроизведение по вашему плейлисту'
  updateProgress()
}

function setLoginBusy(isBusy, label = 'Войти в плеер') {
  submitButton.disabled = isBusy
  submitLabel.textContent = label
}

function setPlayBusy(isBusy, label) {
  playButton.disabled = isBusy
  if (isBusy && label) {
    playLabel.textContent = label
    playDescription.textContent = 'Пожалуйста, подождите'
  } else if (!isBusy) {
    setPlaybackState(state.isPlaying)
  }
}

function showFormError(message) {
  formError.textContent = message
  formError.hidden = false
}

function hideFormError() {
  formError.textContent = ''
  formError.hidden = true
}

function showError(error) {
  const message = errorText(error)
  if (connectView.hidden) playerError.textContent = message
  else showFormError(message)
}

function errorText(error) {
  return typeof error === 'string' ? error : error?.message || String(error)
}

function reportPlayerIssue(kind, details = {}) {
  try {
    const recorded = issueReporter.record(kind, details)
    void issueReporter.flush()
    return recorded
  } catch (error) {
    console.warn('Не удалось сохранить событие плеера:', error)
    return false
  }
}

function reportPlayerFailure(kind, error, playback) {
  if (isNetworkFailure(error)) {
    reportPlayerIssue('offline', { playback })
    return
  }
  const status = extractHttpStatus(error)
  const issueKind = (kind === 'start' || kind === 'complete') && (status === 401 || status === 403)
    ? 'session'
    : kind
  reportPlayerIssue(issueKind, { status, playback })
}

function isNetworkFailure(error) {
  if (navigator.onLine === false || error?.name === 'TypeError') return true
  return /failed to fetch|failed to send request|error sending request|network|connection|connect|dns|resolve|unreachable|no route to host|timed?\s*out|offline/i
    .test(errorText(error))
}

function updateVolume(type, rawValue) {
  const volume = clamp(Number(rawValue))
  if (type === 'ad') {
    state.adVolume = volume
    localStorage.setItem(AD_VOLUME_KEY, String(volume))
    adVolumeSaved = true
  } else {
    state.musicVolume = volume
    localStorage.setItem(MUSIC_VOLUME_KEY, String(volume))
    if (!adVolumeSaved) {
      state.adVolume = volume
      adVolumeInput.value = String(volume)
    }
  }
  if (state.currentItem && (state.currentItem.kind === 'ad') === (type === 'ad')) {
    const command = isAndroid ? 'plugin:native-audio|set_volume' : 'desktop_set_volume'
    invoke(command, { volume }).catch(showError)
  }
  scheduleVolumeSync()
}

function scheduleVolumeSync() {
  if (!state.player) return
  if (volumeSyncTimer !== null) clearTimeout(volumeSyncTimer)
  volumeSyncTimer = window.setTimeout(async () => {
    volumeSyncTimer = null
    try {
      const settings = await invoke('set_player_volumes', {
        musicVolume: state.musicVolume,
        adVolume: state.adVolume,
      })
      state.volumeRevision = Number(settings.volumeRevision)
    } catch (error) {
      console.warn('Не удалось сохранить громкость плеера:', error)
    }
  }, 350)
}

function applyPlayerVolumeSettings(settings) {
  const musicVolume = Number(settings?.musicVolume)
  const adVolume = Number(settings?.adVolume)
  const revision = Number(settings?.volumeRevision)
  if (!Number.isFinite(musicVolume) || !Number.isFinite(adVolume)) return
  if (Number.isFinite(revision) && revision === state.volumeRevision) return

  state.musicVolume = clamp(musicVolume)
  state.adVolume = clamp(adVolume)
  state.volumeRevision = Number.isFinite(revision) ? revision : null
  adVolumeSaved = true
  musicVolumeInput.value = String(state.musicVolume)
  adVolumeInput.value = String(state.adVolume)
  localStorage.setItem(MUSIC_VOLUME_KEY, String(state.musicVolume))
  localStorage.setItem(AD_VOLUME_KEY, String(state.adVolume))

  if (state.currentItem) {
    const command = isAndroid ? 'plugin:native-audio|set_volume' : 'desktop_set_volume'
    invoke(command, { volume: volumeForItem(state.currentItem) }).catch(showError)
  }
}

async function restoreDesktopWindowSize() {
  if (isAndroid) return

  const appWindow = getCurrentWindow()
  const saved = localStorage.getItem(WINDOW_SIZE_KEY)
  if (saved) {
    try {
      const { width, height } = JSON.parse(saved)
      if (Number.isFinite(width) && Number.isFinite(height) && width >= 760 && height >= 760 && width <= 5000 && height <= 5000) {
        await appWindow.setSize(new LogicalSize(width, height))
      }
    } catch {
      localStorage.removeItem(WINDOW_SIZE_KEY)
    }
  }

  await appWindow.onResized(async ({ payload }) => {
    if (await appWindow.isMaximized()) return
    const scaleFactor = await appWindow.scaleFactor()
    const width = Math.round(payload.width / scaleFactor)
    const height = Math.round(payload.height / scaleFactor)
    if (width >= 760 && height >= 760) {
      localStorage.setItem(WINDOW_SIZE_KEY, JSON.stringify({ width, height }))
    }
  })
}

function volumeForItem(item) {
  return item?.kind === 'ad' ? state.adVolume : state.musicVolume
}

function addHistoryItem(item) {
  if (state.history.some(entry => entry.id === item.id)) return
  state.history.unshift({ ...item, finishedAt: new Date() })
  state.history = state.history.slice(0, 30)
  renderHistory()
}

function renderHistory() {
  historyList.replaceChildren()
  historyEmpty.hidden = state.history.length > 0
  if (!state.history.length) historyList.append(historyEmpty)
  document.querySelector('#history-count').textContent = `${state.history.length} треков`

  state.history.forEach((item, index) => {
    const row = document.createElement('div')
    row.className = 'history-row history-row-new'
    const number = document.createElement('span')
    number.className = 'history-number'
    number.textContent = String(state.history.length - index).padStart(2, '0')
    const art = document.createElement('div')
    art.className = 'history-art'
    if (item.coverUrl) {
      const image = document.createElement('img')
      image.src = item.coverUrl
      image.alt = ''
      art.append(image)
    } else {
      art.textContent = 'C.'
    }
    const details = document.createElement('div')
    details.className = 'history-details'
    const title = document.createElement('strong')
    title.textContent = item.title || 'Без названия'
    const artist = document.createElement('span')
    artist.textContent = item.kind === 'ad' ? 'Рекламный ролик' : item.artist || 'CITYSHAKE MEDIA'
    details.append(title, artist)
    const type = document.createElement('span')
    type.className = 'history-type'
    type.textContent = item.kind === 'ad' ? 'РЕКЛАМА' : 'МУЗЫКА'
    const time = document.createElement('span')
    time.className = 'history-time'
    time.textContent = item.finishedAt.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
    row.append(number, art, details, type, time)
    historyList.append(row)
  })
}

function updateProgress() {
  if (!state.currentItem) return
  const elapsed = Number.isFinite(state.nativeCurrentTime)
    ? Number(state.nativeCurrentTime)
    : elapsedSeconds()
  const duration = Math.max(
    Number(state.nativeDuration || state.currentItem.duration || 0),
    elapsed,
  )
  document.querySelector('#elapsed-time').textContent = formatTime(elapsed)
  if (duration > 0) {
    document.querySelector('#track-duration').textContent = formatTime(duration)
    document.querySelector('#progress-fill').style.width = `${Math.min(100, (elapsed / duration) * 100)}%`
  }
}

function elapsedSeconds() {
  if (Number.isFinite(state.nativeCurrentTime)) return Number(state.nativeCurrentTime)
  return state.elapsedBase + (state.startedAt ? (Date.now() - state.startedAt) / 1000 : 0)
}

function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00'
  const total = Math.floor(seconds)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const remainder = total % 60
  return hours > 0
    ? `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`
    : `${String(minutes).padStart(2, '0')}:${String(remainder).padStart(2, '0')}`
}

function readVolume(key, fallback = 0.8) {
  const stored = localStorage.getItem(key)
  if (stored === null) return clamp(fallback)
  const saved = Number(stored)
  return Number.isFinite(saved) ? clamp(saved) : clamp(fallback)
}

function hasSavedVolume(key) {
  const stored = localStorage.getItem(key)
  return stored !== null && Number.isFinite(Number(stored))
}

function persistInitialVolumeLevels() {
  if (!hasSavedVolume(MUSIC_VOLUME_KEY)) {
    localStorage.setItem(MUSIC_VOLUME_KEY, String(state.musicVolume))
  }
  if (!adVolumeSaved) {
    state.adVolume = state.musicVolume
    adVolumeInput.value = String(state.adVolume)
    localStorage.setItem(AD_VOLUME_KEY, String(state.adVolume))
    adVolumeSaved = true
  }
}

function clamp(value) {
  return Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0.8))
}

function setTheme(isLight) {
  const theme = isLight ? 'light' : 'dark'
  document.documentElement.dataset.playerTheme = theme
  localStorage.setItem('cityshake-player-theme', theme)
  const themeToggle = document.querySelector('#light-theme-toggle')
  if (themeToggle) themeToggle.checked = isLight
}
