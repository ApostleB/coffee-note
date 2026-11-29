import { describe, expect, it } from 'vitest'
import { hashPin, isValidPin, verifyPin } from '../src/guestbook-pin.js'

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
    const stored = await hashPin('0123')
    expect(stored).toMatch(/^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/)
    expect(stored).not.toContain('0123')
  })

  it('같은 PIN도 salt 때문에 매번 다른 값', async () => {
    expect(await hashPin('0123')).not.toBe(await hashPin('0123'))
  })

  it('맞는 PIN만 통과하고 앞자리 0이 보존된다', async () => {
    const stored = await hashPin('0123')
    expect(await verifyPin('0123', stored)).toBe(true)
    expect(await verifyPin('123', stored)).toBe(false)
    expect(await verifyPin('1230', stored)).toBe(false)
  })

  it('저장값 형식이 깨졌으면 false', async () => {
    for (const bad of ['', 'plain', 'scrypt$zz$yy', 'scrypt$aa$', 'bcrypt$aa$bb']) {
      expect(await verifyPin('0123', bad)).toBe(false)
    }
  })
})
