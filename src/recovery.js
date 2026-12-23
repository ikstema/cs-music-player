// Android WebView 96 supports AbortSignal but lacks throwIfAborted().
export function checkAborted(signal) {
  if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
}

export function extractHttpStatus(error) {
  const match = String(error).match(/HTTP\s+([45]\d\d)|\(([45]\d\d)\)/i)
  return Number(match?.[1] || match?.[2]) || undefined
}

export function isTransient(error) {
  const status = extractHttpStatus(error)
  if (status) return status === 408 || status === 429 || status >= 500
  return /Не удалось (связаться с сервисом|загрузить трек|загрузить аудио)|Некорректный ответ сервиса|error sending request|timed?\s*out/i.test(String(error))
}

function wait(ms, signal) {
  return new Promise(resolve => {
    const timer = setTimeout(finish, ms)
    function finish() {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    signal.addEventListener('abort', finish, { once: true })
  })
}

export async function withRecovery(operation, signal, onRetry, sleep = wait) {
  let delay = 2000
  while (!signal.aborted) {
    try {
      const result = await operation()
      checkAborted(signal)
      return result
    } catch (error) {
      checkAborted(signal)
      if (!isTransient(error)) throw error
      onRetry(error, delay)
      await sleep(delay, signal)
      delay = Math.min(delay * 2, 30000)
    }
  }
  checkAborted(signal)
}
