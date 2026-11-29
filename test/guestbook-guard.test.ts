import { describe, expect, it } from 'vitest'
import { createPinGuard, type PinAttempt, type PinGuard } from '../src/guestbook-guard.js'

type Admitted = Extract<PinAttempt, { blocked: false }>

/** 통과해야 하는 시도를 얻는다 */
function begin(guard: PinGuard, entryId: number, ip: string): Admitted {
  const attempt = guard.begin(entryId, ip)
  if (attempt.blocked) throw new Error('차단되었습니다')
  return attempt
}

describe('createPinGuard', () => {
  it('5번째 실패에서 10분 차단하고 시간이 지나면 풀린다', () => {
    let now = 1_000
    const guard = createPinGuard({ now: () => now })
    for (let i = 0; i < 5; i++) begin(guard, 1, '203.0.113.1').fail()
    expect(guard.begin(1, '203.0.113.1')).toEqual({ blocked: true, retryAfterMs: 600_000 })
    now += 599_000
    expect(guard.begin(1, '203.0.113.1')).toEqual({ blocked: true, retryAfterMs: 1_000 })
    now += 1_000
    expect(guard.begin(1, '203.0.113.1').blocked).toBe(false)
  })

  it('끝나지 않은 시도도 한도에 센다: 동시에 begin해도 5개만 통과한다', () => {
    const guard = createPinGuard()
    const attempts = Array.from({ length: 50 }, () => guard.begin(1, '203.0.113.1'))
    expect(attempts.filter((a) => !a.blocked)).toHaveLength(5)
    // 통과한 시도가 모두 실패로 끝나면 10분 차단
    for (const attempt of attempts) if (!attempt.blocked) attempt.fail()
    expect(guard.begin(1, '203.0.113.1')).toEqual({ blocked: true, retryAfterMs: 600_000 })
  })

  it('release하면 자리를 돌려주고, 같은 시도를 두 번 끝내도 한 번만 센다', () => {
    const guard = createPinGuard()
    const attempts = Array.from({ length: 5 }, () => begin(guard, 1, '203.0.113.1'))
    expect(guard.begin(1, '203.0.113.1').blocked).toBe(true)
    attempts[0]!.release()
    attempts[0]!.release()
    attempts[0]!.fail()
    const again = begin(guard, 1, '203.0.113.1')
    expect(guard.begin(1, '203.0.113.1').blocked).toBe(true)
    again.release()
  })

  it('성공하면 실패 기록을 지운다', () => {
    const guard = createPinGuard()
    for (let i = 0; i < 4; i++) begin(guard, 1, '203.0.113.1').fail()
    begin(guard, 1, '203.0.113.1').succeed()
    for (let i = 0; i < 4; i++) begin(guard, 1, '203.0.113.1').fail()
    expect(guard.begin(1, '203.0.113.1').blocked).toBe(false)
  })

  it('글 id와 클라이언트 키 조합별로 센다 (같은 /56 IPv6는 한 클라이언트)', () => {
    const guard = createPinGuard()
    for (let i = 0; i < 5; i++) begin(guard, 1, '2001:db8:1:2::1').fail()
    expect(guard.begin(1, '2001:db8:1:2::ffff').blocked).toBe(true)
    expect(guard.begin(2, '2001:db8:1:2::1').blocked).toBe(false)
    expect(guard.begin(1, '203.0.113.9').blocked).toBe(false)
  })

  it('저장소가 가득 차면 차단 중인 항목은 보존하고 실패만 쌓인 항목부터 버린다', () => {
    const guard = createPinGuard({ maxEntries: 2 })
    for (let i = 0; i < 5; i++) begin(guard, 1, '203.0.113.1').fail()
    begin(guard, 2, '203.0.113.1').fail()
    begin(guard, 3, '203.0.113.1').fail()
    expect(guard.begin(1, '203.0.113.1').blocked).toBe(true)
  })

  it('가득 찬 저장소가 활성 차단뿐이면 새 키도 차단한다 (fail-closed)', () => {
    const guard = createPinGuard({ maxEntries: 2 })
    for (const id of [1, 2]) for (let i = 0; i < 5; i++) begin(guard, id, '203.0.113.1').fail()
    const result = guard.begin(3, '203.0.113.1')
    expect(result.blocked).toBe(true)
    expect(guard.begin(1, '203.0.113.1').blocked).toBe(true)
  })
})
