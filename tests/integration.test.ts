import { describe, it, expect } from 'vitest'
import jsonata from 'jsonata'
import { validateFhir, FhirValidationError } from '../src/lib/fhir-validate.js'

// Simulate the worker's transform pipeline: applyMapping → validateFhir
// This tests the M1 end-to-end transform flow (without DB/Redis/egress).

const PATIENT_MAPPING = `{
  'resourceType': 'Patient',
  'id': id,
  'name': [{ 'use': 'official', 'family': nama_belakang, 'given': [nama_depan] }],
  'gender': jenis_kelamin = 'L' ? 'male' : (jenis_kelamin = 'P' ? 'female' : 'unknown'),
  'birthDate': tanggal_lahir,
  'telecom': [{ 'system': 'phone', 'value': no_hp, 'use': 'mobile' }],
  'identifier': [{ 'system': 'http://example.org/simrs/nik', 'value': nik }]
}`

const VALID_SIMRS_PATIENT = {
  id: 'patient-001',
  nama_depan: 'Budi',
  nama_belakang: 'Santoso',
  jenis_kelamin: 'L',
  tanggal_lahir: '1990-05-15',
  no_hp: '081234567890',
  nik: '3171234567890001',
}

async function applyMapping(rawPayload: unknown, rules: string): Promise<unknown> {
  const compiled = jsonata(rules)
  return compiled.evaluate(rawPayload)
}

describe('M1 Integration: JSONata transform → FHIR validate', () => {
  it('transforms valid SIMRS patient → valid FHIR Patient (full pipeline)', async () => {
    const fhir = await applyMapping(VALID_SIMRS_PATIENT, PATIENT_MAPPING)
    expect(() => validateFhir(fhir, 'patient')).not.toThrow()

    const resource = fhir as Record<string, unknown>
    expect(resource.resourceType).toBe('Patient')
    expect(resource.id).toBe('patient-001')
    expect(resource.gender).toBe('male')
    expect(resource.birthDate).toBe('1990-05-15')
  })

  it('maps L → male, P → female, other → unknown', async () => {
    for (const [input, expected] of [['L', 'male'], ['P', 'female'], ['X', 'unknown']] as const) {
      const fhir = await applyMapping(
        { ...VALID_SIMRS_PATIENT, jenis_kelamin: input },
        PATIENT_MAPPING,
      )
      expect((fhir as any).gender).toBe(expected)
    }
  })

  it('fails validation when mapping produces missing required field (birthDate)', async () => {
    const incompletePayload = { ...VALID_SIMRS_PATIENT }
    delete (incompletePayload as any).tanggal_lahir

    const fhir = await applyMapping(incompletePayload, PATIENT_MAPPING)
    try {
      validateFhir(fhir, 'patient')
      expect.unreachable('should fail validation')
    } catch (err) {
      expect(err).toBeInstanceOf(FhirValidationError)
      expect((err as FhirValidationError).code).toBe('MISSING_REQUIRED_FIELD')
      expect((err as FhirValidationError).field).toBe('birthDate')
    }
  })

  it('fails validation when mapping produces missing id', async () => {
    const incompletePayload = { ...VALID_SIMRS_PATIENT }
    delete (incompletePayload as any).id

    const fhir = await applyMapping(incompletePayload, PATIENT_MAPPING)
    try {
      validateFhir(fhir, 'patient')
      expect.unreachable('should fail validation')
    } catch (err) {
      expect((err as FhirValidationError).field).toBe('id')
    }
  })

  it('fails validation when mapping output is null (empty SIMRS payload)', async () => {
    // JSONata on empty object may return undefined for some expressions
    const fhir = await applyMapping({}, PATIENT_MAPPING)
    try {
      validateFhir(fhir, 'patient')
      expect.unreachable('should fail validation')
    } catch (err) {
      expect(err).toBeInstanceOf(FhirValidationError)
    }
  })
})
