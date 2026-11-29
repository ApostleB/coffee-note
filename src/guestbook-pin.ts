import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'

const KEY_LENGTH = 32
const SALT_BYTES = 16

/** PIN은 문자열로만 다룬다. number로 바꾸면 앞자리 0이 사라진다 */
export function isValidPin(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}$/.test(value)
}

function derive(pin: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(pin, salt, KEY_LENGTH, (err, key) => (err ? reject(err) : resolve(key)))
  })
}

/** `scrypt$<salt hex>$<hash hex>` */
export async function hashPin(pin: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES)
  const key = await derive(pin, salt)
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`
}

export async function verifyPin(pin: string, stored: string): Promise<boolean> {
  const match = /^scrypt\$([0-9a-f]{32})\$([0-9a-f]{64})$/.exec(stored)
  if (!match) return false
  const expected = Buffer.from(match[2]!, 'hex')
  const actual = await derive(pin, Buffer.from(match[1]!, 'hex'))
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}
