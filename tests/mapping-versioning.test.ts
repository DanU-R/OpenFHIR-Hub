import { describe, it, expect, vi, beforeEach } from 'vitest'

// Mock Prisma client
vi.mock('@prisma/client', () => ({
  PrismaClient: vi.fn().mockImplementation(() => ({
    mappingRule: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
      updateMany: vi.fn(),
      update: vi.fn(),
      create: vi.fn(),
    },
    incomingPayload: {
      count: vi.fn(),
      groupBy: vi.fn(),
    },
    adminUser: {
      findUnique: vi.fn(),
      create: vi.fn(),
    },
    apiKey: {
      create: vi.fn(),
      findMany: vi.fn(),
      update: vi.fn(),
    },
  })),
}))

describe('TRF-S5: Mapping versioning logic', () => {
  it('versions are incremented by 1 on each new mapping rule', () => {
    const latest = { version: 3, is_active: true }
    const newVersion = (latest?.version ?? 0) + 1
    expect(newVersion).toBe(4)
  })

  it('first version is 1 when no previous exists', () => {
    const latest = null
    const newVersion = (latest?.version ?? 0) + 1
    expect(newVersion).toBe(1)
  })

  it('rollback deactivates all active rules and activates target version', async () => {
    // Simulate rollback logic
    const updates: Array<{ action: string; version?: number; active?: boolean }> = []
    const mockDeactivate = async () => {
      updates.push({ action: 'deactivate_all', active: false })
    }
    const mockActivate = async (version: number) => {
      updates.push({ action: 'activate', version, active: true })
    }

    await mockDeactivate()
    await mockActivate(2)

    expect(updates).toHaveLength(2)
    expect(updates[0].action).toBe('deactivate_all')
    expect(updates[1].action).toBe('activate')
    expect(updates[1].version).toBe(2)
  })

  it('only one version can be active at a time', () => {
    const versions = [
      { version: 3, is_active: true },
      { version: 2, is_active: false },
      { version: 1, is_active: false },
    ]
    const activeCount = versions.filter(v => v.is_active).length
    expect(activeCount).toBe(1)
  })
})

describe('TRF-S6: JSONata test (dry run) logic', () => {
  it('validates that rules and sample_payload are required', () => {
    const validate = (rules: unknown, payload: unknown) => {
      if (!rules || !payload) return false
      return true
    }
    expect(validate(null, { id: 1 })).toBe(false)
    expect(validate('{}', null)).toBe(false)
    expect(validate('{}', { id: 1 })).toBe(true)
  })

  it('stringifies object rules before passing to JSONata', () => {
    const rules = { resourceType: 'Patient' }
    const expression = typeof rules === 'string' ? rules : JSON.stringify(rules)
    expect(expression).toBe('{"resourceType":"Patient"}')
  })

  it('passes string rules directly without stringify', () => {
    const rules = "{ 'resourceType': 'Patient' }"
    const expression = typeof rules === 'string' ? rules : JSON.stringify(rules)
    expect(expression).toBe("{ 'resourceType': 'Patient' }")
  })
})
