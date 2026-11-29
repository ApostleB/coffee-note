# 방명록 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `/guestbook` 방명록(작성·PIN 수정·관리자 소프트 삭제·비밀글·작성 횟수 제한)을 추가한다.

**Architecture:** 작은 순수 모듈(PIN 해시, PIN 실패 가드, 입력 검증, 뷰 모델)과 `pg` 기반 저장소(`createGuestbookRepo`), Express 라우터(`guestbookRouter`) + EJS 뷰로 나눈다. 작성 횟수 제한은 DB(트랜잭션 + advisory lock), PIN 실패 제한은 메모리 가드(`AppDeps.pinGuard`로 주입).

**Tech Stack:** TypeScript(ESM), Express 5, pg, zod(기존), EJS + Bootstrap 5, vitest + supertest, node:crypto scrypt.

설계 상세: `docs/superpowers/specs/2026-11-29-guestbook-design.md`

## Global Constraints

- 답변·주석은 한국어, 기존 스타일(`HttpError`, `sameOriginOnly`, `parseId`, `withTransaction`) 사용.
- PIN은 문자열로만 다룬다: `^\d{4}$`, number 변환 금지, 저장은 `scrypt$<salt>$<hash>`, 비교는 `timingSafeEqual`.
- ip / user_agent / pin_hash / client_key는 어떤 응답에도 넣지 않고 목록 SQL에서 SELECT 하지 않는다. user_agent는 500자까지.
- 작성 한도: 같은 `clientKey(req.ip)`로 24시간(롤링) 3개, 4번째는 429. 소프트 삭제 글도 센다. `pg_advisory_xact_lock(hashtext(client_key))`. 상수는 `src/guestbook.ts` 한 곳.
- PIN 실패: (글 id, clientKey)당 5회 실패 시 10분 차단 → 429.
- 비밀글 본문은 비관리자 응답에 절대 포함하지 않는다(뷰 모델에서 `content = null`).
- 체크박스 라벨은 정확히 "관리자만 보기". 수정 표시는 "(수정됨)". 비밀글 표시는 "🔒 비밀글입니다".
- push·배포 금지, `.env` 수정 금지. 커밋 메시지 끝: `Co-Authored-By: Claude Sonnet <noreply@anthropic.com>`.
- 검증: `pnpm typecheck`, `pnpm test` 전부 통과.

## File Structure

- Create `migrations/004_guestbook.sql` — 두 테이블 + 인덱스
- Create `src/guestbook-pin.ts` — `isValidPin`, `hashPin`, `verifyPin`
- Create `src/guestbook-guard.ts` — `createPinGuard`, `PinGuard`
- Create `src/guestbook-input.ts` — `parseEntryFields`, 검증 상수/타입
- Create `src/guestbook-view.ts` — `formatKst`, `toEntryView`
- Create `src/guestbook.ts` — 상수, `createGuestbookRepo`, `GuestbookRepo`
- Create `src/routes/guestbook.ts` — `guestbookRouter`
- Modify `src/app.ts` — `pinGuard` 주입, 저장소·라우터 연결
- Modify `src/routes/admin.ts` — `POST /admin/guestbook/:id/delete`
- Create `views/guestbook/{index,pin,edit}.ejs`, `views/partials/guestbook-fields.ejs`
- Modify `views/partials/site-header.ejs`, `public/css/app.css`
- Modify `test/db.ts` (`resetData`), `test/migrate.test.ts` (테이블 목록)
- Create tests: `test/guestbook-pin.test.ts`, `test/guestbook-guard.test.ts`, `test/guestbook-input.test.ts`, `test/guestbook-repository.test.ts`, `test/guestbook.test.ts`

---

### Task 1: PIN 해시 모듈

**Files:** Create `src/guestbook-pin.ts`; Test `test/guestbook-pin.test.ts`

**Interfaces:**
- Produces: `isValidPin(value: unknown): value is string`, `hashPin(pin: string): Promise<string>`, `verifyPin(pin: string, stored: string): Promise<boolean>`

- [ ] **Step 1: 실패하는 테스트**

```ts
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
```

- [ ] **Step 2: 실패 확인** — Run: `pnpm vitest run test/guestbook-pin.test.ts` → FAIL (모듈 없음)

- [ ] **Step 3: 구현**

```ts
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
```

- [ ] **Step 4: 통과 확인** — Run: `pnpm vitest run test/guestbook-pin.test.ts` → PASS
- [ ] **Step 5: 커밋**

```bash
git add src/guestbook-pin.ts test/guestbook-pin.test.ts
git commit -m "feat: 방명록 PIN 해시·검증 모듈"
```

---

### Task 2: PIN 실패 가드

**Files:** Create `src/guestbook-guard.ts`; Test `test/guestbook-guard.test.ts`

**Interfaces:**
- Consumes: `clientKey(ip: string): string` from `src/login-guard.ts`
- Produces: `type PinCheck = { blocked: false } | { blocked: true; retryAfterMs: number }`; `type PinGuard = { check(entryId: number, ip: string): PinCheck; recordFailure(entryId: number, ip: string): void; recordSuccess(entryId: number, ip: string): void }`; `createPinGuard(options?: { maxFailures?: number; blockMs?: number; maxEntries?: number; now?: () => number }): PinGuard`

- [ ] **Step 1: 실패하는 테스트**

```ts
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
    for (let i = 0; i < 4; i++) guard.recordFailure(1, '203.0.113.1')
    expect(guard.check(1, '203.0.113.1').blocked).toBe(false)
  })
})
```

- [ ] **Step 2: 실패 확인** — Run: `pnpm vitest run test/guestbook-guard.test.ts` → FAIL
- [ ] **Step 3: 구현**

```ts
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
  // 차단 중이 아니고 마지막 실패 후 blockMs가 지난 항목은 만료로 본다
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
```

- [ ] **Step 4: 통과 확인** — Run: `pnpm vitest run test/guestbook-guard.test.ts` → PASS
- [ ] **Step 5: 커밋**

```bash
git add src/guestbook-guard.ts test/guestbook-guard.test.ts
git commit -m "feat: 방명록 PIN 실패 제한 가드"
```

---

### Task 3: 입력 검증과 뷰 모델

**Files:** Create `src/guestbook-input.ts`, `src/guestbook-view.ts`; Test `test/guestbook-input.test.ts`

**Interfaces:**
- Produces:
  - `type EntryInput = { authorName: string; content: string; isSecret: boolean }`
  - `type EntryValues = EntryInput` (폼에 다시 채울 제출 원본)
  - `type EntryErrors = Partial<Record<'authorName' | 'content' | 'pin', string>>`
  - `parseEntryFields(body: unknown): { data: EntryInput; values: EntryValues; errors: EntryErrors }`
  - `type EntryRow = { id: number; authorName: string; content: string; isSecret: boolean; createdAt: Date; edited: boolean }`
  - `type EntryView = { id: number; authorName: string; content: string | null; isSecret: boolean; createdLabel: string; edited: boolean }`
  - `toEntryView(row: EntryRow, admin: boolean): EntryView`, `formatKst(date: Date): string`

- [ ] **Step 1: 실패하는 테스트**

```ts
import { describe, expect, it } from 'vitest'
import { parseEntryFields } from '../src/guestbook-input.js'
import { formatKst, toEntryView } from '../src/guestbook-view.js'

describe('parseEntryFields', () => {
  it('trim 하고 CRLF를 LF로 맞춘다', () => {
    const { data, errors } = parseEntryFields({ authorName: '  민수 ', content: ' 안녕\r\n하세요 ', isSecret: '1' })
    expect(errors).toEqual({})
    expect(data).toEqual({ authorName: '민수', content: '안녕\n하세요', isSecret: true })
  })

  it('체크박스는 1/on만 참', () => {
    expect(parseEntryFields({ authorName: 'a', content: 'b', isSecret: 'on' }).data.isSecret).toBe(true)
    expect(parseEntryFields({ authorName: 'a', content: 'b' }).data.isSecret).toBe(false)
    expect(parseEntryFields({ authorName: 'a', content: 'b', isSecret: '0' }).data.isSecret).toBe(false)
  })

  it('빈 값·공백만은 오류', () => {
    const { errors } = parseEntryFields({ authorName: '   ', content: '' })
    expect(errors.authorName).toBeTruthy()
    expect(errors.content).toBeTruthy()
  })

  it('길이 상한은 코드포인트 기준 (이름 20, 내용 1000)', () => {
    expect(parseEntryFields({ authorName: '가'.repeat(20), content: '😀'.repeat(1000) }).errors).toEqual({})
    const over = parseEntryFields({ authorName: '가'.repeat(21), content: '😀'.repeat(1001) }).errors
    expect(over.authorName).toBeTruthy()
    expect(over.content).toBeTruthy()
  })

  it('NUL 문자와 문자열이 아닌 값은 오류', () => {
    expect(parseEntryFields({ authorName: 'a\u0000b', content: 'x' }).errors.authorName).toBeTruthy()
    expect(parseEntryFields({ authorName: ['a'], content: { x: 1 } }).errors).toMatchObject({
      authorName: expect.any(String),
      content: expect.any(String),
    })
    expect(parseEntryFields(undefined).errors.authorName).toBeTruthy()
  })

  it('values는 제출한 원본을 그대로 돌려준다', () => {
    expect(parseEntryFields({ authorName: ' a ', content: 'b', isSecret: '1' }).values).toEqual({
      authorName: ' a ',
      content: 'b',
      isSecret: true,
    })
  })
})

describe('guestbook view', () => {
  const row = { id: 1, authorName: '민수', content: '비밀 내용', isSecret: true, createdAt: new Date('2026-11-29T15:30:00Z'), edited: true }

  it('KST로 표시한다', () => {
    expect(formatKst(new Date('2026-11-29T15:30:00Z'))).toBe('2026.11.30 00:30')
  })

  it('비밀글 본문은 비관리자에게 null', () => {
    expect(toEntryView(row, false).content).toBeNull()
    expect(JSON.stringify(toEntryView(row, false))).not.toContain('비밀 내용')
    expect(toEntryView(row, true).content).toBe('비밀 내용')
    expect(toEntryView({ ...row, isSecret: false }, false).content).toBe('비밀 내용')
  })
})
```

- [ ] **Step 2: 실패 확인** — Run: `pnpm vitest run test/guestbook-input.test.ts` → FAIL
- [ ] **Step 3: 구현**

`src/guestbook-input.ts`:

```ts
export const NAME_MAX = 20
export const CONTENT_MAX = 1000

export type EntryInput = { authorName: string; content: string; isSecret: boolean }
export type EntryValues = EntryInput
export type EntryErrors = Partial<Record<'authorName' | 'content' | 'pin', string>>

const asText = (value: unknown) => (typeof value === 'string' ? value : '')
const normalize = (value: string) => value.replaceAll('\r\n', '\n').trim()

function checkText(raw: unknown, label: string, max: number): string | undefined {
  if (typeof raw !== 'string') return `${label}을(를) 입력하세요`
  if (raw.includes('\u0000')) return `${label}에 사용할 수 없는 문자가 있습니다`
  const length = [...normalize(raw)].length
  if (length === 0) return `${label}을(를) 입력하세요`
  if (length > max) return `${label}은(는) ${max}자 이하여야 합니다`
  return undefined
}

/** 이름·내용·관리자만 보기를 검증한다. PIN은 호출자가 따로 확인한다 */
export function parseEntryFields(body: unknown): { data: EntryInput; values: EntryValues; errors: EntryErrors } {
  const source = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>
  const isSecret = source.isSecret === '1' || source.isSecret === 'on'
  const errors: EntryErrors = {}
  const nameError = checkText(source.authorName, '이름', NAME_MAX)
  const contentError = checkText(source.content, '내용', CONTENT_MAX)
  if (nameError) errors.authorName = nameError
  if (contentError) errors.content = contentError
  return {
    data: { authorName: normalize(asText(source.authorName)), content: normalize(asText(source.content)), isSecret },
    values: { authorName: asText(source.authorName), content: asText(source.content), isSecret },
    errors,
  }
}
```

`src/guestbook-view.ts`:

```ts
export type EntryRow = {
  id: number
  authorName: string
  content: string
  isSecret: boolean
  createdAt: Date
  edited: boolean
}

export type EntryView = {
  id: number
  authorName: string
  /** 비밀글을 볼 수 없는 사용자는 null. 본문을 응답에 넣지 않기 위해 여기서 비운다 */
  content: string | null
  isSecret: boolean
  createdLabel: string
  edited: boolean
}

/** 'YYYY.MM.DD HH:mm' (한국 시간) */
export function formatKst(date: Date): string {
  const iso = new Date(date.getTime() + 9 * 3_600_000).toISOString()
  return `${iso.slice(0, 10).replaceAll('-', '.')} ${iso.slice(11, 16)}`
}

export function toEntryView(row: EntryRow, admin: boolean): EntryView {
  return {
    id: row.id,
    authorName: row.authorName,
    content: row.isSecret && !admin ? null : row.content,
    isSecret: row.isSecret,
    createdLabel: formatKst(row.createdAt),
    edited: row.edited,
  }
}
```

- [ ] **Step 4: 통과 확인** — Run: `pnpm vitest run test/guestbook-input.test.ts` → PASS
- [ ] **Step 5: 커밋**

```bash
git add src/guestbook-input.ts src/guestbook-view.ts test/guestbook-input.test.ts
git commit -m "feat: 방명록 입력 검증과 뷰 모델"
```

---

### Task 4: 마이그레이션과 저장소

**Files:** Create `migrations/004_guestbook.sql`, `src/guestbook.ts`; Modify `test/db.ts`, `test/migrate.test.ts`; Test `test/guestbook-repository.test.ts`

**Interfaces:**
- Consumes: `withTransaction` (`src/db.ts`), `EntryInput`, `EntryRow`
- Produces:
  - 상수 `GUESTBOOK_DAILY_LIMIT = 3`, `GUESTBOOK_WINDOW_HOURS = 24`, `GUESTBOOK_PAGE_SIZE = 20`
  - `type RequestMeta = { ip: string; userAgent: string; clientKey: string }`
  - `type GuestbookRepo = { create(input: EntryInput, pinHash: string, meta: RequestMeta): Promise<{ ok: true; id: number } | { ok: false; reason: 'limit' }>; list(page: number): Promise<{ entries: EntryRow[]; page: number; totalPages: number }>; get(id: number): Promise<EntryRow | null>; getPinHash(id: number): Promise<string | null>; update(id: number, input: EntryInput, meta: RequestMeta): Promise<boolean>; remove(id: number): Promise<boolean> }`
  - `createGuestbookRepo(pool: Pool): GuestbookRepo`

- [ ] **Step 1: 마이그레이션 + 테스트 헬퍼 수정**

`migrations/004_guestbook.sql`:

```sql
-- 방명록. 삭제는 deleted_at 으로만 표시하고(소프트 삭제) 행은 남긴다.
CREATE TABLE guestbook_entries (
  id serial PRIMARY KEY,
  author_name text NOT NULL,
  content text NOT NULL,
  is_secret boolean NOT NULL DEFAULT false,
  -- scrypt$<salt hex>$<hash hex>. PIN 평문은 저장하지 않는다
  pin_hash text NOT NULL,
  ip text NOT NULL,
  user_agent text NOT NULL,
  -- 작성 횟수 제한용 클라이언트 키 (IPv4 그대로, IPv6는 /56 묶음)
  client_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

CREATE INDEX guestbook_entries_client_key_created_at_idx ON guestbook_entries (client_key, created_at);
CREATE INDEX guestbook_entries_list_idx ON guestbook_entries (created_at DESC, id DESC) WHERE deleted_at IS NULL;

CREATE TABLE guestbook_entry_revisions (
  id serial PRIMARY KEY,
  entry_id integer NOT NULL REFERENCES guestbook_entries (id) ON DELETE CASCADE,
  -- 수정 전 값
  author_name text NOT NULL,
  content text NOT NULL,
  is_secret boolean NOT NULL,
  -- 수정을 요청한 쪽
  ip text NOT NULL,
  user_agent text NOT NULL,
  revised_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX guestbook_entry_revisions_entry_id_idx ON guestbook_entry_revisions (entry_id);
```

`test/db.ts`의 `resetData`:

```ts
await pool.query(
  'TRUNCATE photos, beans, cafe_visits, guestbook_entry_revisions, guestbook_entries RESTART IDENTITY CASCADE',
)
```

`test/migrate.test.ts` 기존 단언에서 테이블 목록·적용 파일 목록에 새 항목을 반영한다 (`guestbook_entries`, `guestbook_entry_revisions`, `004_guestbook.sql`). `pnpm vitest run test/migrate.test.ts`로 어느 단언이 깨지는지 확인해 고친다.

- [ ] **Step 2: 실패하는 저장소 테스트** — `test/guestbook-repository.test.ts`

```ts
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import {
  createGuestbookRepo,
  GUESTBOOK_DAILY_LIMIT,
  GUESTBOOK_PAGE_SIZE,
  type GuestbookRepo,
  type RequestMeta,
} from '../src/guestbook.js'
import { createTestPool, describeDb, resetData } from './db.js'

const meta = (clientKey = '203.0.113.1'): RequestMeta => ({ ip: clientKey, userAgent: 'UA/1', clientKey })
const input = (n: number, isSecret = false) => ({ authorName: `이름${n}`, content: `내용${n}`, isSecret })

describeDb('방명록 저장소', () => {
  let pool: Pool
  let repo: GuestbookRepo

  beforeAll(async () => {
    pool = await createTestPool()
    repo = createGuestbookRepo(pool)
  })
  afterAll(async () => {
    await pool.end()
  })
  beforeEach(async () => {
    await resetData(pool)
  })

  /** 한도를 피하려고 클라이언트 키를 달리해 글을 만든다 */
  async function seed(count: number): Promise<void> {
    for (let i = 1; i <= count; i++) await repo.create(input(i), 'hash', meta(`198.51.100.${i}`))
  }

  it('작성하고 최신순으로 조회한다 (ip·UA·PIN 해시는 조회 결과에 없다)', async () => {
    await repo.create(input(1), 'hash1', meta())
    await repo.create(input(2, true), 'hash2', meta())
    const { entries } = await repo.list(1)
    expect(entries.map((e) => e.authorName)).toEqual(['이름2', '이름1'])
    expect(entries[0]).toMatchObject({ content: '내용2', isSecret: true, edited: false })
    expect(Object.keys(entries[0]!).sort()).toEqual(['authorName', 'content', 'createdAt', 'edited', 'id', 'isSecret'])
  })

  it('20개씩 페이지로 나누고 범위를 벗어난 페이지는 마지막 페이지로 맞춘다', async () => {
    await seed(GUESTBOOK_PAGE_SIZE + 5)
    const first = await repo.list(1)
    expect(first.entries).toHaveLength(GUESTBOOK_PAGE_SIZE)
    expect(first.totalPages).toBe(2)
    const second = await repo.list(2)
    expect(second.entries).toHaveLength(5)
    expect((await repo.list(99)).page).toBe(2)
    expect((await repo.list(1)).entries[0]!.authorName).toBe(`이름${GUESTBOOK_PAGE_SIZE + 5}`)
  })

  it('작성 한도: 3개까지 성공, 4번째는 limit', async () => {
    for (let i = 1; i <= GUESTBOOK_DAILY_LIMIT; i++) expect((await repo.create(input(i), 'h', meta())).ok).toBe(true)
    expect(await repo.create(input(4), 'h', meta())).toEqual({ ok: false, reason: 'limit' })
    expect((await repo.create(input(5), 'h', meta('203.0.113.2'))).ok).toBe(true)
  })

  it('24시간이 지난 글은 개수에서 빠진다', async () => {
    await pool.query(
      `INSERT INTO guestbook_entries (author_name, content, pin_hash, ip, user_agent, client_key, created_at)
       SELECT 'old', 'old', 'h', '203.0.113.1', 'UA', '203.0.113.1', now() - interval '25 hours' FROM generate_series(1, 3)`,
    )
    expect((await repo.create(input(1), 'h', meta())).ok).toBe(true)
    await pool.query(
      `UPDATE guestbook_entries SET created_at = now() - interval '23 hours' WHERE author_name = 'old'`,
    )
    expect(await repo.create(input(2), 'h', meta())).toEqual({ ok: true, id: expect.any(Number) })
    expect(await repo.create(input(3), 'h', meta())).toEqual({ ok: false, reason: 'limit' })
  })

  it('소프트 삭제된 글도 한도에 센다', async () => {
    const ids: number[] = []
    for (let i = 1; i <= 3; i++) {
      const created = await repo.create(input(i), 'h', meta())
      if (created.ok) ids.push(created.id)
    }
    expect(await repo.remove(ids[0]!)).toBe(true)
    expect(await repo.create(input(4), 'h', meta())).toEqual({ ok: false, reason: 'limit' })
  })

  it('동시 요청 4개 중 정확히 3개만 성공한다', async () => {
    const results = await Promise.all([1, 2, 3, 4].map((n) => repo.create(input(n), 'h', meta())))
    expect(results.filter((r) => r.ok)).toHaveLength(3)
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM guestbook_entries')
    expect(rows[0].n).toBe(3)
  })

  it('수정하면 수정 전 값이 revision에 쌓이고 (수정됨) 상태가 된다', async () => {
    const created = await repo.create(input(1, true), 'h', meta())
    if (!created.ok) throw new Error('작성 실패')
    const editor = { ip: '198.51.100.9', userAgent: 'Editor/2', clientKey: '198.51.100.9' }
    expect(await repo.update(created.id, { authorName: '새이름', content: '새내용', isSecret: false }, editor)).toBe(true)
    const entry = await repo.get(created.id)
    expect(entry).toMatchObject({ authorName: '새이름', content: '새내용', isSecret: false, edited: true })
    const { rows } = await pool.query('SELECT * FROM guestbook_entry_revisions')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      entry_id: created.id,
      author_name: '이름1',
      content: '내용1',
      is_secret: true,
      ip: '198.51.100.9',
      user_agent: 'Editor/2',
    })
  })

  it('삭제된 글은 get/getPinHash/update/remove 모두 없는 것으로 취급한다', async () => {
    const created = await repo.create(input(1), 'h', meta())
    if (!created.ok) throw new Error('작성 실패')
    expect(await repo.remove(created.id)).toBe(true)
    expect(await repo.remove(created.id)).toBe(false)
    expect(await repo.get(created.id)).toBeNull()
    expect(await repo.getPinHash(created.id)).toBeNull()
    expect(await repo.update(created.id, input(2), meta())).toBe(false)
    expect((await repo.list(1)).entries).toHaveLength(0)
    const { rows } = await pool.query('SELECT deleted_at FROM guestbook_entries WHERE id = $1', [created.id])
    expect(rows[0].deleted_at).not.toBeNull()
  })

  it('getPinHash는 저장된 해시를 돌려준다', async () => {
    const created = await repo.create(input(1), 'scrypt$x$y', meta())
    if (!created.ok) throw new Error('작성 실패')
    expect(await repo.getPinHash(created.id)).toBe('scrypt$x$y')
  })
})
```

- [ ] **Step 3: 실패 확인** — Run: `pnpm vitest run test/guestbook-repository.test.ts` → FAIL
- [ ] **Step 4: 구현** — `src/guestbook.ts`

```ts
import type { Pool } from 'pg'
import { withTransaction } from './db.js'
import type { EntryInput } from './guestbook-input.js'
import type { EntryRow } from './guestbook-view.js'

/** 같은 클라이언트가 이 시간(롤링) 안에 쓸 수 있는 글 수의 한도 (소프트 삭제된 글 포함) */
export const GUESTBOOK_DAILY_LIMIT = 3
export const GUESTBOOK_WINDOW_HOURS = 24
export const GUESTBOOK_PAGE_SIZE = 20

export type RequestMeta = { ip: string; userAgent: string; clientKey: string }

export type GuestbookRepo = {
  create(input: EntryInput, pinHash: string, meta: RequestMeta): Promise<{ ok: true; id: number } | { ok: false; reason: 'limit' }>
  list(page: number): Promise<{ entries: EntryRow[]; page: number; totalPages: number }>
  get(id: number): Promise<EntryRow | null>
  getPinHash(id: number): Promise<string | null>
  update(id: number, input: EntryInput, meta: RequestMeta): Promise<boolean>
  remove(id: number): Promise<boolean>
}

type Row = { id: number; author_name: string; content: string; is_secret: boolean; created_at: Date; edited: boolean }

// ip·user_agent·pin_hash·client_key는 일부러 고르지 않는다
const COLUMNS = 'id, author_name, content, is_secret, created_at, (updated_at <> created_at) AS edited'

const toRow = (row: Row): EntryRow => ({
  id: row.id,
  authorName: row.author_name,
  content: row.content,
  isSecret: row.is_secret,
  createdAt: row.created_at,
  edited: row.edited,
})

export function createGuestbookRepo(pool: Pool): GuestbookRepo {
  return {
    async create(input, pinHash, meta) {
      return withTransaction(pool, async (client) => {
        // 같은 클라이언트의 동시 작성을 직렬화해 한도를 넘지 못하게 한다 (트랜잭션 종료 때 풀림)
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [meta.clientKey])
        const { rows: counted } = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM guestbook_entries
           WHERE client_key = $1 AND created_at > now() - make_interval(hours => $2)`,
          [meta.clientKey, GUESTBOOK_WINDOW_HOURS],
        )
        if (counted[0]!.n >= GUESTBOOK_DAILY_LIMIT) return { ok: false as const, reason: 'limit' as const }
        const { rows } = await client.query<{ id: number }>(
          `INSERT INTO guestbook_entries (author_name, content, is_secret, pin_hash, ip, user_agent, client_key)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
          [input.authorName, input.content, input.isSecret, pinHash, meta.ip, meta.userAgent, meta.clientKey],
        )
        return { ok: true as const, id: rows[0]!.id }
      })
    },

    async list(page) {
      const { rows: counted } = await pool.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM guestbook_entries WHERE deleted_at IS NULL',
      )
      const totalPages = Math.max(1, Math.ceil(counted[0]!.n / GUESTBOOK_PAGE_SIZE))
      const current = Math.min(Math.max(1, page), totalPages)
      const { rows } = await pool.query<Row>(
        `SELECT ${COLUMNS} FROM guestbook_entries WHERE deleted_at IS NULL
         ORDER BY created_at DESC, id DESC LIMIT $1 OFFSET $2`,
        [GUESTBOOK_PAGE_SIZE, (current - 1) * GUESTBOOK_PAGE_SIZE],
      )
      return { entries: rows.map(toRow), page: current, totalPages }
    },

    async get(id) {
      const { rows } = await pool.query<Row>(
        `SELECT ${COLUMNS} FROM guestbook_entries WHERE id = $1 AND deleted_at IS NULL`,
        [id],
      )
      return rows[0] ? toRow(rows[0]) : null
    },

    async getPinHash(id) {
      const { rows } = await pool.query<{ pin_hash: string }>(
        'SELECT pin_hash FROM guestbook_entries WHERE id = $1 AND deleted_at IS NULL',
        [id],
      )
      return rows[0]?.pin_hash ?? null
    },

    async update(id, input, meta) {
      return withTransaction(pool, async (client) => {
        // 행을 잠가 같은 글의 동시 수정·삭제와 겹치지 않게 한다
        const { rows } = await client.query<{ author_name: string; content: string; is_secret: boolean }>(
          'SELECT author_name, content, is_secret FROM guestbook_entries WHERE id = $1 AND deleted_at IS NULL FOR UPDATE',
          [id],
        )
        const before = rows[0]
        if (!before) return false
        await client.query(
          `INSERT INTO guestbook_entry_revisions (entry_id, author_name, content, is_secret, ip, user_agent)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [id, before.author_name, before.content, before.is_secret, meta.ip, meta.userAgent],
        )
        await client.query(
          'UPDATE guestbook_entries SET author_name = $2, content = $3, is_secret = $4, updated_at = now() WHERE id = $1',
          [id, input.authorName, input.content, input.isSecret],
        )
        return true
      })
    },

    async remove(id) {
      const { rowCount } = await pool.query(
        'UPDATE guestbook_entries SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL',
        [id],
      )
      return (rowCount ?? 0) > 0
    },
  }
}
```

- [ ] **Step 5: 통과 확인** — Run: `pnpm vitest run test/guestbook-repository.test.ts test/migrate.test.ts` → PASS
- [ ] **Step 6: 커밋**

```bash
git add migrations/004_guestbook.sql src/guestbook.ts test/db.ts test/migrate.test.ts test/guestbook-repository.test.ts
git commit -m "feat: 방명록 테이블과 저장소 (작성 횟수 제한·수정 이력·소프트 삭제)"
```

---

### Task 5: 목록·작성 라우트와 뷰

**Files:** Create `src/routes/guestbook.ts`, `views/guestbook/index.ejs`, `views/partials/guestbook-fields.ejs`; Modify `src/app.ts`, `views/partials/site-header.ejs`, `public/css/app.css`; Test `test/guestbook.test.ts`

**Interfaces:**
- Consumes: Task 1–4의 모든 export
- Produces: `type GuestbookDeps = { guestbook: GuestbookRepo; pinGuard: PinGuard }`, `guestbookRouter(deps): Router`; `AppDeps`에 `pinGuard?: PinGuard` 추가

- [ ] **Step 1: 실패하는 테스트** — `test/guestbook.test.ts` (이 Task에서는 목록·작성 부분. 이후 Task에서 같은 파일에 `describe`를 추가한다)

```ts
import type { Express } from 'express'
import type { Pool } from 'pg'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createApp } from '../src/app.js'
import { createPinGuard } from '../src/guestbook-guard.js'
import { createTestPool, describeDb, resetData } from './db.js'
import { TEST_PASSWORD, testConfig } from './helpers.js'

const IP = '203.0.113.77'
const UA = 'GuestbookSecretAgent/9.9'

describeDb('방명록', () => {
  let pool: Pool
  let app: Express

  beforeAll(async () => {
    pool = await createTestPool()
  })
  afterAll(async () => {
    await pool.end()
  })
  beforeEach(async () => {
    await resetData(pool)
    app = createApp({ config: testConfig(), pool, pinGuard: createPinGuard() })
  })

  const write = (fields: Record<string, string>, ip = IP) =>
    request(app).post('/guestbook').set('X-Forwarded-For', ip).set('User-Agent', UA).type('form').send(fields)
  const entry = (extra: Record<string, string> = {}) => ({
    authorName: '민수',
    content: '안녕하세요',
    pin: '0123',
    ...extra,
  })
  async function adminAgent() {
    const agent = request.agent(app)
    await agent.post('/admin/login').type('form').send({ password: TEST_PASSWORD }).expect(303)
    return agent
  }

  describe('목록과 작성', () => {
    it('빈 목록과 작성 폼, 헤더 링크', async () => {
      const res = await request(app).get('/guestbook')
      expect(res.status).toBe(200)
      expect(res.headers['cache-control']).toBe('no-store')
      expect(res.text).toContain('href="/guestbook"')
      expect(res.text).toContain('name="authorName"')
      expect(res.text).toContain('name="content"')
      expect(res.text).toContain('name="pin"')
      expect(res.text).toContain('관리자만 보기')
    })

    it('홈 같은 다른 공개 페이지는 no-store가 아니다', async () => {
      const res = await request(app).get('/nope')
      expect(res.headers['cache-control']).not.toBe('no-store')
    })

    it('작성하면 303으로 목록에 돌아오고 최신순으로 보인다 (줄바꿈 pre-wrap, HTML 이스케이프)', async () => {
      await write(entry({ authorName: '<b>민수</b>', content: '첫째 줄\n<script>x()</script>' })).expect(303)
      await write(entry({ authorName: '영희', content: '두번째' }), '203.0.113.78').expect(303)
      const res = await request(app).get('/guestbook')
      expect(res.text.indexOf('영희')).toBeLessThan(res.text.indexOf('&lt;b&gt;민수'))
      expect(res.text).toContain('&lt;script&gt;x()&lt;/script&gt;')
      expect(res.text).not.toContain('<script>x()')
      expect(res.text).toContain('coffee-prewrap')
    })

    it('검증 오류는 400, 입력값 유지, PIN은 다시 채우지 않는다', async () => {
      const res = await write(entry({ authorName: '민수', content: '   ', pin: '0123' })).expect(400)
      expect(res.text).toContain('value="민수"')
      expect(res.text).toContain('내용을(를) 입력하세요')
      expect(res.text).not.toMatch(/name="pin"[^>]*value=/)
      expect(res.text).not.toContain('0123')
      const { rows } = await pool.query('SELECT 1 FROM guestbook_entries')
      expect(rows).toHaveLength(0)
    })

    it('PIN은 숫자 4자리만 허용하고 앞자리 0을 보존한다', async () => {
      for (const pin of ['123', '12345', 'abcd', '12 4', '']) {
        const res = await write(entry({ pin })).expect(400)
        expect(res.text).toContain('숫자 4자리')
      }
      await write(entry({ pin: '0123' })).expect(303)
      const { rows } = await pool.query('SELECT pin_hash FROM guestbook_entries')
      expect(rows[0].pin_hash).toMatch(/^scrypt\$/)
      expect(rows[0].pin_hash).not.toContain('0123')
    })

    it('ip·user_agent·client_key를 DB에 저장하되 응답에는 내지 않는다', async () => {
      const posted = await write(entry({ isSecret: '1' })).expect(303)
      const { rows } = await pool.query('SELECT ip, user_agent, client_key FROM guestbook_entries')
      expect(rows[0]).toEqual({ ip: IP, user_agent: UA, client_key: IP })
      const admin = await adminAgent()
      for (const res of [posted, await request(app).get('/guestbook').set('User-Agent', UA), await admin.get('/guestbook')]) {
        expect(JSON.stringify(res.headers) + res.text).not.toContain(IP)
        expect(JSON.stringify(res.headers) + res.text).not.toContain('GuestbookSecretAgent')
      }
    })

    it('user_agent는 500자까지만 저장한다', async () => {
      await request(app).post('/guestbook').set('X-Forwarded-For', IP).set('User-Agent', 'u'.repeat(900)).type('form').send(entry())
      const { rows } = await pool.query('SELECT user_agent FROM guestbook_entries')
      expect(rows[0].user_agent).toHaveLength(500)
    })

    it('다른 사이트에서 보낸 POST는 403', async () => {
      await request(app).post('/guestbook').set('Origin', 'https://evil.example').type('form').send(entry()).expect(403)
    })

    it('하루 3개, 4번째는 429이고 입력값은 유지된다. 다른 IP는 통과', async () => {
      for (let i = 0; i < 3; i++) await write(entry({ content: `글${i}` })).expect(303)
      const res = await write(entry({ content: '넷째 글' })).expect(429)
      expect(res.text).toContain('하루 작성 횟수(3회)를 초과했습니다')
      expect(res.text).toContain('넷째 글')
      await write(entry(), '203.0.113.200').expect(303)
    })

    it('20개씩 페이지로 나눈다', async () => {
      for (let i = 1; i <= 25; i++) {
        await pool.query(
          `INSERT INTO guestbook_entries (author_name, content, pin_hash, ip, user_agent, client_key, created_at)
           VALUES ($1, $2, 'h', 'ip', 'ua', $3, now() - make_interval(mins => $4))`,
          [`작성자${i}`, `내용${i}`, `k${i}`, i],
        )
      }
      const first = await request(app).get('/guestbook')
      expect(first.text).toContain('작성자1<')
      expect(first.text).not.toContain('작성자21<')
      const second = await request(app).get('/guestbook?page=2')
      expect(second.text).toContain('작성자21<')
      expect(second.text).not.toContain('작성자1<')
      expect((await request(app).get('/guestbook?page=abc')).text).toContain('작성자1<')
    })
  })
})
```

- [ ] **Step 2: 실패 확인** — Run: `pnpm vitest run test/guestbook.test.ts` → FAIL (라우트 없음)
- [ ] **Step 3: 구현**

`src/routes/guestbook.ts` (Task 5 시점. Task 6에서 수정 라우트 추가):

```ts
import { Router, type Request, type Response } from 'express'
import { sameOriginOnly } from '../auth.js'
import { HttpError } from '../errors.js'
import {
  GUESTBOOK_DAILY_LIMIT,
  type GuestbookRepo,
  type RequestMeta,
} from '../guestbook.js'
import type { PinGuard } from '../guestbook-guard.js'
import { parseEntryFields, type EntryErrors, type EntryValues } from '../guestbook-input.js'
import { hashPin, isValidPin } from '../guestbook-pin.js'
import { toEntryView } from '../guestbook-view.js'
import { clientKey } from '../login-guard.js'

export type GuestbookDeps = { guestbook: GuestbookRepo; pinGuard: PinGuard }

const EMPTY_VALUES: EntryValues = { authorName: '', content: '', isSecret: false }

function requestMeta(req: Request): RequestMeta {
  const ip = req.ip ?? ''
  return { ip, clientKey: clientKey(ip), userAgent: (req.get('user-agent') ?? '').slice(0, 500) }
}

/** 목록 페이지 번호. 숫자가 아니거나 1 미만이면 1 */
function pageOf(value: unknown): number {
  return typeof value === 'string' && /^[1-9]\d{0,5}$/.test(value) ? Number(value) : 1
}

export function guestbookRouter({ guestbook, pinGuard }: GuestbookDeps): Router {
  const router = Router()
  // 비밀글·PIN 화면이 중간 캐시에 남지 않게 한다
  router.use('/guestbook', (_req, res, next) => {
    res.set('Cache-Control', 'no-store')
    next()
  })
  router.use('/guestbook', sameOriginOnly)

  async function renderIndex(
    res: Response,
    options: { page: number; status?: number; values?: EntryValues; errors?: EntryErrors; formError?: string | null },
  ): Promise<void> {
    const list = await guestbook.list(options.page)
    const admin = res.locals.isAdmin === true
    res.status(options.status ?? 200).render('guestbook/index', {
      title: '방명록',
      entries: list.entries.map((row) => toEntryView(row, admin)),
      page: list.page,
      totalPages: list.totalPages,
      values: options.values ?? EMPTY_VALUES,
      errors: options.errors ?? {},
      formError: options.formError ?? null,
    })
  }

  router.get('/guestbook', async (req, res) => {
    await renderIndex(res, { page: pageOf(req.query.page) })
  })

  router.post('/guestbook', async (req, res) => {
    const { data, values, errors } = parseEntryFields(req.body)
    const pin: unknown = req.body?.pin
    if (!isValidPin(pin)) errors.pin = '비밀번호는 숫자 4자리여야 합니다'
    if (Object.keys(errors).length > 0) {
      await renderIndex(res, { page: 1, status: 400, values, errors })
      return
    }
    const created = await guestbook.create(data, await hashPin(pin as string), requestMeta(req))
    if (!created.ok) {
      await renderIndex(res, {
        page: 1,
        status: 429,
        values,
        formError: `하루 작성 횟수(${GUESTBOOK_DAILY_LIMIT}회)를 초과했습니다. 내일 다시 남겨 주세요.`,
      })
      return
    }
    res.redirect(303, '/guestbook')
  })

  return router
}
```

(`HttpError` import와 `pinGuard`는 Task 6에서 쓴다. 이 시점의 typecheck 경고를 피하려면 Task 6에서 import를 추가하고 지금은 넣지 않는다.)

`src/app.ts`: 상단에 `import { createPinGuard, type PinGuard } from './guestbook-guard.js'`, `import { createGuestbookRepo } from './guestbook.js'`, `import { guestbookRouter } from './routes/guestbook.js'`; `AppDeps`에 `pinGuard?: PinGuard`; 시그니처에 `pinGuard = createPinGuard()`; `repos` 아래에 `const guestbook = createGuestbookRepo(pool)`; `app.use('/admin', ...)` 다음, `publicRouter` 앞에 `app.use(guestbookRouter({ guestbook, pinGuard }))`.

`views/partials/guestbook-fields.ejs`:

```ejs
<div>
  <label class="form-label" for="gb-name">이름</label>
  <input class="form-control <%= errors.authorName ? 'is-invalid' : '' %>" id="gb-name" name="authorName" value="<%= values.authorName %>" maxlength="20" autocomplete="nickname" required>
  <% if (errors.authorName) { %><div class="invalid-feedback"><%= errors.authorName %></div><% } %>
</div>
<div>
  <label class="form-label" for="gb-content">내용</label>
  <textarea class="form-control <%= errors.content ? 'is-invalid' : '' %>" id="gb-content" name="content" rows="4" maxlength="1000" required><%= values.content %></textarea>
  <% if (errors.content) { %><div class="invalid-feedback"><%= errors.content %></div><% } %>
</div>
<div class="form-check">
  <input class="form-check-input" type="checkbox" id="gb-secret" name="isSecret" value="1" <%= values.isSecret ? 'checked' : '' %>>
  <label class="form-check-label" for="gb-secret">관리자만 보기</label>
</div>
```

`views/guestbook/index.ejs`: head + site-header, `<main class="container py-4 coffee-guestbook">`, 제목, `formError` alert, 작성 폼(`method="post" action="/guestbook"`, fields partial + PIN `type="password" inputmode="numeric" pattern="[0-9]{4}" maxlength="4" autocomplete="off"` + 오류 표시, 저장 버튼), 목록(글마다 카드: 이름, 비밀글 배지(관리자에게만), 작성일, `(수정됨)`, 본문 `<%= e.content %>`에 `coffee-prewrap` 클래스 또는 `🔒 비밀글입니다`, 푸터에 수정 링크 `/guestbook/<id>/edit` 와 관리자용 삭제 폼 `POST /admin/guestbook/<id>/delete`), 글이 없으면 안내 문구, 페이지네이션(이전/다음 링크 `?page=N`), foot.

`views/partials/site-header.ejs`: 소개 문구 `<span ...>` 뒤, 관리 링크 앞에 `<a class="btn btn-sm btn-outline-secondary me-2" href="/guestbook"><i class="bi bi-journal-text"></i> 방명록</a>` 추가.

`public/css/app.css`: `.coffee-prewrap { white-space: pre-wrap; overflow-wrap: anywhere; }` 와 `.coffee-guestbook { max-width: 760px; }`.

- [ ] **Step 4: 통과 확인** — Run: `pnpm vitest run test/guestbook.test.ts && pnpm typecheck` → PASS
- [ ] **Step 5: 커밋**

```bash
git add src views public test
git commit -m "feat: 방명록 목록·작성 화면 (비밀글 서버 측 숨김, 작성 횟수 제한)"
```

---

### Task 6: PIN 수정 흐름

**Files:** Modify `src/routes/guestbook.ts`; Create `views/guestbook/pin.ejs`, `views/guestbook/edit.ejs`; Test `test/guestbook.test.ts`

**Interfaces:**
- Consumes: `guestbook.get/getPinHash/update`, `verifyPin`, `isValidPin`, `pinGuard`, `parseId`, `HttpError`
- Produces: 라우트 `GET /guestbook/:id/edit`, `POST /guestbook/:id/edit`, `POST /guestbook/:id`

- [ ] **Step 1: 실패하는 테스트** — `test/guestbook.test.ts`의 최상위 `describeDb` 안에 추가

```ts
  describe('수정', () => {
    const SECRET = '아무도모르는비밀내용'
    async function createEntry(extra: Record<string, string> = {}, ip = IP): Promise<number> {
      await write(entry(extra), ip).expect(303)
      const { rows } = await pool.query('SELECT max(id)::int AS id FROM guestbook_entries')
      return rows[0].id
    }
    const editPost = (id: number, fields: Record<string, string>, ip = IP) =>
      request(app).post(`/guestbook/${id}/edit`).set('X-Forwarded-For', ip).type('form').send(fields)
    const update = (id: number, fields: Record<string, string>, ip = IP) =>
      request(app).post(`/guestbook/${id}`).set('X-Forwarded-For', ip).set('User-Agent', 'Editor/2').type('form').send(fields)

    it('GET은 PIN 입력 폼만 보여주고 비밀글 본문은 없다', async () => {
      const id = await createEntry({ content: SECRET, isSecret: '1' })
      const res = await request(app).get(`/guestbook/${id}/edit`)
      expect(res.status).toBe(200)
      expect(res.text).toContain('name="pin"')
      expect(res.text).not.toContain(SECRET)
      expect(res.text).not.toContain('name="content"')
    })

    it('PIN이 틀리면 403이고 본문이 없다', async () => {
      const id = await createEntry({ content: SECRET, isSecret: '1' })
      const res = await editPost(id, { pin: '9999' }).expect(403)
      expect(res.text).toContain('비밀번호가 올바르지 않습니다')
      expect(res.text).not.toContain(SECRET)
      await update(id, { pin: '9999', authorName: '해커', content: '변조', isSecret: '' }).expect(403)
      const { rows } = await pool.query('SELECT author_name FROM guestbook_entries WHERE id = $1', [id])
      expect(rows[0].author_name).toBe('민수')
      expect((await pool.query('SELECT 1 FROM guestbook_entry_revisions')).rows).toHaveLength(0)
    })

    it('PIN이 맞으면 기존 값이 채워진 폼을 보여주고 pin은 hidden', async () => {
      const id = await createEntry({ content: SECRET, isSecret: '1', pin: '0042' })
      const res = await editPost(id, { pin: '0042' }).expect(200)
      expect(res.text).toContain(SECRET)
      expect(res.text).toContain('value="민수"')
      expect(res.text).toMatch(/type="hidden" name="pin" value="0042"/)
      expect(res.text).toContain('checked')
    })

    it('앞자리 0 PIN으로 수정되고 수정 전 값이 revision에 남는다', async () => {
      const id = await createEntry({ pin: '0123' })
      const res = await update(id, { pin: '0123', authorName: '새이름', content: '새내용', isSecret: '1' }).expect(303)
      expect(res.headers.location).toBe('/guestbook')
      const { rows } = await pool.query('SELECT author_name, content, is_secret FROM guestbook_entries WHERE id = $1', [id])
      expect(rows[0]).toEqual({ author_name: '새이름', content: '새내용', is_secret: true })
      const revisions = await pool.query('SELECT author_name, content, is_secret, ip, user_agent FROM guestbook_entry_revisions')
      expect(revisions.rows).toEqual([{ author_name: '민수', content: '안녕하세요', is_secret: false, ip: IP, user_agent: 'Editor/2' }])
      const list = await adminAgent().then((a) => a.get('/guestbook'))
      expect(list.text).toContain('(수정됨)')
      expect(list.text).toContain('새내용')
    })

    it('수정 폼 검증 오류는 400, 입력값 유지, 변경 없음', async () => {
      const id = await createEntry()
      const res = await update(id, { pin: '0123', authorName: '새이름', content: '', isSecret: '' }).expect(400)
      expect(res.text).toContain('value="새이름"')
      expect(res.text).toContain('내용을(를) 입력하세요')
      const { rows } = await pool.query('SELECT content FROM guestbook_entries WHERE id = $1', [id])
      expect(rows[0].content).toBe('안녕하세요')
    })

    it('PIN 5회 실패면 10분 차단 (맞는 PIN도 429), 다른 글·다른 IP는 영향 없음', async () => {
      const id = await createEntry({}, '203.0.113.1')
      const other = await createEntry({}, '203.0.113.2')
      for (let i = 0; i < 5; i++) await editPost(id, { pin: '9999' }, '203.0.113.50').expect(403)
      const blocked = await editPost(id, { pin: '0123' }, '203.0.113.50').expect(429)
      expect(blocked.headers['retry-after']).toBeTruthy()
      await update(id, { pin: '0123', authorName: 'a', content: 'b' }, '203.0.113.50').expect(429)
      await editPost(other, { pin: '0123' }, '203.0.113.50').expect(200)
      await editPost(id, { pin: '0123' }, '203.0.113.51').expect(200)
    })

    it('PIN 성공하면 실패 기록이 초기화된다', async () => {
      const id = await createEntry()
      for (let i = 0; i < 4; i++) await editPost(id, { pin: '9999' }).expect(403)
      await editPost(id, { pin: '0123' }).expect(200)
      for (let i = 0; i < 4; i++) await editPost(id, { pin: '9999' }).expect(403)
    })

    it('삭제된 글은 모든 수정 경로에서 404', async () => {
      const id = await createEntry()
      await pool.query('UPDATE guestbook_entries SET deleted_at = now()')
      await request(app).get(`/guestbook/${id}/edit`).expect(404)
      await editPost(id, { pin: '0123' }).expect(404)
      await update(id, { pin: '0123', authorName: 'a', content: 'b' }).expect(404)
      await request(app).get('/guestbook/abc/edit').expect(404)
    })

    it('다른 사이트에서 보낸 수정 POST는 403', async () => {
      const id = await createEntry()
      await request(app).post(`/guestbook/${id}/edit`).set('Origin', 'https://evil.example').type('form').send({ pin: '0123' }).expect(403)
    })
  })
```

- [ ] **Step 2: 실패 확인** — Run: `pnpm vitest run test/guestbook.test.ts` → FAIL (404 등)
- [ ] **Step 3: 구현**

`src/routes/guestbook.ts` 상단 import에 `parseId`, `HttpError`, `verifyPin`을 추가하고, `return router` 앞에 다음을 넣는다.

```ts
  const entryNotFound = () => new HttpError(404, '글을 찾을 수 없습니다')

  function renderPin(res: Response, id: number, status: number, error: string | null): void {
    res.status(status).render('guestbook/pin', { title: '방명록 글 수정', id, error })
  }

  /** 요청의 PIN을 확인한다. 통과하면 PIN을, 아니면 응답을 이미 보냈으므로 null을 돌려준다 */
  async function authorize(req: Request, res: Response, id: number): Promise<string | null> {
    const pinHash = await guestbook.getPinHash(id)
    if (pinHash === null) throw entryNotFound()
    const ip = req.ip ?? ''
    const state = pinGuard.check(id, ip)
    if (state.blocked) {
      const minutes = Math.ceil(state.retryAfterMs / 60_000)
      res.set('Retry-After', String(Math.ceil(state.retryAfterMs / 1000)))
      renderPin(res, id, 429, `비밀번호를 너무 많이 틀렸습니다. ${minutes}분 후 다시 시도하세요.`)
      return null
    }
    const pin: unknown = req.body?.pin
    if (!isValidPin(pin) || !(await verifyPin(pin, pinHash))) {
      pinGuard.recordFailure(id, ip)
      renderPin(res, id, 403, '비밀번호가 올바르지 않습니다.')
      return null
    }
    pinGuard.recordSuccess(id, ip)
    return pin
  }

  router.get('/guestbook/:id/edit', async (req, res) => {
    const id = parseId(req.params.id)
    if (!(await guestbook.get(id))) throw entryNotFound()
    renderPin(res, id, 200, null)
  })

  router.post('/guestbook/:id/edit', async (req, res) => {
    const id = parseId(req.params.id)
    const pin = await authorize(req, res, id)
    if (pin === null) return
    const entry = await guestbook.get(id)
    if (!entry) throw entryNotFound()
    res.render('guestbook/edit', {
      title: '방명록 글 수정',
      id,
      pin,
      values: { authorName: entry.authorName, content: entry.content, isSecret: entry.isSecret },
      errors: {},
    })
  })

  router.post('/guestbook/:id', async (req, res) => {
    const id = parseId(req.params.id)
    const pin = await authorize(req, res, id)
    if (pin === null) return
    const { data, values, errors } = parseEntryFields(req.body)
    if (Object.keys(errors).length > 0) {
      res.status(400).render('guestbook/edit', { title: '방명록 글 수정', id, pin, values, errors })
      return
    }
    if (!(await guestbook.update(id, data, requestMeta(req)))) throw entryNotFound()
    res.redirect(303, '/guestbook')
  })
```

`views/guestbook/pin.ejs`: head + site-header, 카드 안에 제목 "글 수정", `error` alert, `<form method="post" action="/guestbook/<%= id %>/edit">` + PIN 입력(`name="pin"`, 숫자 4자리, autofocus) + "확인" 버튼, `/guestbook` 돌아가기 링크.

`views/guestbook/edit.ejs`: 수정 폼 `<form method="post" action="/guestbook/<%= id %>">`, `<input type="hidden" name="pin" value="<%= pin %>">`, `guestbook-fields` partial(`{ values, errors }`), "저장" 버튼과 취소 링크.

- [ ] **Step 4: 통과 확인** — Run: `pnpm vitest run test/guestbook.test.ts && pnpm typecheck` → PASS
- [ ] **Step 5: 커밋**

```bash
git add src views test
git commit -m "feat: 방명록 PIN 수정 흐름과 PIN 실패 제한"
```

---

### Task 7: 관리자 삭제와 비밀글 열람

**Files:** Modify `src/routes/admin.ts`; Test `test/guestbook.test.ts`

**Interfaces:**
- Consumes: `GuestbookRepo.remove`
- Produces: `AdminDeps`에 `guestbook: GuestbookRepo` 추가, `POST /admin/guestbook/:id/delete`

- [ ] **Step 1: 실패하는 테스트** — `test/guestbook.test.ts`의 최상위 `describeDb` 안에 추가

```ts
  describe('비밀글과 관리자 삭제', () => {
    const SECRET = '관리자만읽는내용'

    it('비밀글 본문은 비관리자 응답에 없고 관리자에게는 있다', async () => {
      await write(entry({ authorName: '비밀이', content: SECRET, isSecret: '1' })).expect(303)
      const anonymous = await request(app).get('/guestbook')
      expect(anonymous.text).toContain('🔒 비밀글입니다')
      expect(anonymous.text).toContain('비밀이')
      expect(anonymous.text).not.toContain(SECRET)
      const admin = await adminAgent()
      expect((await admin.get('/guestbook')).text).toContain(SECRET)
    })

    it('POST 직후 응답(검증 오류 재렌더 포함)에도 다른 사람의 비밀글 본문이 없다', async () => {
      await write(entry({ content: SECRET, isSecret: '1' })).expect(303)
      const res = await write(entry({ content: '', pin: '1' }), '203.0.113.99').expect(400)
      expect(res.text).not.toContain(SECRET)
    })

    it('관리자만 삭제할 수 있고, 삭제 후 목록에서 사라지지만 DB 행은 남는다', async () => {
      await write(entry({ authorName: '지울글' })).expect(303)
      const { rows } = await pool.query('SELECT id FROM guestbook_entries')
      const id = rows[0].id
      const denied = await request(app).post(`/admin/guestbook/${id}/delete`)
      expect(denied.status).toBe(303)
      expect(denied.headers.location).toBe('/admin/login')
      expect((await request(app).get('/guestbook')).text).toContain('지울글')

      const admin = await adminAgent()
      expect((await admin.get('/guestbook')).text).toContain(`/admin/guestbook/${id}/delete`)
      expect((await request(app).get('/guestbook')).text).not.toContain('/admin/guestbook/')
      const res = await admin.post(`/admin/guestbook/${id}/delete`).expect(303)
      expect(res.headers.location).toBe('/guestbook')
      expect((await request(app).get('/guestbook')).text).not.toContain('지울글')
      const after = await pool.query('SELECT deleted_at FROM guestbook_entries WHERE id = $1', [id])
      expect(after.rows).toHaveLength(1)
      expect(after.rows[0].deleted_at).not.toBeNull()
      await admin.post(`/admin/guestbook/${id}/delete`).expect(404)
      await admin.post('/admin/guestbook/9999/delete').expect(404)
    })

    it('삭제 요청도 sameOriginOnly', async () => {
      const admin = await adminAgent()
      await admin.post('/admin/guestbook/1/delete').set('Origin', 'https://evil.example').expect(403)
    })
  })
```

- [ ] **Step 2: 실패 확인** — Run: `pnpm vitest run test/guestbook.test.ts` → FAIL (삭제 라우트 없음, 삭제 버튼은 Task 5 뷰에 이미 있음)
- [ ] **Step 3: 구현** — `src/routes/admin.ts`: `import type { GuestbookRepo } from '../guestbook.js'`, `AdminDeps`에 `guestbook: GuestbookRepo`, 함수 인자에 `guestbook` 추가, `router.use(requireAdmin)` 뒤 (`router.get('/', ...)` 다음)에:

```ts
  router.post('/guestbook/:id/delete', async (req, res) => {
    if (!(await guestbook.remove(parseId(req.params.id)))) throw new HttpError(404, '글을 찾을 수 없습니다')
    res.redirect(303, '/guestbook')
  })
```

`src/app.ts`: `adminRouter({ config, repos, photos, loginGuard, guestbook })`. (`guestbook` 변수는 Task 5에서 `adminRouter` 호출보다 위에서 만들어 두어야 하므로 `const guestbook = createGuestbookRepo(pool)`를 `repos` 선언 옆에 둔다.)

- [ ] **Step 4: 통과 확인** — Run: `pnpm vitest run test/guestbook.test.ts` → PASS
- [ ] **Step 5: 전체 검증** — Run: `pnpm typecheck && pnpm test` → 전부 PASS
- [ ] **Step 6: 커밋**

```bash
git add src test
git commit -m "feat: 방명록 관리자 소프트 삭제"
```

---

## Self-Review

- 화면/목록/페이지/비밀글/수정됨/삭제 버튼 → Task 5, 7. 수정 3 라우트 + 트랜잭션 revision → Task 4, 6. 삭제 → Task 7. DB/PIN 해시/ip·UA → Task 1, 4, 5. 작성 한도(3/24h, 삭제 포함, advisory lock, 동시성) → Task 4(저장소 테스트)·5(HTTP). PIN 실패 제한(주입) → Task 2, 6. `sameOriginOnly` → Task 5, 6, 7. 테스트 목록 전 항목 대응 확인.
- 타입 일관성: `RequestMeta`, `EntryInput`, `EntryRow`, `GuestbookRepo`(create/list/get/getPinHash/update/remove), `PinGuard`(check/recordFailure/recordSuccess)를 모든 Task에서 같은 이름으로 사용.
