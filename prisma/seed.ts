/**
 * Seed script — loads sample mapping rules and test payload into the DB.
 * Run with: npx tsx prisma/seed.ts
 */
import 'dotenv/config'
import { PrismaClient } from '@prisma/client'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { createAdminUser } from '../src/lib/admin-auth.js'

const prisma = new PrismaClient()
const __dirname = dirname(fileURLToPath(import.meta.url))
const seedsDir = join(__dirname, '..', 'seeds')

async function main() {
  const rsId = process.env.RS_ID || 'default'

  // ─── Seed: Patient mapping rule ───
  const patientMapping = JSON.parse(
    readFileSync(join(seedsDir, 'patient-mapping.json'), 'utf8'),
  )
  const existing = await prisma.mappingRule.findFirst({
    where: { rs_id: rsId, resource_type: 'patient' },
  })
  if (existing) {
    console.log('Patient mapping rule already seeded, skipping...')
  } else {
    await prisma.mappingRule.create({
      data: {
        rs_id: rsId,
        resource_type: 'patient',
        rules: patientMapping.rules,
        version: 1,
        is_active: true,
      },
    })
    console.log('✓ Seeded patient mapping rule')
  }

  // ─── Seed: Default admin user ───
  const adminUsername = process.env.ADMIN_USERNAME || 'admin'
  const adminPassword = process.env.ADMIN_PASSWORD || 'changeme123'
  const existingAdmin = await prisma.adminUser.findUnique({ where: { username: adminUsername } })
  if (existingAdmin) {
    console.log('Admin user already seeded, skipping...')
  } else {
    await createAdminUser(adminUsername, adminPassword)
    console.log(`✓ Seeded admin user (username: ${adminUsername})`)
  }

  console.log('Seed complete.')
}

main()
  .catch((err) => {
    console.error('Seed failed:', err)
    process.exit(1)
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
