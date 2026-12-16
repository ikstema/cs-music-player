import assert from 'node:assert/strict'
import test from 'node:test'
import { IssueReporter, MAX_ISSUE_EVENTS } from './issue-reporter.js'

const eventIds = () => {
  let next = 1
  return () => `00000000-0000-4000-8000-${String(next++).padStart(12, '0')}`
}

class MemoryStorage {
  values = new Map()

  getItem(key) {
    return this.values.get(key) ?? null
  }

  setItem(key, value) {
    this.values.set(key, value)
  }

  removeItem(key) {
    this.values.delete(key)
  }
}

function createReporter({ storage = new MemoryStorage(), isOnline = () => false, sendBatch, ids = eventIds() } = {}) {
  const reporter = new IssueReporter({
    storage,
    isOnline,
    sendBatch: sendBatch || (async ({ events }) => events.map((event) => event.id)),
    createId: ids,
    now: () => new Date('2026-12-17T10:00:00.000Z'),
  })
  return { reporter, storage }
}

test('keeps safe events on disk offline and sends them after restart', async () => {
  const storage = new MemoryStorage()
  const first = createReporter({ storage })
  first.reporter.connect({ playerId: 71, platform: 'macos', appVersion: '0.1.17' })
  assert.equal(first.reporter.record('download', { status: 503, playback: '00000000-0000-4000-8000-000000000099' }), true)
  assert.equal(first.reporter.record('download'), false)
  await first.reporter.flush()

  let sent
  const restarted = createReporter({
    storage,
    isOnline: () => true,
    sendBatch: async (batch) => {
      sent = batch
      return batch.events.map((event) => event.id)
    },
  })
  restarted.reporter.connect({ playerId: 71, platform: 'macos', appVersion: '0.1.17' })
  assert.equal(restarted.reporter.record('download'), false)
  await restarted.reporter.flush()

  assert.equal(sent.playerId, '71')
  assert.equal(sent.events.length, 1)
  assert.equal(sent.events[0].kind, 'download')
  assert.equal(sent.events[0].platform, 'macos')
  assert.equal(sent.events[0].app_version, '0.1.17')
  assert.equal(sent.events[0].status, 503)
  assert.equal('password' in sent.events[0], false)
  assert.deepEqual(restarted.reporter.inspect(71), { events: [], activeKinds: ['download'] })
})

test('does not queue or send events when the server omits the player ID', async () => {
  let sendCount = 0
  const { reporter, storage } = createReporter({
    isOnline: () => true,
    sendBatch: async () => {
      sendCount += 1
      return []
    },
  })

  assert.equal(reporter.connect({ platform: 'macos', appVersion: '0.1.17' }), false)
  assert.equal(reporter.record('start'), false)
  await reporter.flush()

  assert.equal(sendCount, 0)
  assert.equal(storage.values.size, 0)
})

test('503 retry reuses event UUID and removes only server-accepted IDs', async () => {
  const attempts = []
  let request = 0
  const { reporter } = createReporter({
    isOnline: () => true,
    sendBatch: async (batch) => {
      attempts.push(batch.events.map((event) => event.id))
      request += 1
      if (request === 1) throw new Error('HTTP 503')
      if (request === 2) return [batch.events[0].id]
      if (request === 3) throw new Error('HTTP 503')
      return batch.events.map((event) => event.id)
    },
  })
  reporter.connect({ playerId: 72, platform: 'windows', appVersion: '0.1.17' })
  reporter.record('start')
  reporter.recover('start')
  reporter.record('download')

  await reporter.flush()
  assert.equal(reporter.inspect(72).events.length, 2)
  await reporter.flush()
  assert.equal(reporter.inspect(72).events.length, 1)
  await reporter.flush()

  assert.deepEqual(attempts[0], attempts[1])
  assert.equal(reporter.inspect(72).events.length, 0)
})

test('account switching sends only the active player queue', async () => {
  const storage = new MemoryStorage()
  const { reporter } = createReporter({ storage, isOnline: () => true })
  reporter.connect({ playerId: 73, platform: 'android', appVersion: '0.1.17' })
  reporter.record('start')
  reporter.disconnect()
  reporter.connect({ playerId: 74, platform: 'android', appVersion: '0.1.17' })
  reporter.record('play')

  const sentPlayers = []
  reporter.sendBatch = async ({ playerId, events }) => {
    sentPlayers.push({ playerId, kind: events[0].kind })
    return events.map((event) => event.id)
  }
  await reporter.flush()

  assert.deepEqual(sentPlayers, [{ playerId: '74', kind: 'play' }])
  assert.equal(reporter.inspect(73).events[0].kind, 'start')
  assert.equal(reporter.inspect(74).events.length, 0)
})

test('caps the persistent queue at the latest 200 events', () => {
  const { reporter } = createReporter()
  reporter.connect({ playerId: 75, platform: 'macos', appVersion: '0.1.17' })
  for (let index = 0; index < MAX_ISSUE_EVENTS + 5; index += 1) {
    reporter.record('play')
    reporter.recover('play')
  }

  assert.equal(reporter.inspect(75).events.length, MAX_ISSUE_EVENTS)
  assert.equal(reporter.inspect(75).events[0].id, '00000000-0000-4000-8000-000000000006')
})

test('limits request batches to 25 events and 16 KB', () => {
  const { reporter } = createReporter()
  reporter.connect({ playerId: 76, platform: 'windows', appVersion: 'v'.repeat(64) })
  for (let index = 0; index < 30; index += 1) {
    reporter.record('play')
    reporter.recover('play')
  }

  const batch = reporter.makeBatch(76, reporter.inspect(76).events)
  const body = JSON.stringify({ player: 76, events: batch })
  assert.equal(batch.length, 25)
  assert.ok(new TextEncoder().encode(body).length <= 16_384)
})
