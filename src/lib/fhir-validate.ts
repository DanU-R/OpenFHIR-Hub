/**
 * FHIR Structural Validator — TRF-S4
 *
 * Minimal structural validation for JSONata output before egress.
 * Fail-fast: if validation fails, worker marks the payload FAILED
 * immediately (no retry) because this indicates a mapping-rule bug,
 * not a transient network issue.
 *
 * Checks:
 *   1. resourceType field exists and matches the expected type
 *      (e.g. resource_type "patient" → resourceType "Patient")
 *   2. Required base fields are present and non-null/non-empty
 */

export class FhirValidationError extends Error {
  readonly field: string
  readonly code: string

  constructor(field: string, message: string, code: string = 'INVALID_FHIR') {
    super(message)
    this.name = 'FhirValidationError'
    this.field = field
    this.code = code
  }
}

// FHIR resourceType is PascalCase but not always a single capital.
// e.g. "allergyintolerance" → "AllergyIntolerance", "patient" → "Patient"
// Strategy: map known multi-word types explicitly, fall back to capitalize.
const FHIR_TYPE_OVERRIDES: Record<string, string> = {
  allergyintolerance: 'AllergyIntolerance',
  diagnosticreport: 'DiagnosticReport',
  medicationrequest: 'MedicationRequest',
  medicationadministration: 'MedicationAdministration',
  immunizationrecommendation: 'ImmunizationRecommendation',
  coverageeligibilityrequest: 'CoverageEligibilityRequest',
  coverageeligibilityresponse: 'CoverageEligibilityResponse',
  devicerequest: 'DeviceRequest',
  devicemetric: 'DeviceMetric',
  documentreference: 'DocumentReference',
  documentmanifest: 'DocumentManifest',
  explanationofbenefit: 'ExplanationOfBenefit',
  enrolmentrequest: 'EnrollmentRequest',
  enrolmentresponse: 'EnrollmentResponse',
  measurepopulation: 'MeasurePopulation',
  nutritionorder: 'NutritionOrder',
  organization: 'Organization',
  questionnaire: 'Questionnaire',
  questionnaireresponse: 'QuestionnaireResponse',
  relatedperson: 'RelatedPerson',
  riskassessment: 'RiskAssessment',
  servicerequest: 'ServiceRequest',
  structuredefinition: 'StructureDefinition',
  structuremap: 'StructureMap',
  subscription: 'Subscription',
  subscriptiontopic: 'SubscriptionTopic',
  subscriptionstatus: 'SubscriptionStatus',
  testscript: 'TestScript',
  testplan: 'TestPlan',
}

function toFhirResourceType(resourceType: string): string {
  const lower = resourceType.toLowerCase()
  if (FHIR_TYPE_OVERRIDES[lower]) return FHIR_TYPE_OVERRIDES[lower]
  return resourceType.charAt(0).toUpperCase() + resourceType.slice(1).toLowerCase()
}

// Base required fields per resource type. Extend as new resources are supported.
// These are the minimum fields SATUSEHAT/FHIR requires for a valid resource.
const REQUIRED_FIELDS: Record<string, string[]> = {
  patient: ['id', 'name', 'gender', 'birthDate'],
  encounter: ['id', 'status', 'class', 'subject'],
  observation: ['id', 'status', 'code', 'subject'],
  condition: ['id', 'code', 'subject'],
  procedure: ['id', 'status', 'code', 'subject'],
}

function isEmpty(value: unknown): boolean {
  if (value === null || value === undefined) return true
  if (typeof value === 'string') return value.trim() === ''
  if (Array.isArray(value)) return value.length === 0
  if (typeof value === 'object') return Object.keys(value as object).length === 0
  return false
}

/**
 * Validate a FHIR resource produced by the JSONata mapping engine.
 *
 * @param resource        The output of JSONata evaluation
 * @param resourceType    The resource_type requested at ingestion (lowercase)
 * @throws {FhirValidationError} if validation fails — caller should catch
 *         and mark the payload FAILED without retrying.
 */
export function validateFhir(resource: unknown, resourceType: string): void {
  if (resource === null || resource === undefined) {
    throw new FhirValidationError('root', 'FHIR resource is null/undefined — mapping produced no output', 'EMPTY_OUTPUT')
  }

  if (typeof resource !== 'object' || Array.isArray(resource)) {
    throw new FhirValidationError('root', `Expected FHIR resource object, got ${Array.isArray(resource) ? 'array' : typeof resource}`, 'WRONG_TYPE')
  }

  const obj = resource as Record<string, unknown>
  const expectedType = toFhirResourceType(resourceType)

  // 1. resourceType must exist and match
  const rt = obj.resourceType
  if (rt === undefined) {
    throw new FhirValidationError('resourceType', 'resourceType field is missing', 'MISSING_RESOURCE_TYPE')
  }
  if (typeof rt !== 'string') {
    throw new FhirValidationError('resourceType', `resourceType must be a string, got ${typeof rt}`, 'INVALID_RESOURCE_TYPE')
  }
  if (rt !== expectedType) {
    throw new FhirValidationError(
      'resourceType',
      `resourceType "${rt}" does not match expected "${expectedType}" for resource_type "${resourceType}"`,
      'RESOURCE_TYPE_MISMATCH',
    )
  }

  // 2. Required base fields must be present and non-empty
  const required = REQUIRED_FIELDS[resourceType.toLowerCase()]
  if (required) {
    for (const field of required) {
      const value = obj[field]
      if (isEmpty(value)) {
        throw new FhirValidationError(
          field,
          `Required field "${field}" is missing or empty`,
          'MISSING_REQUIRED_FIELD',
        )
      }
    }
  }
}
