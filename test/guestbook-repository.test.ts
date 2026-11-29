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
    expect(first.entries[0]!.authorName).toBe(`이름${GUESTBOOK_PAGE_SIZE + 5}`)
  })

  it('작성 한도: 3개까지 성공, 4번째는 limit', async () => {
    for (let i = 1; i <= GUESTBOOK_DAILY_LIMIT; i++) expect((await repo.create(input(i), 'h', meta())).ok).toBe(true)
    expect(await repo.create(input(4), 'h', meta())).toEqual({ ok: false, reason: 'limit' })
    expect((await repo.create(input(5), 'h', meta('203.0.113.2'))).ok).toBe(true)
  })

  it('isLimited: 한도에 이른 클라이언트만 true (삭제된 글 포함)', async () => {
    expect(await repo.isLimited('203.0.113.1')).toBe(false)
    for (let i = 1; i <= GUESTBOOK_DAILY_LIMIT; i++) await repo.create(input(i), 'h', meta())
    expect(await repo.isLimited('203.0.113.1')).toBe(true)
    expect(await repo.isLimited('203.0.113.2')).toBe(false)
  })

  it('24시간이 지난 글은 개수에서 빠진다', async () => {
    await pool.query(
      `INSERT INTO guestbook_entries (author_name, content, pin_hash, ip, user_agent, client_key, created_at)
       SELECT 'old', 'old', 'h', '203.0.113.1', 'UA', '203.0.113.1', now() - interval '25 hours' FROM generate_series(1, 3)`,
    )
    expect((await repo.create(input(1), 'h', meta())).ok).toBe(true)
    // 같은 글들이 23시간 전이었다면 한도에 걸린다
    await pool.query(`UPDATE guestbook_entries SET created_at = now() - interval '23 hours' WHERE author_name = 'old'`)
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

  it('수정 중 UPDATE가 실패하면 revision도 남지 않는다 (원자성)', async () => {
    const created = await repo.create(input(1), 'h', meta())
    if (!created.ok) throw new Error('작성 실패')
    // NUL 문자는 PostgreSQL text에 넣을 수 없어, revision INSERT 뒤의 UPDATE가 실패한다
    await expect(repo.update(created.id, { authorName: 'a', content: 'x\u0000y', isSecret: false }, meta())).rejects.toThrow()
    expect((await pool.query('SELECT 1 FROM guestbook_entry_revisions')).rows).toHaveLength(0)
    expect(await repo.get(created.id)).toMatchObject({ authorName: '이름1', content: '내용1', edited: false })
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
