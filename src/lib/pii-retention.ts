/**
 * PII Retention Policy — SEC-S3
 *
 * Enforces UU PDP data minimization principle:
 *   - PII in staging DB (raw_payload) should not persist longer than needed
 *   - After successful egress + retention period, PII fields are purged
 *   - Audit trail of purge actions is logged
 *
 * Config: PII_RETENTION_HOURS (default: 72 = 3 days after success)
 */

import { prisma } from './db.js'
import { logger } from './logger.js'

const RETENTION_HOURS = parseInt(process.env.PII_RETENTION_HOURS || '72', 10)
const PII_FIELDS_TO_PURGE = ['nik', 'nama', 'no_hp', 'alamat', 'NIK', 'nama_depan', 'nama_belakang', 'tanggal_lahir']

/**
 * Purge PII from raw_payload of successfully processed jobs
 * that are older than the retention period.
 *
 * Replaces PII field values with "[PURGED]" and sets a purged_at marker.
 * The rest of the payload is kept for audit/debugging.
 */
export async function purgeExpiredPii(): Promise<number> {
  const cutoff = new Date(Date.now() - RETENTION_HOURS * 60 * 60 * 1000)

  // Find SUCCESS jobs older than retention period
  const candidates = await prisma.incomingPayload.findMany({
    where: {
      status: 'SUCCESS',
      updated_at: { lt: cutoff },
      // Only purge if raw_payload still contains PII (not already purged)
      // We check via application-level filter below
    },
    take: 100, // batch size
    select: { id: true, raw_payload: true },
  })

  let purgedCount = 0
  for (const payload of candidates) {
    const raw = payload.raw_payload as Record<string, unknown>
    if (!raw || typeof raw !== 'object') continue

    // Skip if already purged
    if ((raw as any)._pii_purged) continue

    // Check if any PII field exists
    const hasPii = PII_FIELDS_TO_PURGE.some(field => field in raw)
    if (!hasPii) continue

    // Purge PII fields
    const purged = { ...raw }
    for (const field of PII_FIELDS_TO_PURGE) {
      if (field in purged) {
        purged[field] = '[PURGED]'
      }
    }
    purged._pii_purged = true
    purged._pii_purged_at = new Date().toISOString()

    await prisma.incomingPayload.update({
      where: { id: payload.id },
      data: { raw_payload: purged as any },
    })
    purgedCount++
  }

  if (purgedCount > 0) {
    logger.info(
      { purged_count: purgedCount, retention_hours: RETENTION_HOURS },
      'PII retention purge completed (SEC-S3)',
    )
  }

  return purgedCount
}

/**
 * Check if a payload's PII has been purged.
 */
export function isPiiPurged(rawPayload: unknown): boolean {
  if (typeof rawPayload !== 'object' || rawPayload === null) return false
  return (rawPayload as any)._pii_purged === true
}

/**
 * Get the retention period in hours (for admin display).
 */
export function getRetentionHours(): number {
  return RETENTION_HOURS
}
