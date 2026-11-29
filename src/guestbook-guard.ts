import { clientKey } from './login-guard.js'

export type PinGuardOptions = { maxFailures?: number; blockMs?: number; maxEntries?: number; now?: () => number }
export type PinCheck = { blocked: false } | { blocked: true; retryAfterMs: number }
export type PinGuard = {
  check(entryId: number, ip: string): PinCheck
  recordFailure(entryId: number, ip: string): void
  recordSuccess(entryId: number, ip: string): void
}

type Entry = { failures: number; lastFailureAt: number; blockedUntil: number }

/** (글 id, 클라이언트) 조합별 PIN 실패를 메모리에 세어, maxFailures번째 실패에서 blockMs 동안 차단한다 */
export function createPinGuard({
  maxFailures = 5,
  blockMs = 10 * 60_000,
  maxEntries = 10_000,
  now = () => Date.now(),
}: PinGuardOptions = {}): PinGuard {
  const entries = new Map<string, Entry>()
  const keyOf = (entryId: number, ip: string) => `${entryId}:${clientKey(ip)}`
  // 차단 중이면 차단 시각까지, 아니면 마지막 실패 후 blockMs가 지날 때까지 유효하다
  const isExpired = (entry: Entry, at: number) =>
    entry.blockedUntil > 0 ? entry.blockedUntil <= at : at - entry.lastFailureAt >= blockMs

  return {
    check(entryId, ip) {
      const at = now()
      const key = keyOf(entryId, ip)
      const entry = entries.get(key)
      if (!entry) return { blocked: false }
      if (isExpired(entry, at)) {
        entries.delete(key)
        return { blocked: false }
      }
      return entry.blockedUntil > 0 ? { blocked: true, retryAfterMs: entry.blockedUntil - at } : { blocked: false }
    },

    recordFailure(entryId, ip) {
      const at = now()
      const key = keyOf(entryId, ip)
      const found = entries.get(key)
      const entry: Entry = found && !isExpired(found, at) ? found : { failures: 0, lastFailureAt: at, blockedUntil: 0 }
      entry.failures += 1
      entry.lastFailureAt = at
      if (entry.failures >= maxFailures) entry.blockedUntil = at + blockMs
      // 갱신한 항목을 맨 뒤로 보내 Map의 앞쪽이 가장 오래된 항목이 되게 한다
      entries.delete(key)
      entries.set(key, entry)
      while (entries.size > maxEntries) entries.delete(entries.keys().next().value!)
    },

    recordSuccess(entryId, ip) {
      entries.delete(keyOf(entryId, ip))
    },
  }
}
