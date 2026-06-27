import { describe, it, expect } from 'vitest'
import { validateFhir, FhirValidationError } from '../src/lib/fhir-validate.js'

describe('validateFhir', () => {
  // ─── Valid cases ───────────────────────────────────────
  it('accepts a valid Patient resource', () => {
    const resource = {
      resourceType: 'Patient',
      id: 'patient-001',
      name: [{ family: 'Doe', given: ['John'] }],
      gender: 'male',
      birthDate: '1990-01-15',
    }
    expect(() => validateFhir(resource, 'patient')).not.toThrow()
  })

  it('accepts a valid Encounter resource', () => {
    const resource = {
      resourceType: 'Encounter',
      id: 'enc-001',
      status: 'finished',
      class: { code: 'AMB' },
      subject: { reference: 'Patient/001' },
    }
    expect(() => validateFhir(resource, 'encounter')).not.toThrow()
  })

  it('accepts resourceType regardless of input case (patient → Patient)', () => {
    const resource = {
      resourceType: 'Patient',
      id: 'p1',
      name: [{ text: 'Jane' }],
      gender: 'female',
      birthDate: '2000-01-01',
    }
    expect(() => validateFhir(resource, 'PATIENT')).not.toThrow()
    expect(() => validateFhir(resource, 'Patient')).not.toThrow()
  })

  // ─── resourceType checks ───────────────────────────────
  it('throws MISSING_RESOURCE_TYPE when resourceType absent', () => {
    const resource = { id: 'p1', name: [], gender: 'male', birthDate: '1990-01-01' }
    try {
      validateFhir(resource, 'patient')
      expect.unreachable('should have thrown')
    } catch (err) {
      expect(err).toBeInstanceOf(FhirValidationError)
      expect((err as FhirValidationError).code).toBe('MISSING_RESOURCE_TYPE')
      expect((err as FhirValidationError).field).toBe('resourceType')
    }
  })

  it('throws RESOURCE_TYPE_MISMATCH when resourceType wrong', () => {
    const resource = {
      resourceType: 'Observation',
      id: 'p1',
      name: [],
      gender: 'male',
      birthDate: '1990-01-01',
    }
    try {
      validateFhir(resource, 'patient')
      expect.unreachable('should have thrown')
    } catch (err) {
      expect(err).toBeInstanceOf(FhirValidationError)
      expect((err as FhirValidationError).code).toBe('RESOURCE_TYPE_MISMATCH')
    }
  })

  it('throws INVALID_RESOURCE_TYPE when resourceType is not a string', () => {
    const resource = { resourceType: 123, id: 'p1' }
    try {
      validateFhir(resource, 'patient')
      expect.unreachable('should have thrown')
    } catch (err) {
      expect((err as FhirValidationError).code).toBe('INVALID_RESOURCE_TYPE')
    }
  })

  // ─── Required field checks ─────────────────────────────
  it('throws MISSING_REQUIRED_FIELD when a required field is absent', () => {
    const resource = {
      resourceType: 'Patient',
      id: 'p1',
      name: [{ text: 'Jane' }],
      // gender missing
      birthDate: '2000-01-01',
    }
    try {
      validateFhir(resource, 'patient')
      expect.unreachable('should have thrown')
    } catch (err) {
      expect(err).toBeInstanceOf(FhirValidationError)
      expect((err as FhirValidationError).code).toBe('MISSING_REQUIRED_FIELD')
      expect((err as FhirValidationError).field).toBe('gender')
    }
  })

  it('throws MISSING_REQUIRED_FIELD when a required field is null', () => {
    const resource = {
      resourceType: 'Patient',
      id: 'p1',
      name: [{ text: 'Jane' }],
      gender: null,
      birthDate: '2000-01-01',
    }
    expect(() => validateFhir(resource, 'patient')).toThrow(FhirValidationError)
  })

  it('throws MISSING_REQUIRED_FIELD when a required field is empty string', () => {
    const resource = {
      resourceType: 'Patient',
      id: '',
      name: [{ text: 'Jane' }],
      gender: 'female',
      birthDate: '2000-01-01',
    }
    try {
      validateFhir(resource, 'patient')
      expect.unreachable('should have thrown')
    } catch (err) {
      expect((err as FhirValidationError).field).toBe('id')
    }
  })

  it('throws MISSING_REQUIRED_FIELD when a required field is empty array', () => {
    const resource = {
      resourceType: 'Patient',
      id: 'p1',
      name: [],  // empty array
      gender: 'female',
      birthDate: '2000-01-01',
    }
    expect(() => validateFhir(resource, 'patient')).toThrow(FhirValidationError)
  })

  // ─── Output type checks ────────────────────────────────
  it('throws EMPTY_OUTPUT when resource is null', () => {
    try {
      validateFhir(null, 'patient')
      expect.unreachable('should have thrown')
    } catch (err) {
      expect((err as FhirValidationError).code).toBe('EMPTY_OUTPUT')
    }
  })

  it('throws EMPTY_OUTPUT when resource is undefined', () => {
    expect(() => validateFhir(undefined, 'patient')).toThrow(FhirValidationError)
  })

  it('throws WRONG_TYPE when resource is an array', () => {
    try {
      validateFhir([], 'patient')
      expect.unreachable('should have thrown')
    } catch (err) {
      expect((err as FhirValidationError).code).toBe('WRONG_TYPE')
    }
  })

  it('throws WRONG_TYPE when resource is a primitive', () => {
    expect(() => validateFhir('not-a-resource', 'patient')).toThrow(FhirValidationError)
    expect(() => validateFhir(42, 'patient')).toThrow(FhirValidationError)
  })

  // ─── Unknown resource type (no required fields defined) ─
  it('accepts unknown resource type with valid resourceType field (no required check)', () => {
    const resource = { resourceType: 'AllergyIntolerance', id: 'a1' }
    // No REQUIRED_FIELDS entry → only resourceType checked
    expect(() => validateFhir(resource, 'allergyintolerance')).not.toThrow()
  })
})
