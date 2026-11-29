import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'

const KEY_LENGTH = 32
const SALT_BYTES = 16

/** PIN은 문자열로만 다룬다. number로 바꾸면 앞자리 0이 사라진다 */
export function isValidPin(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}$/.test(value)
}

/** 서버 비밀값(pepper)으로 HMAC-SHA256을 먼저 만든 뒤 scrypt+salt를 적용한다. DB만 유출돼도 4자리 PIN을 오프라인으로 대입할 수 없다 */
function derive(pin: string, salt: Buffer, secret: string): Promise<Buffer> {
  const peppered = createHmac('sha256', secret).update(pin).digest()
  return new Promise((resolve, reject) => {
    scrypt(peppered, salt, KEY_LENGTH, (err, key) => (err ? reject(err) : resolve(key)))
  })
}

/** `scrypt$<salt hex>$<hash hex>` */
export async function hashPin(pin: string, secret: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES)
  const key = await derive(pin, salt, secret)
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`
}

export async function verifyPin(pin: string, stored: string, secret: string): Promise<boolean> {
  const match = /^scrypt\$([0-9a-f]{32})\$([0-9a-f]{64})$/.exec(stored)
  if (!match) return false
  const expected = Buffer.from(match[2]!, 'hex')
  const actual = await derive(pin, Buffer.from(match[1]!, 'hex'), secret)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}
