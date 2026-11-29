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
  create(
    input: EntryInput,
    pinHash: string,
    meta: RequestMeta,
  ): Promise<{ ok: true; id: number } | { ok: false; reason: 'limit' }>
  /** 같은 클라이언트가 이미 한도에 이르렀는지 (락 없이 미리 보는 값. 최종 판단은 create가 한다) */
  isLimited(clientKey: string): Promise<boolean>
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

const COUNT_RECENT_SQL = `SELECT count(*)::int AS n FROM guestbook_entries
  WHERE client_key = $1 AND created_at > now() - make_interval(hours => $2)`

export function createGuestbookRepo(pool: Pool): GuestbookRepo {
  return {
    async isLimited(clientKey) {
      const { rows } = await pool.query<{ n: number }>(COUNT_RECENT_SQL, [clientKey, GUESTBOOK_WINDOW_HOURS])
      return rows[0]!.n >= GUESTBOOK_DAILY_LIMIT
    },

    async create(input, pinHash, meta) {
      return withTransaction(pool, async (client) => {
        // 같은 클라이언트의 동시 작성을 직렬화해 한도를 넘지 못하게 한다 (트랜잭션이 끝나면 풀린다)
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [meta.clientKey])
        const { rows: counted } = await client.query<{ n: number }>(COUNT_RECENT_SQL, [
          meta.clientKey,
          GUESTBOOK_WINDOW_HOURS,
        ])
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
