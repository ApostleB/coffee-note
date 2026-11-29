import { describe, expect, it } from 'vitest'
import { createPinGuard } from '../src/guestbook-guard.js'

describe('createPinGuard', () => {
  it('5번째 실패에서 10분 차단하고 시간이 지나면 풀린다', () => {
    let now = 1_000
    const guard = createPinGuard({ now: () => now })
    for (let i = 0; i < 4; i++) guard.recordFailure(1, '203.0.113.1')
    expect(guard.check(1, '203.0.113.1')).toEqual({ blocked: false })
    guard.recordFailure(1, '203.0.113.1')
    expect(guard.check(1, '203.0.113.1')).toEqual({ blocked: true, retryAfterMs: 600_000 })
    now += 599_000
    expect(guard.check(1, '203.0.113.1')).toEqual({ blocked: true, retryAfterMs: 1_000 })
    now += 1_000
    expect(guard.check(1, '203.0.113.1')).toEqual({ blocked: false })
  })

  it('글 id와 클라이언트 키 조합별로 센다 (같은 /56 IPv6는 한 클라이언트)', () => {
    const guard = createPinGuard()
    for (let i = 0; i < 5; i++) guard.recordFailure(1, '2001:db8:1:2::1')
    expect(guard.check(1, '2001:db8:1:2::ffff').blocked).toBe(true)
    expect(guard.check(2, '2001:db8:1:2::1').blocked).toBe(false)
    expect(guard.check(1, '203.0.113.9').blocked).toBe(false)
  })

  it('성공하면 기록을 지운다', () => {
    const guard = createPinGuard()
    for (let i = 0; i < 4; i++) guard.recordFailure(1, '203.0.113.1')
    guard.recordSuccess(1, '203.0.113.1')
    guard.recordFailure(1, '203.0.113.1')
    expect(guard.check(1, '203.0.113.1').blocked).toBe(false)
  })

  it('저장 항목 수 상한을 넘으면 가장 오래된 항목부터 버린다', () => {
    const guard = createPinGuard({ maxEntries: 2 })
    guard.recordFailure(1, '203.0.113.1')
    guard.recordFailure(2, '203.0.113.1')
    guard.recordFailure(3, '203.0.113.1')
    // 1번 항목은 밀려났으므로 4번 더 실패해도 (새로 1회부터 세어) 아직 차단되지 않는다
    for (let i = 0; i < 4; i++) guard.recordFailure(1, '203.0.113.1')
    expect(guard.check(1, '203.0.113.1').blocked).toBe(false)
  })
})
