/**
 * Dead-Letter Handling — PER-S4
 *
 * Jobs that exhaust all retry attempts are "dead-lettered":
 *   - marked dead_lettered=true on the incoming_payloads row
 *   - status set to FAILED
 *   - reason recorded (last error message)
 *   - separate dead_letter_reason field for easy filtering
 *
 * Dead-lettered jobs can be manually retried via the admin API
 * (POST /api/v1/jobs/{job_id}/retry) — which resets the counters.
 */

import { prisma } from './db.js'
import { logger } from './logger.js'

export interface DeadLetterEntry {
  payloadId: string
  jobId: string
  rsId: string
  resourceType: string
  reason: string
  retryCount: number
}

/**
 * Mark a job as dead-lettered after all retries are exhausted.
 */
export async function moveToDeadLetter(entry: DeadLetterEntry): Promise<void> {
  await prisma.incomingPayload.update({
    where: { id: entry.payloadId },
    data: {
      status: 'FAILED',
      dead_lettered: true,
      dead_letter_reason: entry.reason,
      error_message: entry.reason,
    },
  })

  logger.warn(
    {
      job_id: entry.jobId,
      resource_type: entry.resourceType,
      rs_id: entry.rsId,
      reason: entry.reason,
      retry_count: entry.retryCount,
      dead_lettered: true,
    },
    'job moved to dead-letter queue — manual retry required',
  )
}

/**
 * Check if a job has exhausted its max retries.
 */
export function isRetriesExhausted(retryCount: number, maxRetries: number): boolean {
  return retryCount >= maxRetries
}

/**
 * Reset a dead-lettered job for manual retry.
 * Clears counters and status so it can re-enter the queue.
 */
export async function resetForRetry(payloadId: string): Promise<void> {
  await prisma.incomingPayload.update({
    where: { id: payloadId },
    data: {
      status: 'PENDING',
      retry_count: 0,
      error_message: null,
      dead_lettered: false,
      dead_letter_reason: null,
    },
  })
}
