import { describe, expect, it } from 'bun:test'
import { parseError } from '../errors.ts'

describe('parseError proxy interception handling', () => {
  it('maps interceptor proxy marker message to proxy_error', () => {
    const message = 'Received an unexpected HTML error page (HTTP 400) instead of a JSON API response. This may be caused by your network proxy (http://example.com:8080). Check your proxy settings in Settings > Network.'
    const parsed = parseError(new Error(message))

    expect(parsed.code).toBe('proxy_error')
    expect(parsed.message).toBe(message)
  })

  it('maps raw Cloudflare HTML error page to proxy_error with sanitized message', () => {
    const rawHtml = `<html>
<head><title>400 Bad Request</title></head>
<body>
<center><h1>400 Bad Request</h1></center>
<hr><center>cloudflare</center>
</body>
</html>`

    const parsed = parseError(new Error(rawHtml))

    expect(parsed.code).toBe('proxy_error')
    expect(parsed.message).toContain('unexpected HTML error page')
    expect(parsed.message).toContain('HTTP 400')
    expect(parsed.message.toLowerCase()).toContain('proxy settings')
    expect(parsed.message.toLowerCase()).not.toContain('<html')
    expect(parsed.originalError).toBe(rawHtml)
  })

  it('does not remap regular 401 auth errors as proxy_error', () => {
    const parsed = parseError(new Error('401 Unauthorized'))

    expect(parsed.code).toBe('invalid_api_key')
  })
})

describe('parseError tool-support classification', () => {
  // Regression for the misclassification in the screenshot: an Anthropic
  // cache_control TTL ordering error mentioning `tools` in its hint string
  // was being labeled "Model Does Not Support Tools". It's an invalid_request,
  // not a tool-support refusal.
  const CACHE_CONTROL_ORDERING_ERROR =
    '400 {"type":"error","error":{"type":"invalid_request_error","message":"system.0.cache_control.ttl: ' +
    'a ttl=\'1h\' cache_control block must not come after a ttl=\'5m\' cache_control block. ' +
    'Note that blocks are processed in the following order: `tools`, `system`, `messages`."}}'

  it('does NOT classify cache_control TTL ordering errors as model_no_tool_support', () => {
    const parsed = parseError(new Error(CACHE_CONTROL_ORDERING_ERROR))
    expect(parsed.code).not.toBe('model_no_tool_support')
  })

  it('classifies cache_control TTL ordering errors as invalid_request', () => {
    const parsed = parseError(new Error(CACHE_CONTROL_ORDERING_ERROR))
    expect(parsed.code).toBe('invalid_request')
  })

  it('still classifies explicit tool-support refusals as model_no_tool_support', () => {
    const cases = [
      'No endpoints found that support tool use for this model',
      'The model gpt-3.5-turbo-instruct does not support tools',
      'tool_use is not supported by this model',
      'function calling not available on this endpoint',
    ]
    for (const message of cases) {
      const parsed = parseError(new Error(message))
      expect(parsed.code).toBe('model_no_tool_support')
    }
  })
})

describe('parseError local session-worker-exit classification (POO-247)', () => {
  // A dead session worker is a LOCAL lifecycle failure. It must never ride the
  // upstream fallbacks: not the 5xx "Service Error" branches, not the old
  // exit-branch heuristic that guessed invalid_api_key/service_error from the
  // same text (the wedge behind POO-247's never-self-healing session).
  it('maps "process exited" texts to session_worker_exited, NOT service_error', () => {
    const parsed = parseError(new Error('Claude CLI process exited with code 1'))
    expect(parsed.code).toBe('session_worker_exited')
    expect(parsed.canRetry).toBe(true)
    expect(parsed.title).not.toBe('Service Error')
  })

  it('maps Pi subprocess exit texts to session_worker_exited', () => {
    const parsed = parseError(new Error('Pi subprocess exited unexpectedly (code 1, signal null)'))
    expect(parsed.code).toBe('session_worker_exited')
    // The raw exit text rides originalError (renderer 显示技术详情 falls back
    // to it when no details entry carries it — duplicating it into `details`
    // made ChatDisplay print the same line twice).
    expect(parsed.originalError).toBe('Pi subprocess exited unexpectedly (code 1, signal null)')
    expect(parsed.details).toBeUndefined()
  })

  it('catches exit texts BEFORE the 5xx fallback (exit code digits are not HTTP statuses)', () => {
    const parsed = parseError(new Error('subprocess exited with code 503'))
    expect(parsed.code).toBe('session_worker_exited')
  })

  it('still classifies genuine HTTP 503 as service_error', () => {
    const parsed = parseError(new Error('503 Service Unavailable: upstream temporarily overloaded'))
    expect(parsed.code).toBe('service_error')
  })

  it('still classifies genuine HTTP 500 as service_error', () => {
    const parsed = parseError(new Error('500 Internal Server Error'))
    expect(parsed.code).toBe('service_error')
  })

  it('no longer guesses invalid_api_key from an exit text that happens to mention credentials', () => {
    // The old bottom-of-chain exit branch remapped exit+credential texts to
    // invalid_api_key, triggering token-refresh retries against a dead local
    // process. Exit texts now honestly report the local lifecycle failure.
    const parsed = parseError(new Error('process exited with code 1 (bad api key file)'))
    expect(parsed.code).toBe('session_worker_exited')
  })
})

describe('parseError classification priority over exit texts (POO-247 review)', () => {
  // extractErrorMessages concatenates message+cause+stdout+stderr, so wrapped
  // errors routinely mix an exit text with the UPSTREAM failure they carried.
  // The session-worker branch sits AFTER the specific upstream classifications
  // (proxy / 402 / 401 / 429) and BEFORE the generic 5xx fallback — an exit
  // code is not an HTTP status, but a real billing/auth/rate-limit/proxy
  // failure must never be swallowed by the local-exit branch (which skips
  // attemptAuthRetry for 401 and the POO-177 billing latch for 402).
  it('exit text mixed with 402 Payment Required classifies as billing_error', () => {
    const parsed = parseError(new Error('process exited with code 1: 402 Payment Required'))
    expect(parsed.code).toBe('billing_error')
  })

  it('exit text mixed with stdout carrying 402 classifies as billing_error', () => {
    const error = Object.assign(new Error('subprocess exited unexpectedly'), {
      stdout: 'API Error: 402 {"error":{"message":"Payment required"}}',
    })
    const parsed = parseError(error)
    expect(parsed.code).toBe('billing_error')
  })

  it('exit text mixed with 401 classifies as the invalid_api_key path', () => {
    const parsed = parseError(new Error('process exited with code 1: 401 Unauthorized (invalid api key)'))
    expect(parsed.code).toBe('invalid_api_key')
  })

  it('exit text mixed with 429 classifies as rate_limited', () => {
    const parsed = parseError(new Error('worker exited with code 1: 429 Too Many Requests'))
    expect(parsed.code).toBe('rate_limited')
  })

  it('an HTML proxy page that mentions a subprocess still classifies as proxy_error', () => {
    const parsed = parseError(new Error(
      '<html><head><title>502 Bad Gateway</title></head><body><h1>proxy subprocess exited unexpectedly</h1><center>cloudflare</center></body></html>',
    ))
    expect(parsed.code).toBe('proxy_error')
  })

  it('"Unknown subprocess error" (a LIVE backend erroring without a message) is NOT session_worker_exited', () => {
    // pi-agent.ts defaults a message-less {type:'error'} event to this text.
    // A running worker emitting an error must not be classified as a dead one.
    const parsed = parseError(new Error('Unknown subprocess error'))
    expect(parsed.code).not.toBe('session_worker_exited')
  })
})
