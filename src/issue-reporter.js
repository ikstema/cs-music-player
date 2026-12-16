export const MAX_ISSUE_EVENTS = 200
export const ISSUE_EVENT_KINDS = new Set([
  'offline',
  'heartbeat',
  'start',
  'complete',
  'download',
  'play',
  'buffer',
  'empty',
  'session',
  'blocked',
])

const MAX_BATCH_EVENTS = 25
const MAX_BATCH_BYTES = 16_384
const STORAGE_PREFIX = 'cityshake-player-issues:v1:'
const PLAYER_ID_PATTERN = /^\d{1,18}$/
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const PLATFORMS = new Set(['android', 'macos', 'windows'])

export class IssueReporter {
  constructor({
    storage = globalThis.localStorage,
    sendBatch,
    isOnline = () => globalThis.navigator?.onLine !== false,
    now = () => new Date(),
    createId = createUuid,
  }) {
    this.storage = storage
    this.sendBatch = sendBatch
    this.isOnline = isOnline
    this.now = now
    this.createId = createId
    this.profile = null
    this.flushing = false
  }

  connect({ playerId, platform, appVersion }) {
    const normalizedPlayerId = String(playerId ?? '')
    if (
      !PLAYER_ID_PATTERN.test(normalizedPlayerId)
      || !PLATFORMS.has(platform)
      || typeof appVersion !== 'string'
      || appVersion.length < 1
      || appVersion.length > 64
    ) {
      this.disconnect()
      return false
    }

    this.profile = { playerId: normalizedPlayerId, platform, appVersion }
    this.recover('session')
    return true
  }

  disconnect() {
    this.profile = null
  }

  record(kind, { status, playback } = {}) {
    const profile = this.profile
    if (!profile || !ISSUE_EVENT_KINDS.has(kind)) return false

    const queue = this.readQueue(profile.playerId)
    if (queue.activeKinds.includes(kind)) return false

    const event = {
      id: this.createId(),
      time: this.now().toISOString(),
      kind,
      platform: profile.platform,
      app_version: profile.appVersion,
    }
    if (Number.isInteger(status) && status >= 400 && status <= 599) event.status = status
    if (typeof playback === 'string' && UUID_PATTERN.test(playback)) event.playback = playback

    queue.events.push(event)
    queue.activeKinds.push(kind)
    if (queue.events.length > MAX_ISSUE_EVENTS) {
      queue.events.splice(0, queue.events.length - MAX_ISSUE_EVENTS)
    }
    this.saveQueue(profile.playerId, queue)
    return true
  }

  recover(...kinds) {
    const profile = this.profile
    if (!profile || kinds.length === 0) return

    const queue = this.readQueue(profile.playerId)
    const recovered = new Set(kinds)
    const activeCount = queue.activeKinds.length
    queue.activeKinds = queue.activeKinds.filter((kind) => !recovered.has(kind))
    if (queue.activeKinds.length === activeCount) return
    this.saveQueue(profile.playerId, queue)
  }

  async flush() {
    const profile = this.profile
    if (!profile || this.flushing || !this.isOnline()) return

    this.flushing = true
    try {
      while (this.profile?.playerId === profile.playerId && this.isOnline()) {
        const queue = this.readQueue(profile.playerId)
        if (queue.events.length === 0) break

        const batch = this.makeBatch(profile.playerId, queue.events)
        if (batch.length === 0) break

        let accepted
        try {
          accepted = await this.sendBatch({ playerId: profile.playerId, events: batch })
        } catch {
          break
        }
        if (!Array.isArray(accepted)) break

        const sentIds = new Set(batch.map((event) => event.id))
        const acceptedIds = new Set(accepted.filter((id) => typeof id === 'string' && sentIds.has(id)))
        const current = this.readQueue(profile.playerId)
        current.events = current.events.filter((event) => !acceptedIds.has(event.id))
        current.activeKinds = current.activeKinds.filter((kind) => kind !== 'offline')
        this.saveQueue(profile.playerId, current)
        if (acceptedIds.size === 0) break
      }
    } finally {
      this.flushing = false
    }
  }

  inspect(playerId) {
    return this.readQueue(String(playerId))
  }

  makeBatch(playerId, events) {
    const batch = []
    for (const event of events.slice(0, MAX_BATCH_EVENTS)) {
      const candidate = [...batch, event]
      const body = JSON.stringify({ player: Number(playerId), events: candidate })
      if (new TextEncoder().encode(body).length > MAX_BATCH_BYTES) break
      batch.push(event)
    }
    return batch
  }

  readQueue(playerId) {
    try {
      const value = JSON.parse(this.storage.getItem(`${STORAGE_PREFIX}${playerId}`) || '{}')
      const events = Array.isArray(value.events)
        ? value.events.filter(isSafeEvent).map(safeEvent).slice(-MAX_ISSUE_EVENTS)
        : []
      const activeKinds = Array.isArray(value.activeKinds)
        ? [...new Set(value.activeKinds.filter((kind) => ISSUE_EVENT_KINDS.has(kind)))]
        : []
      return { events, activeKinds }
    } catch {
      return { events: [], activeKinds: [] }
    }
  }

  saveQueue(playerId, queue) {
    try {
      if (queue.events.length === 0 && queue.activeKinds.length === 0) {
        this.storage.removeItem(`${STORAGE_PREFIX}${playerId}`)
        return true
      }
      this.storage.setItem(`${STORAGE_PREFIX}${playerId}`, JSON.stringify(queue))
      return true
    } catch {
      return false
    }
  }
}

function isSafeEvent(event) {
  return Boolean(
    event
    && typeof event.id === 'string'
    && UUID_PATTERN.test(event.id)
    && typeof event.time === 'string'
    && Number.isFinite(Date.parse(event.time))
    && ISSUE_EVENT_KINDS.has(event.kind)
    && PLATFORMS.has(event.platform)
    && typeof event.app_version === 'string'
    && event.app_version.length > 0
    && event.app_version.length <= 64
    && (event.status === undefined || (Number.isInteger(event.status) && event.status >= 400 && event.status <= 599))
    && (event.playback === undefined || (typeof event.playback === 'string' && UUID_PATTERN.test(event.playback)))
  )
}

function safeEvent(event) {
  return {
    id: event.id,
    time: event.time,
    kind: event.kind,
    ...(event.status === undefined ? {} : { status: event.status }),
    ...(event.playback === undefined ? {} : { playback: event.playback }),
    platform: event.platform,
    app_version: event.app_version,
  }
}

function createUuid() {
  if (typeof globalThis.crypto?.randomUUID === 'function') return globalThis.crypto.randomUUID()
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
