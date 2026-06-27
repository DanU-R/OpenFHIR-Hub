import 'dotenv/config'
import Fastify from 'fastify'
import fastifyStatic from '@fastify/static'
import { z } from 'zod'
import * as crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { prisma } from './lib/db.js'
import { transformQueue } from './lib/queue.js'
import { logger } from './lib/logger.js'
import { loginAdmin, verifyAdminToken, hashApiKey } from './lib/admin-auth.js'
import { validateJsonataExpression, JsonataValidationError } from './lib/jsonata-validator.js'
import { logMappingChange, getMappingAuditTrail } from './lib/mapping-audit.js'
import { purgeExpiredPii, getRetentionHours } from './lib/pii-retention.js'

const PORT = parseInt(process.env.PORT || '3000', 10)
const VALID_API_KEYS = new Set((process.env.INGEST_API_KEYS || '').split(',').filter(Boolean))

const ingestBodySchema = z.record(z.unknown())

async function authenticate(req: any, reply: any) {
  const apiKey = req.headers['x-api-key']
  if (!apiKey || !VALID_API_KEYS.has(apiKey)) {
    reply.code(401).send({ error: 'Invalid or missing API key' })
    return false
  }
  req.rsId = process.env.RS_ID || 'default'
  return true
}

async function start() {
  const app = Fastify({
    logger: false,
    genReqId: () => crypto.randomUUID(),
  })

  // ─── ING-S1/S2/S3: POST /api/v1/ingest/{resource_type} ───
  app.post('/api/v1/ingest/:resourceType', async (req, reply) => {
    if (!(await authenticate(req, reply))) return

    const { resourceType } = req.params as { resourceType: string }
    const parseResult = ingestBodySchema.safeParse(req.body)
    if (!parseResult.success) {
      return reply.code(400).send({ error: 'Invalid JSON payload', details: parseResult.error.issues })
    }

    const rsId = (req as any).rsId as string
    const payload = await prisma.incomingPayload.create({
      data: {
        rs_id: rsId,
        resource_type: resourceType,
        raw_payload: parseResult.data as any,
        status: 'PENDING',
      },
    })

    await transformQueue.add('transform', {
      payloadId: payload.id,
      jobId: payload.job_id,
      rsId,
      resourceType,
    })

    req.log.info({ jobId: payload.job_id, resourceType, rsId }, 'ingested')
    return reply.code(202).send({ job_id: payload.job_id, status: 'PENDING' })
  })

  // ─── ING-S4: GET /api/v1/jobs/{job_id} ───
  app.get('/api/v1/jobs/:jobId', async (req, reply) => {
    if (!(await authenticate(req, reply))) return
    const { jobId } = req.params as { jobId: string }
    const payload = await prisma.incomingPayload.findUnique({ where: { job_id: jobId } })
    if (!payload) return reply.code(404).send({ error: 'Job not found' })
    return reply.send({
      job_id: payload.job_id,
      status: payload.status,
      resource_type: payload.resource_type,
      retry_count: payload.retry_count,
      error_message: payload.error_message,
      fhir_resource_id: payload.fhir_resource_id,
      created_at: payload.created_at,
      updated_at: payload.updated_at,
    })
  })

  // ─── ING-S5: GET /api/v1/jobs?status=&rs_id= ───
  app.get('/api/v1/jobs', async (req, reply) => {
    if (!(await authenticate(req, reply))) return
    const { status, rs_id, limit } = req.query as any
    const payloads = await prisma.incomingPayload.findMany({
      where: {
        ...(status ? { status: status as any } : {}),
        ...(rs_id ? { rs_id } : {}),
      },
      take: Math.min(parseInt(limit || '50', 10), 200),
      orderBy: { created_at: 'desc' },
    })
    return reply.send({ jobs: payloads })
  })

  // ─── ING-S6: POST /api/v1/jobs/{job_id}/retry ───
  // Works for both regular FAILED jobs and dead-lettered jobs (PER-S4)
  app.post('/api/v1/jobs/:jobId/retry', async (req, reply) => {
    if (!(await authenticate(req, reply))) return
    const { jobId } = req.params as { jobId: string }
    const payload = await prisma.incomingPayload.findUnique({ where: { job_id: jobId } })
    if (!payload) return reply.code(404).send({ error: 'Job not found' })
    if (payload.status !== 'FAILED') {
      return reply.code(409).send({ error: 'Only FAILED jobs can be retried' })
    }
    // Reset counters (handles dead-lettered jobs too)
    await prisma.incomingPayload.update({
      where: { job_id: jobId },
      data: {
        status: 'PENDING',
        retry_count: 0,
        error_message: null,
        dead_lettered: false,
        dead_letter_reason: null,
      },
    })
    await transformQueue.add('transform', {
      payloadId: payload.id,
      jobId: payload.job_id,
      rsId: payload.rs_id,
      resourceType: payload.resource_type,
    })
    return reply.code(202).send({ job_id: jobId, status: 'PENDING' })
  })

  // ─── PER-S4: GET /api/v1/dead-letter — list dead-lettered jobs ───
  app.get('/api/v1/dead-letter', async (req, reply) => {
    if (!(await authenticate(req, reply))) return
    const { limit } = req.query as any
    const jobs = await prisma.incomingPayload.findMany({
      where: { dead_lettered: true },
      take: Math.min(parseInt(limit || '50', 10), 200),
      orderBy: { updated_at: 'desc' },
      select: {
        job_id: true,
        rs_id: true,
        resource_type: true,
        status: true,
        retry_count: true,
        max_retries: true,
        dead_letter_reason: true,
        created_at: true,
        updated_at: true,
      },
    })
    return reply.send({ dead_letter_jobs: jobs })
  })

  // ─── Mapping Rules API (PRD §9, ADM-S4) ───────────────
  // POST /api/v1/mapping-rules — create or update a mapping rule
  app.post('/api/v1/mapping-rules', async (req, reply) => {
    if (!(await authenticate(req, reply))) return
    const body = req.body as Record<string, unknown>
    const rsId = (body.rs_id as string) || ((req as any).rsId as string)
    const resourceType = body.resource_type as string
    const rules = body.rules
    if (!resourceType || !rules) {
      return reply.code(400).send({ error: 'resource_type and rules are required' })
    }

    // SEC-S2: validate JSONata expression before saving
    try {
      await validateJsonataExpression(rules)
    } catch (err) {
      if (err instanceof JsonataValidationError) {
        return reply.code(422).send({
          error: err.message,
          code: err.code,
        })
      }
      throw err
    }

    // Find latest version for this rs_id + resource_type
    const latest = await prisma.mappingRule.findFirst({
      where: { rs_id: rsId, resource_type: resourceType },
      orderBy: { version: 'desc' },
    })
    const version = (latest?.version ?? 0) + 1

    // Deactivate previous active rule (if any)
    if (latest?.is_active) {
      await prisma.mappingRule.update({ where: { id: latest.id }, data: { is_active: false } })
    }

    const created = await prisma.mappingRule.create({
      data: {
        rs_id: rsId,
        resource_type: resourceType,
        rules: rules as any,
        version,
        is_active: true,
      },
    })
    // SEC-S4: audit trail
    await logMappingChange({
      action: 'created',
      rsId,
      resourceType,
      version,
      adminUsername: (req as any).adminSession?.username,
    })
    req.log.info({ rsId, resourceType, version }, 'mapping rule created')
    return reply.code(201).send({
      id: created.id,
      rs_id: created.rs_id,
      resource_type: created.resource_type,
      version: created.version,
      is_active: created.is_active,
    })
  })

  // GET /api/v1/mapping-rules/{rs_id}/{resource_type} — get active mapping
  app.get('/api/v1/mapping-rules/:rsId/:resourceType', async (req, reply) => {
    if (!(await authenticate(req, reply))) return
    const { rsId, resourceType } = req.params as { rsId: string; resourceType: string }
    const rule = await prisma.mappingRule.findFirst({
      where: { rs_id: rsId, resource_type: resourceType, is_active: true },
      orderBy: { version: 'desc' },
    })
    if (!rule) return reply.code(404).send({ error: 'No active mapping rule found' })
    return reply.send({
      id: rule.id,
      rs_id: rule.rs_id,
      resource_type: rule.resource_type,
      rules: rule.rules,
      version: rule.version,
      is_active: rule.is_active,
      created_at: rule.created_at,
      updated_at: rule.updated_at,
    })
  })

  // ─── TRF-S5: Mapping versioning — list all versions ───
  app.get('/api/v1/admin/mapping-rules/:rsId/:resourceType/versions', async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return
    const { rsId, resourceType } = req.params as { rsId: string; resourceType: string }
    const versions = await prisma.mappingRule.findMany({
      where: { rs_id: rsId, resource_type: resourceType },
      orderBy: { version: 'desc' },
      select: {
        id: true, version: true, is_active: true,
        created_at: true, updated_at: true,
      },
    })
    return reply.send({ versions })
  })

  // ─── TRF-S5: Rollback to a specific version ───
  app.post('/api/v1/admin/mapping-rules/:rsId/:resourceType/rollback', async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return
    const { rsId, resourceType } = req.params as { rsId: string; resourceType: string }
    const { version } = req.body as { version: number }
    if (!version) return reply.code(400).send({ error: 'version is required' })

    const target = await prisma.mappingRule.findFirst({
      where: { rs_id: rsId, resource_type: resourceType, version },
    })
    if (!target) return reply.code(404).send({ error: `Version ${version} not found` })

    // Deactivate all, activate target
    await prisma.mappingRule.updateMany({
      where: { rs_id: rsId, resource_type: resourceType, is_active: true },
      data: { is_active: false },
    })
    await prisma.mappingRule.update({
      where: { id: target.id },
      data: { is_active: true },
    })
    // SEC-S4: audit trail
    await logMappingChange({
      action: 'rolled_back',
      rsId,
      resourceType,
      version,
      adminUsername: (req as any).adminSession?.username,
      detail: `Rolled back to version ${version}`,
    })
    req.log.info({ rsId, resourceType, version }, 'mapping rule rolled back')
    return reply.send({ id: target.id, version, is_active: true, rolled_back: true })
  })

  // ─── TRF-S6: Test mapping rule (dry run JSONata on sample payload) ───
  app.post('/api/v1/admin/mapping-rules/test', async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return
    const { rules, sample_payload } = req.body as { rules: unknown; sample_payload: unknown }
    if (!rules || !sample_payload) {
      return reply.code(400).send({ error: 'rules and sample_payload are required' })
    }

    try {
      const jsonataModule = await import('jsonata')
      const jsonata = jsonataModule.default ?? jsonataModule
      const expression = typeof rules === 'string' ? rules : JSON.stringify(rules)
      const compiled = jsonata(expression)
      const result = await compiled.evaluate(sample_payload)
      return reply.send({ success: true, result })
    } catch (err: any) {
      return reply.code(422).send({ success: false, error: err.message })
    }
  })

  // ─── Serve admin dashboard (static HTML) ───
  const __dirname = path.dirname(fileURLToPath(import.meta.url))
  await app.register(fastifyStatic, {
    root: path.join(__dirname, '..', 'dashboard'),
    prefix: '/admin',
  })

  // ─── SEC-S3: PII retention — manual purge trigger + status ───
  app.get('/api/v1/admin/pii-retention', async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return
    return reply.send({
      retention_hours: getRetentionHours(),
      message: `PII in SUCCESS jobs older than ${getRetentionHours()}h will be purged`,
    })
  })

  app.post('/api/v1/admin/pii-retention/purge', async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return
    const purgedCount = await purgeExpiredPii()
    return reply.send({
      purged_count: purgedCount,
      triggered_by: (req as any).adminSession?.username,
    })
  })

  // ─── SEC-S4: Audit trail for mapping rule changes ───
  app.get('/api/v1/admin/mapping-audit/:rsId/:resourceType', async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return
    const { rsId, resourceType } = req.params as { rsId: string; resourceType: string }
    const trail = await getMappingAuditTrail(rsId, resourceType)
    return reply.send({ audit_trail: trail })
  })

  app.get('/health', async () => ({ status: 'ok' }))

  // ═══════════════════════════════════════════════════════
  //  ADMIN ROUTES (ADM-S1..S5)
  // ═══════════════════════════════════════════════════════

  // ─── ADM-S1: Admin login ───
  app.post('/api/v1/admin/login', async (req, reply) => {
    const { username, password } = req.body as { username: string; password: string }
    if (!username || !password) {
      return reply.code(400).send({ error: 'Username and password required' })
    }
    const token = await loginAdmin(username, password)
    if (!token) {
      return reply.code(401).send({ error: 'Invalid credentials' })
    }
    return reply.send({ token, expires_in: 28800 })
  })

  // ─── Admin auth middleware helper ───
  async function requireAdmin(req: any, reply: any): Promise<boolean> {
    const session = verifyAdminToken(req.headers.authorization)
    if (!session) {
      reply.code(401).send({ error: 'Admin authentication required' })
      return false
    }
    req.adminSession = session
    return true
  }

  // ─── ADM-S4: API key management ───
  // Generate new API key
  app.post('/api/v1/admin/api-keys', async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return
    const { rs_id, label } = req.body as { rs_id?: string; label?: string }
    const targetRsId = rs_id || process.env.RS_ID || 'default'
    const rawKey = `ssh_${crypto.randomUUID().replace(/-/g, '')}`
    const { hash, preview } = hashApiKey(rawKey)
    const apiKey = await prisma.apiKey.create({
      data: {
        rs_id: targetRsId,
        key_hash: hash,
        key_preview: preview,
        label: label || null,
        is_active: true,
      },
    })
    return reply.code(201).send({
      id: apiKey.id,
      key: rawKey, // only shown once
      preview,
      rs_id: targetRsId,
      label: apiKey.label,
      created_at: apiKey.created_at,
    })
  })

  // List API keys
  app.get('/api/v1/admin/api-keys', async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return
    const keys = await prisma.apiKey.findMany({
      where: { is_active: true },
      select: { id: true, rs_id: true, key_preview: true, label: true, created_at: true },
      orderBy: { created_at: 'desc' },
    })
    return reply.send({ api_keys: keys })
  })

  // Revoke API key
  app.delete('/api/v1/admin/api-keys/:id', async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return
    const { id } = req.params as { id: string }
    await prisma.apiKey.update({
      where: { id },
      data: { is_active: false, revoked_at: new Date() },
    })
    return reply.send({ id, revoked: true })
  })

  // ─── ADM-S5: Dashboard metrics ───
  app.get('/api/v1/admin/metrics', async (req, reply) => {
    if (!(await requireAdmin(req, reply))) return
    const now = new Date()
    const last24h = new Date(now.getTime() - 24 * 60 * 60 * 1000)

    const [total, success, failed, processing, pending, deadLettered] = await Promise.all([
      prisma.incomingPayload.count(),
      prisma.incomingPayload.count({ where: { status: 'SUCCESS' } }),
      prisma.incomingPayload.count({ where: { status: 'FAILED' } }),
      prisma.incomingPayload.count({ where: { status: 'PROCESSING' } }),
      prisma.incomingPayload.count({ where: { status: 'PENDING' } }),
      prisma.incomingPayload.count({ where: { dead_lettered: true } }),
    ])

    const last24hJobs = await prisma.incomingPayload.count({
      where: { created_at: { gte: last24h } },
    })
    const last24hSuccess = await prisma.incomingPayload.count({
      where: { created_at: { gte: last24h }, status: 'SUCCESS' },
    })

    // Top errors (group by error_message, take top 5)
    const topErrorsRaw = await prisma.incomingPayload.groupBy({
      by: ['error_message'],
      where: { status: 'FAILED', error_message: { not: null } },
      _count: { error_message: true },
      orderBy: { _count: { error_message: 'desc' } },
      take: 5,
    })

    const successRate = total > 0 ? ((success / total) * 100).toFixed(2) : '0.00'
    const last24hSuccessRate = last24hJobs > 0 ? ((last24hSuccess / last24hJobs) * 100).toFixed(2) : '0.00'

    return reply.send({
      totals: { total, success, failed, processing, pending, dead_lettered: deadLettered },
      last_24h: {
        total: last24hJobs,
        success: last24hSuccess,
        success_rate: parseFloat(last24hSuccessRate),
      },
      overall_success_rate: parseFloat(successRate),
      top_errors: topErrorsRaw.map((e) => ({
        error: e.error_message,
        count: e._count.error_message,
      })),
    })
  })

  try {
    await app.listen({ port: PORT, host: '0.0.0.0' })
    logger.info({ port: PORT }, 'Ingestion API started')
  } catch (err) {
    logger.error({ err }, 'Failed to start server')
    process.exit(1)
  }
}

start()
