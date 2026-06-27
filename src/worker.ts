import 'dotenv/config'
import { Worker, Job } from 'bullmq'
import jsonata from 'jsonata'
import { prisma } from './lib/db.js'
import { redis, QUEUE_NAME } from './lib/queue.js'
import { logger } from './lib/logger.js'
import { sendToSatusehat } from './lib/egress.js'
import { validateFhir, FhirValidationError } from './lib/fhir-validate.js'
import { moveToDeadLetter, isRetriesExhausted, resetForRetry } from './lib/dead-letter.js'

interface TransformJobData {
  payloadId: string
  jobId: string
  rsId: string
  resourceType: string
}

async function getActiveMapping(rsId: string, resourceType: string) {
  return prisma.mappingRule.findFirst({
    where: { rs_id: rsId, resource_type: resourceType, is_active: true },
    orderBy: { version: 'desc' },
  })
}

async function applyMapping(rawPayload: unknown, rules: unknown): Promise<unknown> {
  // rules is a JSONata expression string or a rules object
  const expression = typeof rules === 'string' ? rules : JSON.stringify(rules)
  const compiled = jsonata(expression)
  return compiled.evaluate(rawPayload)
}

async function processJob(job: Job<TransformJobData>) {
  const { payloadId, jobId, rsId, resourceType } = job.data
  logger.info({ jobId, resourceType, rsId }, 'processing job')

  const payload = await prisma.incomingPayload.findUnique({ where: { id: payloadId } })
  if (!payload) throw new Error(`Payload ${payloadId} not found`)

  await prisma.incomingPayload.update({
    where: { id: payloadId },
    data: { status: 'PROCESSING' },
  })

  // ─── Transformation: apply JSONata mapping rules ───
  const mapping = await getActiveMapping(rsId, resourceType)
  if (!mapping) {
    throw new Error(`No active mapping rule for rs_id=${rsId}, resource_type=${resourceType}`)
  }

  const fhirResource = await applyMapping(payload.raw_payload, mapping.rules)

  // ─── TRF-S4: Structural validation before egress (fail-fast) ───
  // Validation failure = mapping-rule bug, NOT a network issue.
  // Set FAILED immediately, skip retry, skip egress entirely.
  try {
    validateFhir(fhirResource, resourceType)
  } catch (err) {
    if (err instanceof FhirValidationError) {
      const errorMsg = `[${err.code}] field="${err.field}": ${err.message}`
      logger.error({ jobId, resourceType, rsId, err: errorMsg, code: err.code, field: err.field }, 'FHIR validation failed — marking FAILED without retry')
      await prisma.incomingPayload.update({
        where: { id: payloadId },
        data: {
          status: 'FAILED',
          error_message: errorMsg,
        },
      })
      return // skip egress, skip retry
    }
    throw err
  }

  // ─── Egress: send to SATUSEHAT ───
  // Implemented in src/lib/egress.ts (EGR-S1..S6)
  const result = await sendToSatusehat({
    rsId,
    jobId,
    resourceType,
    fhirResource,
  })

  await prisma.incomingPayload.update({
    where: { id: payloadId },
    data: {
      status: 'SUCCESS',
      fhir_resource_id: result.fhirResourceId || null,
    },
  })

  logger.info({ jobId, fhirResourceId: result.fhirResourceId }, 'job completed')
}

const worker = new Worker<TransformJobData>(
  QUEUE_NAME,
  async (job) => {
    try {
      await processJob(job)
    } catch (err: any) {
      logger.error({ jobId: job.data.jobId, err: err.message }, 'job failed')
      await prisma.incomingPayload.updateMany({
        where: { job_id: job.data.jobId },
        data: {
          status: 'FAILED',
          error_message: err.message,
          retry_count: { increment: 1 },
        },
      })
      throw err
    }
  },
  { connection: redis, concurrency: 5 },
)

worker.on('completed', (job) => {
  logger.info({ jobId: job.data.jobId }, 'worker: job completed')
})

worker.on('failed', async (job, err) => {
  if (!job) return

  const { payloadId, jobId, rsId, resourceType } = job.data
  const maxAttempts = job.opts.attempts ?? 5
  const isFinal = job.attemptsMade >= maxAttempts

  if (isFinal) {
    // ─── PER-S4: Dead-letter ───
    // All retries exhausted → move to dead-letter queue
    await moveToDeadLetter({
      payloadId,
      jobId,
      rsId,
      resourceType,
      reason: err.message,
      retryCount: job.attemptsMade,
    })

    // Structured warn for alerting hooks (Slack/email)
    logger.warn(
      {
        job_id: jobId,
        resource_type: resourceType,
        rs_id: rsId,
        error_message: err.message,
        attempts_made: job.attemptsMade,
        max_attempts: maxAttempts,
        dead_lettered: true,
        final: true,
      },
      'job permanently failed — moved to dead-letter queue',
    )
  }
})

logger.info('Worker started, listening for transform jobs')
