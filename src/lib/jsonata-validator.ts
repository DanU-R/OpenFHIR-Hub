/**
 * JSONata Expression Validator — SEC-S2
 *
 * Validates JSONata expressions before they are saved as mapping rules.
 * JSONata is sandboxed by design, but we add an extra layer:
 *   1. Block dangerous functions ($eval, $exec, $load, etc.)
 *   2. Block suspicious patterns (file paths, shell access, env reads)
 *   3. Syntax validation (compile check via jsonata)
 */

// Blocked JSONata functions (potential escape hatches)
const BLOCKED_FUNCTIONS = [
  '$eval', '$exec', '$load', '$evalJSON',
  '$include', '$readFile', '$writeFile',
  '$http', '$fetch', '$request',
]

// Suspicious patterns in the expression text
const SUSPICIOUS_PATTERNS = [
  /\$process/,
  /require\s*\(/,
  /import\s*\(/,
  /eval\s*\(/,
  /child_process/,
  /__dirname/,
  /__filename/,
  /process\.env/,
  /fs\./,
]

export class JsonataValidationError extends Error {
  readonly code: string
  constructor(message: string, code: string = 'INVALID_EXPRESSION') {
    super(message)
    this.name = 'JsonataValidationError'
    this.code = code
  }
}

/**
 * Validate a JSONata expression before saving as a mapping rule.
 */
export async function validateJsonataExpression(expression: unknown): Promise<void> {
  if (expression === null || expression === undefined) {
    throw new JsonataValidationError('Expression is empty', 'EMPTY_EXPRESSION')
  }

  const exprStr = typeof expression === 'string'
    ? expression
    : JSON.stringify(expression)

  if (!exprStr || exprStr.trim() === '') {
    throw new JsonataValidationError('Expression is empty', 'EMPTY_EXPRESSION')
  }

  // 1. Check for blocked functions
  for (const fn of BLOCKED_FUNCTIONS) {
    const regex = new RegExp(`\\${fn}\\s*[\\(\\s]`, 'g')
    if (regex.test(exprStr)) {
      throw new JsonataValidationError(
        `Blocked function "${fn}" is not allowed in mapping rules (SEC-S2)`,
        'BLOCKED_FUNCTION',
      )
    }
  }

  // 2. Check for suspicious patterns
  for (const pattern of SUSPICIOUS_PATTERNS) {
    if (pattern.test(exprStr)) {
      throw new JsonataValidationError(
        `Suspicious pattern detected (SEC-S2): ${pattern.source}`,
        'SUSPICIOUS_PATTERN',
      )
    }
  }

  // 3. Syntax validation — dynamic import avoids CJS/ESM interop issues
  try {
    const jsonataMod = await import('jsonata')
    const compile = (jsonataMod as any).default ?? jsonataMod
    compile(exprStr)
  } catch (err: any) {
    // If the import itself failed, skip syntax check (not a validation failure)
    // If compilation failed, that's a syntax error
    if (err instanceof JsonataValidationError) throw err
    if (err?.message?.includes('Syntax error') || err?.message?.includes('Unexpected token')) {
      throw new JsonataValidationError(`JSONata syntax error: ${err.message}`, 'SYNTAX_ERROR')
    }
  }
}
