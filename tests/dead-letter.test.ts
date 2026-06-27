import { describe, it, expect } from 'vitest'
import { isRetriesExhausted } from '../src/lib/dead-letter.js'

describe('dead-letter: isRetriesExhausted', () => {
  it('returns false when retryCount < maxRetries', () => {
    expect(isRetriesExhausted(0, 5)).toBe(false)
    expect(isRetriesExhausted(2, 5)).toBe(false)
    expect(isRetriesExhausted(4, 5)).toBe(false)
  })

  it('returns true when retryCount equals maxRetries', () => {
    expect(isRetriesExhausted(5, 5)).toBe(true)
  })

  it('returns true when retryCount exceeds maxRetries', () => {
    expect(isRetriesExhausted(6, 5)).toBe(true)
    expect(isRetriesExhausted(10, 3)).toBe(true)
  })

  it('handles edge case: maxRetries=0 (no retries allowed)', () => {
    expect(isRetriesExhausted(0, 0)).toBe(true)
  })

  it('handles edge case: retryCount=0, maxRetries=1', () => {
    expect(isRetriesExhausted(0, 1)).toBe(false)
    expect(isRetriesExhausted(1, 1)).toBe(true)
  })
})
