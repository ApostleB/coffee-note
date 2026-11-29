import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'

const KEY_LENGTH = 32
const SALT_BYTES = 16

/** PIN은 문자열로만 다룬다. number로 바꾸면 앞자리 0이 사라진다 */
export function isValidPin(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}$/.test(value)
}

/** 세션 쿠키 서명 등 다른 용도와 키가 겹치지 않도록 sessionSecret에서 파생할 때 쓰는 용도 문자열 */
const PIN_KEY_PURPOSE = 'coffee-note:guestbook-pin:v1'

/**
 * 키 파생: pinKey = HMAC-SHA256(sessionSecret, 용도 문자열). 그 키로 HMAC-SHA256(pin)을 먼저 만든 뒤 scrypt+salt를 적용한다.
 * DB만 유출돼도 4자리 PIN을 오프라인으로 대입할 수 없다.
 * 주의: SESSION_SECRET을 바꾸면 관리자 로그인이 풀리고, 기존 방명록 글의 PIN 수정도 불가능해진다.
 */
function derive(pin: string, salt: Buffer, secret: string): Promise<Buffer> {
  const pinKey = createHmac('sha256', secret).update(PIN_KEY_PURPOSE).digest()
  const peppered = createHmac('sha256', pinKey).update(pin).digest()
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
