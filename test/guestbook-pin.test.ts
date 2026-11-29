import { createHmac, randomBytes, scrypt } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { hashPin, isValidPin, verifyPin } from '../src/guestbook-pin.js'

const SECRET = 's'.repeat(32)

/** 구현과 별개로, 용도 문자열(purpose)을 지정해 같은 방식의 저장값을 만든다 */
function storedWith(purpose: string, pin: string): Promise<string> {
  const pinKey = createHmac('sha256', SECRET).update(purpose).digest()
  const peppered = createHmac('sha256', pinKey).update(pin).digest()
  const salt = randomBytes(16)
  return new Promise((resolve, reject) => {
    scrypt(peppered, salt, 32, (err, key) =>
      err ? reject(err) : resolve(`scrypt$${salt.toString('hex')}$${key.toString('hex')}`),
    )
  })
}

describe('isValidPin', () => {
  it('숫자 4자리 문자열만 통과(앞자리 0 포함)', () => {
    for (const ok of ['0123', '0000', '9999']) expect(isValidPin(ok)).toBe(true)
    for (const bad of ['123', '12345', 'abcd', '12a4', ' 123', '1234\n', '１２３４', 1234, undefined, null, ['1234']]) {
      expect(isValidPin(bad)).toBe(false)
    }
  })
})

describe('hashPin / verifyPin', () => {
  it('scrypt$salt$hash 형식이고 평문이 들어 있지 않다', async () => {
    const stored = await hashPin('0123', SECRET)
    expect(stored).toMatch(/^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/)
    expect(stored).not.toContain('0123')
  })

  it('같은 PIN도 salt 때문에 매번 다른 값', async () => {
    expect(await hashPin('0123', SECRET)).not.toBe(await hashPin('0123', SECRET))
  })

  it('맞는 PIN만 통과하고 앞자리 0이 보존된다', async () => {
    const stored = await hashPin('0123', SECRET)
    expect(await verifyPin('0123', stored, SECRET)).toBe(true)
    expect(await verifyPin('123', stored, SECRET)).toBe(false)
    expect(await verifyPin('1230', stored, SECRET)).toBe(false)
  })

  it('서버 비밀값(pepper)이 다르면 같은 PIN도 통과하지 못한다', async () => {
    const stored = await hashPin('0123', SECRET)
    expect(await verifyPin('0123', stored, 'x'.repeat(32))).toBe(false)
  })

  it('sessionSecret에서 용도별로 파생한 키를 쓴다 (용도 문자열이 다르면 검증 실패)', async () => {
    expect(await verifyPin('0123', await storedWith('coffee-note:guestbook-pin:v1', '0123'), SECRET)).toBe(true)
    expect(await verifyPin('0123', await storedWith('coffee-note:other-purpose:v1', '0123'), SECRET)).toBe(false)
  })

  it('저장값 형식이 깨졌으면 false', async () => {
    for (const bad of ['', 'plain', 'scrypt$zz$yy', 'scrypt$aa$', 'bcrypt$aa$bb']) {
      expect(await verifyPin('0123', bad, SECRET)).toBe(false)
    }
  })
})
