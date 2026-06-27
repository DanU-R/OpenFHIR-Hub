/**
 * Mapping Audit Trail — SEC-S4
 *
 * Records who changed mapping rules and when.
 * Provides accountability for configuration changes.
 */

import { prisma } from './db.js'
import { logger } from './logger.js'

export interface AuditEntry {
  action: 'created' | 'rolled_back' | 'updated'
  rsId: string
  resourceType: string
  version: number
  adminId?: string
  adminUsername?: string
  detail?: string
}

/**
 * Record a mapping rule change in the audit log.
 */
export async function logMappingChange(entry: AuditEntry): Promise<void> {
  await prisma.mappingAuditLog.create({
    data: {
      action: entry.action,
      rs_id: entry.rsId,
      resource_type: entry.resourceType,
      version: entry.version,
      admin_id: entry.adminId || null,
      admin_username: entry.adminUsername || null,
      detail: entry.detail || null,
    },
  })
  logger.info(
    {
      action: entry.action,
      rs_id: entry.rsId,
      resource_type: entry.resourceType,
      version: entry.version,
      admin: entry.adminUsername,
    },
    'mapping rule audit logged (SEC-S4)',
  )
}

/**
 * Get audit trail for a specific rs_id + resource_type.
 */
export async function getMappingAuditTrail(rsId: string, resourceType: string, limit = 50) {
  return prisma.mappingAuditLog.findMany({
    where: { rs_id: rsId, resource_type: resourceType },
    orderBy: { created_at: 'desc' },
    take: Math.min(limit, 200),
  })
}
