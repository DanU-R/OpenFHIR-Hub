import { describe, it, expect } from 'vitest'
import { isPiiPurged, getRetentionHours } from '../src/lib/pii-retention.js'

describe('SEC-S3: PII retention', () => {
  it('detects purged payload', () => {
    const payload = { id: 'p1', nik: '[PURGED]', nama_depan: '[PURGED]', _pii_purged: true }
    expect(isPiiPurged(payload)).toBe(true)
  })

  it('detects non-purged payload', () => {
    const payload = { id: 'p1', nik: '3171234567890001', nama_depan: 'Budi' }
    expect(isPiiPurged(payload)).toBe(false)
  })

  it('handles null payload', () => {
    expect(isPiiPurged(null)).toBe(false)
  })

  it('handles non-object payload', () => {
    expect(isPiiPurged('string')).toBe(false)
  })

  it('returns a numeric retention hours value', () => {
    const hours = getRetentionHours()
    expect(typeof hours).toBe('number')
    expect(hours).toBeGreaterThan(0)
  })
})
