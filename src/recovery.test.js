import test from 'node:test'
import assert from 'node:assert/strict'
import { isTransient, withRecovery } from './recovery.js'

test('lost completion response and failed download retry independently', async () => {
  const { signal } = new AbortController()
  const delays = []
  const retry = fn => withRecovery(fn, signal, (_, ms) => delays.push(ms), async () => {})
  const requests = []
  const next = await retry(async () => {
    requests.push('event-1')
    if (requests.length === 1) throw 'Не удалось связаться с сервисом: error sending request for url'
    return 'event-2'
  })
  let downloads = 0
  await retry(async () => {
    assert.equal(next, 'event-2')
    if (++downloads <= 6) throw 'Unavailable (HTTP 503)'
  })
  assert.deepEqual(requests, ['event-1', 'event-1'])
  assert.deepEqual(delays, [2000, 2000, 4000, 8000, 16000, 30000, 30000])
})

test('permanent errors stop immediately', async () => {
  for (const message of ['HTTP 401', 'HTTP 403', 'HTTP 404', '__PLAYER_SESSION_BUSY__:busy', 'decode failed']) {
    await assert.rejects(withRecovery(() => { throw Error(message) }, new AbortController().signal, assert.fail),
      error => error.message === message)
  }
})

test('logout cancels pending retry and ignores late responses', async () => {
  const controller = new AbortController()
  const { signal } = controller
  const pending = withRecovery(() => { throw Error('HTTP 429') }, signal, () => {})
  const late = withRecovery(async () => 'next', signal, assert.fail)
  controller.abort()
  await Promise.all([pending, late].map(p => assert.rejects(p, { name: 'AbortError' })))
})

test('desktop and Android retries cover transport and response body failures', () => {
  for (const message of [
    'Не удалось загрузить трек: error sending request for url',
    'Не удалось загрузить аудио: error decoding response body',
    'Некорректный ответ сервиса: error decoding response body',
    'HTTP 408', 'HTTP 429', 'HTTP 500', 'HTTP 502', 'HTTP 504',
  ]) assert.equal(isTransient(message), true, message)
  assert.equal(isTransient('Не удалось загрузить аудио (HTTP 403)'), false)
  assert.equal(isTransient('Не удалось войти. Проверьте логин и пароль. (HTTP 401)'), false)
})

test('an aborted session never sends another request', async () => {
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(withRecovery(assert.fail, controller.signal, assert.fail), { name: 'AbortError' })
})
