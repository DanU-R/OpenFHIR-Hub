import { describe, it, expect } from 'vitest'
import { validateJsonataExpression, JsonataValidationError } from '../src/lib/jsonata-validator.js'

describe('SEC-S2: JSONata expression validator', () => {
  it('accepts a valid JSONata expression', async () => {
    await expect(validateJsonataExpression("{ 'resourceType': 'Patient' }")).resolves.not.toThrow()
  })

  it('accepts a valid JSONata expression with field mapping', async () => {
    await expect(validateJsonataExpression("{ 'id': id, 'name': nama_depan }")).resolves.not.toThrow()
  })

  it('accepts empty object as expression string', async () => {
    await expect(validateJsonataExpression('{}')).resolves.not.toThrow()
  })

  it('rejects empty expression', async () => {
    await expect(validateJsonataExpression('')).rejects.toThrow(JsonataValidationError)
    await expect(validateJsonataExpression('  ')).rejects.toThrow(JsonataValidationError)
  })

  it('rejects null/undefined expression', async () => {
    await expect(validateJsonataExpression(null as any)).rejects.toThrow(JsonataValidationError)
  })

  it('rejects $eval function', async () => {
    await expect(validateJsonataExpression("{ 'x': $eval('1+1') }")).rejects.toThrow(JsonataValidationError)
  })

  it('rejects $http function', async () => {
    await expect(validateJsonataExpression("{ 'x': $http('http://evil.com') }")).rejects.toThrow(JsonataValidationError)
  })

  it('rejects $load function', async () => {
    await expect(validateJsonataExpression("{ 'x': $load('/etc/passwd') }")).rejects.toThrow(JsonataValidationError)
  })

  it('rejects expression with require()', async () => {
    await expect(validateJsonataExpression("{ 'x': require('fs') }")).rejects.toThrow(JsonataValidationError)
  })

  it('rejects expression with process.env', async () => {
    await expect(validateJsonataExpression("{ 'x': process.env.API_KEY }")).rejects.toThrow(JsonataValidationError)
  })

  it('accepts JSON object input', async () => {
    const obj = { resourceType: 'Patient', name: [{ family: 'nama_belakang' }] }
    await expect(validateJsonataExpression(obj)).resolves.not.toThrow()
  })

  it('rejects $exec function', async () => {
    await expect(validateJsonataExpression("{ 'x': $exec('rm -rf /') }")).rejects.toThrow(JsonataValidationError)
  })

  it('provides error code on rejection', async () => {
    try {
      await validateJsonataExpression("{ 'x': $eval('1') }")
    } catch (err) {
      expect(err).toBeInstanceOf(JsonataValidationError)
      expect((err as JsonataValidationError).code).toBe('BLOCKED_FUNCTION')
    }
  })
})
