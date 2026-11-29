import { clientKey } from './login-guard.js'

export type PinGuardOptions = { maxFailures?: number; blockMs?: number; maxEntries?: number; now?: () => number }

/**
 * 통과한 시도는 반드시 fail / succeed / release 중 하나로 끝내야 한다 (두 번째 호출부터는 무시된다).
 * 진행 중인 시도도 한도에 세므로, 비동기 검증이 끝나기 전에 동시 요청이 몰려도 한도를 넘어 검증되지 않는다
 */
export type PinAttempt =
  | { blocked: true; retryAfterMs: number }
  | { blocked: false; fail(): void; succeed(): void; release(): void }

export type PinGuard = {
  /** 동기적으로 시도를 선점한다. 실패 수 + 진행 중인 시도 수가 한도에 이르렀으면 차단 */
  begin(entryId: number, ip: string): PinAttempt
}

type Entry = { failures: number; pending: number; lastFailureAt: number; blockedUntil: number }

const MIN_RETRY_MS = 1000

/** (글 id, 클라이언트) 조합별 PIN 시도를 메모리에 세어, maxFailures번째 실패에서 blockMs 동안 차단한다 */
export function createPinGuard({
  maxFailures = 5,
  blockMs = 10 * 60_000,
  maxEntries = 10_000,
  now = () => Date.now(),
}: PinGuardOptions = {}): PinGuard {
  const entries = new Map<string, Entry>()
  const keyOf = (entryId: number, ip: string) => `${entryId}:${clientKey(ip)}`
  const isBlocked = (entry: Entry, at: number) => entry.blockedUntil > at
  // 진행 중인 시도가 없고, 차단이 끝났거나 마지막 실패 후 blockMs가 지난 항목은 만료로 본다
  const isExpired = (entry: Entry, at: number) =>
    entry.pending === 0 && (entry.blockedUntil > 0 ? entry.blockedUntil <= at : at - entry.lastFailureAt >= blockMs)

  /** 새 항목 자리를 만든다. 차단 중이거나 진행 중인 항목은 지우지 않으며, 자리가 없으면 false */
  function makeRoom(at: number): boolean {
    if (entries.size < maxEntries) return true
    for (const [key, entry] of entries) if (isExpired(entry, at)) entries.delete(key)
    for (const [key, entry] of entries) {
      if (entries.size < maxEntries) break
      if (!isBlocked(entry, at) && entry.pending === 0) entries.delete(key)
    }
    return entries.size < maxEntries
  }

  return {
    begin(entryId, ip) {
      const at = now()
      const key = keyOf(entryId, ip)
      let entry = entries.get(key)
      if (entry && isExpired(entry, at)) {
        entries.delete(key)
        entry = undefined
      }
      if (entry) {
        if (isBlocked(entry, at)) return { blocked: true, retryAfterMs: entry.blockedUntil - at }
        // 진행 중인 시도 때문에 남아 있던, 차단이 끝난 항목은 새로 센다
        if (entry.blockedUntil > 0) {
          entry.blockedUntil = 0
          entry.failures = 0
        }
        if (entry.failures + entry.pending >= maxFailures) return { blocked: true, retryAfterMs: MIN_RETRY_MS }
      } else {
        // 저장소가 활성 차단·진행 중 시도만으로 가득 차 새 키를 기록할 수 없으면 차단한다 (fail-closed)
        if (!makeRoom(at)) {
          const untils = [...entries.values()].filter((e) => isBlocked(e, at)).map((e) => e.blockedUntil - at)
          return { blocked: true, retryAfterMs: Math.max(untils.length > 0 ? Math.min(...untils) : 0, MIN_RETRY_MS) }
        }
        entry = { failures: 0, pending: 0, lastFailureAt: at, blockedUntil: 0 }
        entries.set(key, entry)
      }
      entry.pending += 1

      const current = entry
      let settled = false
      const settle = (apply: (at: number) => void) => () => {
        if (settled) return
        settled = true
        current.pending -= 1
        apply(now())
        const stored = entries.get(key) === current
        if (stored && current.pending === 0 && current.failures === 0) entries.delete(key)
        // 갱신된 항목을 Map 맨 뒤로 보내 가장 오래된 항목이 앞에 오게 한다
        else if (stored) {
          entries.delete(key)
          entries.set(key, current)
        }
      }
      return {
        blocked: false,
        fail: settle((finishedAt) => {
          current.failures += 1
          current.lastFailureAt = finishedAt
          if (current.failures >= maxFailures) current.blockedUntil = finishedAt + blockMs
        }),
        succeed: settle(() => {
          current.failures = 0
          current.blockedUntil = 0
        }),
        release: settle(() => {}),
      }
    },
  }
}
