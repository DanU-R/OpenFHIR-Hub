/**
 * Egress Layer — Integration Gateway to SATUSEHAT (Kemenkes)
 *
 * Implements stories EGR-S1 through EGR-S6 from the backlog:
 *   EGR-S1  OAuth2 client-credentials flow, token cached in Redis (TTL)
 *   EGR-S2  Auto-refresh token before expiry
 *   EGR-S3  PII masking + encryption-at-rest (AES-256-GCM)
 *   EGR-S4  Token Bucket rate limiter (avoid 429 from Kemenkes)
 *   EGR-S5  Audit log every outgoing request
 *   EGR-S6  Circuit breaker (pause on consecutive failures)
 */

import * as crypto from 'node:crypto'
import { redis } from './queue.js'
import { prisma } from './db.js'
import { logger } from './logger.js'

// ─── SEC-S1: TLS enforcement ────────────────────────────
// All egress calls must use HTTPS in production.
function assertTlsEnforced(url: string): void {
  if (process.env.NODE_ENV === 'production' && !url.startsWith('https://')) {
    throw new Error(`SEC-S1 violation: egress URL must use HTTPS in production: ${url}`)
  }
}

// ─── Config ──────────────────────────────────────────────
const AUTH_URL = process.env.SATUSEHAT_AUTH_URL || ''
const CLIENT_ID = process.env.SATUSEHAT_CLIENT_ID || ''
const CLIENT_SECRET = process.env.SATUSEHAT_CLIENT_SECRET || ''
const API_BASE_URL = process.env.SATUSEHAT_API_URL || ''

const TOKEN_CACHE_KEY = 'satusehat:oauth_token'
const TOKEN_REFRESH_MARGIN_MS = 60_000 // refresh 60s before expiry (EGR-S2)

const RATE_LIMIT_CAPACITY = parseInt(process.env.EGRESS_RATE_LIMIT || '100', 10)
const RATE_LIMIT_WINDOW_MS = parseInt(process.env.EGRESS_RATE_WINDOW_MS || '60000', 10)
const RATE_LIMIT_KEY = 'satusehat:rate_bucket'

const CIRCUIT_FAILURE_THRESHOLD = parseInt(process.env.CIRCUIT_FAILURE_THRESHOLD || '5', 10)
const CIRCUIT_RESET_TIMEOUT_MS = parseInt(process.env.CIRCUIT_RESET_TIMEOUT_MS || '30000', 10)
const CIRCUIT_KEY = 'satusehat:circuit_state' // values: closed | open | half_open
const CIRCUIT_FAILURE_KEY = 'satusehat:circuit_failures'

const PII_ENCRYPTION_KEY = process.env.PII_ENCRYPTION_KEY || '' // 32-byte hex

// ─── Types ──────────────────────────────────────────────
interface EgressRequest {
  rsId: string
  jobId: string
  resourceType: string
  fhirResource: unknown
}

interface EgressResult {
  success: boolean
  fhirResourceId?: string
  statusCode?: number
  error?: string
}

// ─── EGR-S1/S2: OAuth2 Client-Credentials + Token Cache ───

interface OAuthToken {
  access_token: string
  expires_at: number // epoch ms
}

async function getOAuthToken(): Promise<string> {
  // Check Redis cache first
  const cached = await redis.get(TOKEN_CACHE_KEY)
  if (cached) {
    try {
      const token: OAuthToken = JSON.parse(cached)
      // EGR-S2: auto-refresh if token expires within margin
      if (token.expires_at - Date.now() > TOKEN_REFRESH_MARGIN_MS) {
        return token.access_token
      }
      logger.info('OAuth token nearing expiry, refreshing...')
    } catch {
      // Corrupted cache, fall through to fetch new token
    }
  }

  // SEC-S1: enforce HTTPS in production
  assertTlsEnforced(AUTH_URL)

  // Fetch new token via client-credentials flow
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
  })

  const response = await fetch(AUTH_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  })

  if (!response.ok) {
    const text = await response.text()
    throw new Error(`OAuth2 token request failed (${response.status}): ${text}`)
  }

  const data = await response.json() as {
    access_token: string
    expires_in: number
    token_type?: string
  }

  const newToken: OAuthToken = {
    access_token: data.access_token,
    expires_at: Date.now() + data.expires_in * 1000,
  }

  // Cache in Redis with TTL = expires_in (minus a small margin)
  const cacheTtl = Math.max(data.expires_in - 60, 60)
  await redis.setex(TOKEN_CACHE_KEY, cacheTtl, JSON.stringify(newToken))

  logger.info({ expires_in: data.expires_in }, 'OAuth token acquired & cached')
  return newToken.access_token
}

// ─── EGR-S3: PII Masking + Encryption-at-Rest ───

const PII_FIELDS = ['NIK', 'nik', 'nama', 'name', 'no_ktp', 'noKtp', 'phone', 'telecom'] as const

/**
 * Masks PII fields in a FHIR resource by replacing identifiable values
 * with encrypted ciphertext. The original plaintext never leaves this layer.
 */
function maskPII(resource: unknown): unknown {
  if (!PII_ENCRYPTION_KEY) {
    logger.warn('PII_ENCRYPTION_KEY not set — PII masking is INACTIVE (EGR-S3 unfulfilled)')
    return resource
  }

  if (typeof resource !== 'object' || resource === null) return resource

  const masked = structuredClone(resource) as Record<string, unknown>

  function encrypt(value: unknown): unknown {
    if (typeof value !== 'string' || value.length === 0) return value
    const iv = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv(
      'aes-256-gcm',
      Buffer.from(PII_ENCRYPTION_KEY, 'hex'),
      iv,
    )
    const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    // Format: "enc:<iv_hex>:<tag_hex>:<ciphertext_hex>"
    return `enc:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`
  }

  function walk(obj: unknown): unknown {
    if (Array.isArray(obj)) return obj.map(walk)
    if (typeof obj !== 'object' || obj === null) return obj

    const result: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(obj)) {
      if (PII_FIELDS.includes(key as typeof PII_FIELDS[number])) {
        result[key] = encrypt(value)
      } else if (typeof value === 'object' && value !== null) {
        result[key] = walk(value)
      } else {
        result[key] = value
      }
    }
    return result
  }

  return walk(masked)
}

// ─── EGR-S4: Token Bucket Rate Limiter ───

/**
 * Redis-backed Token Bucket rate limiter.
 * Prevents sending requests faster than the SATUSEHAT API allows.
 */
async function consumeTokenBucket(): Promise<boolean> {
  const now = Date.now()
  const script = `
    local key = KEYS[1]
    local capacity = tonumber(ARGV[1])
    local window_ms = tonumber(ARGV[2])
    local now = tonumber(ARGV[3])
    local refill_rate = capacity / window_ms

    local bucket = redis.call('HMGET', key, 'tokens', 'last_refill')
    local tokens = tonumber(bucket[1]) or capacity
    local last_refill = tonumber(bucket[2]) or now

    -- Refill tokens based on elapsed time
    local elapsed = now - last_refill
    tokens = math.min(capacity, tokens + elapsed * refill_rate)

    if tokens < 1 then
      redis.call('HMSET', key, 'tokens', tokens, 'last_refill', now)
      redis.call('PEXPIRE', key, window_ms)
      return 0
    end

    tokens = tokens - 1
    redis.call('HMSET', key, 'tokens', tokens, 'last_refill', now)
    redis.call('PEXPIRE', key, window_ms)
    return 1
  `

  const allowed = await redis.eval(
    script,
    1,
    RATE_LIMIT_KEY,
    RATE_LIMIT_CAPACITY.toString(),
    RATE_LIMIT_WINDOW_MS.toString(),
    now.toString(),
  ) as number

  return allowed === 1
}

// ─── EGR-S6: Circuit Breaker ───

type CircuitState = 'closed' | 'open' | 'half_open'

async function getCircuitState(): Promise<CircuitState> {
  const state = await redis.get(CIRCUIT_KEY)
  if (!state) return 'closed'

  if (state === 'open') {
    // Check if reset timeout has passed → move to half_open
    const openedAt = parseInt(await redis.get(`${CIRCUIT_KEY}:opened_at`) || '0', 10)
    if (Date.now() - openedAt > CIRCUIT_RESET_TIMEOUT_MS) {
      await redis.set(CIRCUIT_KEY, 'half_open')
      // EGR-S6: structured alert on state transition
      logger.warn(
        {
          circuit_state: 'half_open',
          previous_state: 'open',
          reset_timeout_ms: CIRCUIT_RESET_TIMEOUT_MS,
          alert: true,
        },
        'Circuit breaker transition: open → half_open (probing SATUSEHAT)',
      )
      return 'half_open'
    }
    return 'open'
  }

  return state as CircuitState
}

async function recordCircuitFailure(): Promise<void> {
  const failures = await redis.incr(CIRCUIT_FAILURE_KEY)
  if (failures >= CIRCUIT_FAILURE_THRESHOLD) {
    const previousState = await redis.get(CIRCUIT_KEY) || 'closed'
    await redis.set(CIRCUIT_KEY, 'open')
    await redis.set(`${CIRCUIT_KEY}:opened_at`, Date.now().toString())
    // EGR-S6: structured alert on state transition
    logger.warn(
      {
        circuit_state: 'open',
        previous_state: previousState,
        failures,
        threshold: CIRCUIT_FAILURE_THRESHOLD,
        reset_timeout_ms: CIRCUIT_RESET_TIMEOUT_MS,
        alert: true,
        action: 'egress_paused',
      },
      'Circuit breaker OPEN — pausing egress to SATUSEHAT (consecutive failures threshold reached)',
    )
  }
}

async function recordCircuitSuccess(): Promise<void> {
  await redis.del(CIRCUIT_FAILURE_KEY)
  const currentState = await redis.get(CIRCUIT_KEY)
  if (currentState === 'half_open') {
    await redis.set(CIRCUIT_KEY, 'closed')
    // EGR-S6: structured alert on state transition
    logger.warn(
      {
        circuit_state: 'closed',
        previous_state: 'half_open',
        alert: true,
        action: 'egress_resumed',
      },
      'Circuit breaker CLOSED — egress resumed (probe succeeded)',
    )
  } else if (currentState && currentState !== 'closed') {
    await redis.set(CIRCUIT_KEY, 'closed')
  }
}

// ─── EGR-S5: Audit Log ───

async function writeAuditLog(entry: {
  rsId: string
  jobId: string
  resourceType: string
  requestUrl: string
  responseCode: number
  responseBody?: unknown
  durationMs: number
}): Promise<void> {
  await prisma.egressAuditLog.create({
    data: {
      rs_id: entry.rsId,
      job_id: entry.jobId,
      resource_type: entry.resourceType,
      request_url: entry.requestUrl,
      response_code: entry.responseCode,
      response_body: entry.responseBody as any,
      duration_ms: entry.durationMs,
    },
  })
}

// ─── Main Egress Function ────────────────────────────────

export async function sendToSatusehat(req: EgressRequest): Promise<EgressResult> {
  const { rsId, jobId, resourceType, fhirResource } = req
  const startTime = Date.now()

  // EGR-S6: Check circuit breaker first
  const circuitState = await getCircuitState()
  if (circuitState === 'open') {
    return {
      success: false,
      error: 'Circuit breaker is OPEN — egress paused. Try again later.',
    }
  }

  // EGR-S4: Rate limit check
  const allowed = await consumeTokenBucket()
  if (!allowed) {
    logger.warn({ jobId }, 'Rate limit exceeded — request queued for retry')
    return {
      success: false,
      error: 'Rate limit exceeded (Token Bucket empty)',
    }
  }

  // EGR-S3: Mask PII before sending
  const maskedResource = maskPII(fhirResource)

  // EGR-S1/S2: Get OAuth token (cached or fresh)
  const accessToken = await getOAuthToken()

  const requestUrl = `${API_BASE_URL}/${resourceType}`
  // SEC-S1: enforce HTTPS in production
  assertTlsEnforced(requestUrl)
  let response: Response
  try {
    response = await fetch(requestUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/fhir+json',
        'Authorization': `Bearer ${accessToken}`,
      },
      body: JSON.stringify(maskedResource),
    })
  } catch (err: any) {
    const durationMs = Date.now() - startTime
    await writeAuditLog({
      rsId, jobId, resourceType,
      requestUrl,
      responseCode: 0,
      responseBody: { error: err.message },
      durationMs,
    })
    await recordCircuitFailure()
    return { success: false, error: `Network error: ${err.message}` }
  }

  const durationMs = Date.now() - startTime
  const responseText = await response.text()
  let responseBody: unknown
  try {
    responseBody = JSON.parse(responseText)
  } catch {
    responseBody = responseText.slice(0, 2000)
  }

  // EGR-S5: Always write audit log
  await writeAuditLog({
    rsId, jobId, resourceType,
    requestUrl,
    responseCode: response.status,
    responseBody,
    durationMs,
  })

  if (response.status >= 200 && response.status < 300) {
    // Success → reset circuit breaker
    await recordCircuitSuccess()

    const fhirResourceId = (responseBody as any)?.id || undefined
    return { success: true, fhirResourceId, statusCode: response.status }
  }

  // Failure → record for circuit breaker
  await recordCircuitFailure()

  // 429 = rate limited by Kemenkes (our token bucket should prevent this, but just in case)
  if (response.status === 429) {
    logger.warn({ jobId }, 'SATUSEHAT returned 429 — backing off')
  }

  return {
    success: false,
    statusCode: response.status,
    error: `SATUSEHAT API error (${response.status}): ${responseText.slice(0, 500)}`,
  }
}
