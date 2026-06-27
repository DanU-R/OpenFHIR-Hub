/**
 * Admin Authentication — ADM-S1
 *
 * Single-tenant admin auth for the dashboard.
 * Uses bcrypt for password hashing and JWT (HS256) for session tokens.
 */

import * as crypto from 'node:crypto'
import { prisma } from './db.js'
import { logger } from './logger.js'

const JWT_SECRET = process.env.ADMIN_JWT_SECRET || crypto.randomBytes(32).toString('hex')
const TOKEN_TTL_SECONDS = 60 * 60 * 8 // 8 hours

// Simple bcrypt replacement using Node's scrypt (no extra dependency)
function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex')
  const hash = crypto.scryptSync(password, salt, 64).toString('hex')
  return `${salt}:${hash}`
}

function verifyPassword(password: string, stored: string): boolean {
  const [salt, hash] = stored.split(':')
  if (!salt || !hash) return false
  const testHash = crypto.scryptSync(password, salt, 64).toString('hex')
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(testHash, 'hex'))
}

// Minimal JWT implementation (no external lib needed)
function base64url(buf: Buffer | string): string {
  const b = typeof buf === 'string' ? Buffer.from(buf) : buf
  return b.toString('base64url')
}

function signJwt(payload: Record<string, unknown>): string {
  const header = { alg: 'HS256', typ: 'JWT' }
  const body = { ...payload, exp: Math.floor(Date.now() / 1000) + TOKEN_TTL_SECONDS }
  const data = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(body))}`
  const sig = crypto.createHmac('sha256', JWT_SECRET).update(data).digest('base64url')
  return `${data}.${sig}`
}

function verifyJwt(token: string): Record<string, unknown> | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  const [headerB64, bodyB64, sigB64] = parts
  const data = `${headerB64}.${bodyB64}`
  const expectedSig = crypto.createHmac('sha256', JWT_SECRET).update(data).digest('base64url')
  if (sigB64 !== expectedSig) return null
  try {
    const body = JSON.parse(Buffer.from(bodyB64, 'base64url').toString())
    if (body.exp && body.exp < Math.floor(Date.now() / 1000)) return null
    return body
  } catch {
    return null
  }
}

export interface AdminSession {
  adminId: string
  username: string
}

/**
 * Authenticate admin user and return JWT.
 */
export async function loginAdmin(username: string, password: string): Promise<string | null> {
  const admin = await prisma.adminUser.findUnique({ where: { username } })
  if (!admin) return null
  if (!verifyPassword(password, admin.password_hash)) return null
  logger.info({ adminId: admin.id, username }, 'admin login successful')
  return signJwt({ sub: admin.id, username: admin.username })
}

/**
 * Verify a JWT token from the Authorization header.
 * Returns the admin session or null.
 */
export function verifyAdminToken(authHeader: string | undefined): AdminSession | null {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null
  const token = authHeader.slice(7)
  const payload = verifyJwt(token)
  if (!payload) return null
  return {
    adminId: payload.sub as string,
    username: payload.username as string,
  }
}

/**
 * Create an admin user (used by seed script / CLI setup).
 */
export async function createAdminUser(username: string, password: string): Promise<void> {
  const passwordHash = hashPassword(password)
  await prisma.adminUser.create({
    data: { username, password_hash: passwordHash },
  })
  logger.info({ username }, 'admin user created')
}

/**
 * Hash an API key for storage (SHA-256).
 * Returns { hash, preview } — only the hash is stored, the raw key
 * is shown to the user once at creation time.
 */
export function hashApiKey(key: string): { hash: string; preview: string } {
  const hash = crypto.createHash('sha256').update(key).digest('hex')
  return { hash, preview: key.slice(0, 8) + '...' }
}
