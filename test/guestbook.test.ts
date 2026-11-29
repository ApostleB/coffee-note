import type { Express } from 'express'
import type { Pool } from 'pg'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app.js'
import { createPinGuard, type PinGuard } from '../src/guestbook-guard.js'
import { hashPin } from '../src/guestbook-pin.js'
import { createTestPool, describeDb, resetData } from './db.js'
import { TEST_PASSWORD, testConfig } from './helpers.js'

// 한도 초과 요청이 비싼 scrypt 계산을 하지 않는지 세기 위해 hashPin을 감싼다
vi.mock('../src/guestbook-pin.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/guestbook-pin.js')>()
  return { ...actual, hashPin: vi.fn(actual.hashPin) }
})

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
    it('빈 목록과 작성 폼, 탭 줄', async () => {
      const res = await request(app).get('/guestbook')
      expect(res.status).toBe(200)
      expect(res.headers['cache-control']).toBe('no-store')
      expect(res.text).toMatch(/<a class="nav-link active" href="\/guestbook" aria-current="page">방명록<\/a>/)
      expect(res.text).toContain('<a class="nav-link" href="/">원두 노트</a>')
      expect(res.text).toContain('<a class="nav-link" href="/?scope=cafe">카페 후기</a>')
      expect(res.text).not.toContain('data-scope-tab')
      expect(res.text).not.toContain('badge rounded-pill')
      expect(res.text).toContain('name="authorName"')
      expect(res.text).toContain('name="content"')
      expect(res.text).toContain('name="pin"')
      expect(res.text).toContain('관리자만 보기')
    })

    it('방명록 밖의 공개 페이지는 no-store가 아니다', async () => {
      const res = await request(app).get('/nope')
      expect(res.headers['cache-control']).not.toBe('no-store')
    })

    it('작성하면 303으로 목록에 돌아오고 최신순으로 보인다 (HTML 이스케이프, pre-wrap)', async () => {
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
      const responses = [posted, await request(app).get('/guestbook').set('User-Agent', UA), await admin.get('/guestbook')]
      for (const res of responses) {
        const everything = JSON.stringify(res.headers) + res.text
        expect(everything).not.toContain(IP)
        expect(everything).not.toContain('GuestbookSecretAgent')
      }
    })

    it('user_agent는 500자까지만 저장한다', async () => {
      await request(app)
        .post('/guestbook')
        .set('X-Forwarded-For', IP)
        .set('User-Agent', 'u'.repeat(900))
        .type('form')
        .send(entry())
        .expect(303)
      const { rows } = await pool.query('SELECT user_agent FROM guestbook_entries')
      expect(rows[0].user_agent).toHaveLength(500)
    })

    it('한도를 넘은 요청은 PIN 해시를 계산하기 전에 429가 된다', async () => {
      for (let i = 0; i < 3; i++) await write(entry()).expect(303)
      vi.mocked(hashPin).mockClear()
      await write(entry()).expect(429)
      expect(hashPin).not.toHaveBeenCalled()
      // 정상 작성은 해시를 한 번 계산한다
      await write(entry(), '203.0.113.201').expect(303)
      expect(hashPin).toHaveBeenCalledTimes(1)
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

    it('같은 IPv6 /56 안의 주소는 한 클라이언트로 묶어 한도를 센다', async () => {
      for (const ip of ['2001:db8:1:2::1', '2001:db8:1:2::2', '2001:db8:1:ff::3']) await write(entry(), ip).expect(303)
      await write(entry(), '2001:db8:1:80::9').expect(429)
      // 다른 /56은 별개
      await write(entry(), '2001:db8:1:100::1').expect(303)
      const { rows } = await pool.query('SELECT DISTINCT client_key FROM guestbook_entries ORDER BY client_key')
      expect(rows.map((r) => r.client_key)).toEqual(['2001:db8:1:0::/56', '2001:db8:1:100::/56'])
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
      request(app)
        .post(`/guestbook/${id}`)
        .set('X-Forwarded-For', ip)
        .set('User-Agent', 'Editor/2')
        .type('form')
        .send(fields)

    it('GET은 PIN 입력 폼만 보여주고 비밀글 본문은 없다', async () => {
      const id = await createEntry({ content: SECRET, isSecret: '1' })
      const res = await request(app).get(`/guestbook/${id}/edit`)
      expect(res.status).toBe(200)
      expect(res.text).toContain('name="pin"')
      expect(res.text).not.toContain(SECRET)
      expect(res.text).not.toContain('name="content"')
    })

    it('수정 흐름의 어떤 응답에도 ip·user_agent·pin_hash가 없다', async () => {
      const id = await createEntry({ content: SECRET, isSecret: '1' })
      const { rows } = await pool.query('SELECT pin_hash FROM guestbook_entries WHERE id = $1', [id])
      const pinHash: string = rows[0].pin_hash
      const withUa = (r: request.Test) => r.set('X-Forwarded-For', IP).set('User-Agent', UA)
      const responses = [
        await withUa(request(app).get(`/guestbook/${id}/edit`)),
        await withUa(request(app).post(`/guestbook/${id}/edit`).type('form').send({ pin: '9999' })),
        await withUa(request(app).post(`/guestbook/${id}/edit`).type('form').send({ pin: '0123' })),
        await withUa(request(app).post(`/guestbook/${id}`).type('form').send({ pin: '0123', authorName: '', content: '' })),
        await withUa(request(app).post(`/guestbook/${id}`).type('form').send({ pin: '0123', authorName: 'a', content: 'b' })),
        await withUa(request(app).get('/guestbook')),
      ]
      expect(responses.map((r) => r.status)).toEqual([200, 403, 200, 400, 303, 200])
      for (const res of responses) {
        const everything = JSON.stringify(res.headers) + res.text
        expect(everything).not.toContain(IP)
        expect(everything).not.toContain('GuestbookSecretAgent')
        expect(everything).not.toContain(pinHash)
        expect(everything).not.toContain('scrypt$')
      }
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
      const revisions = await pool.query(
        'SELECT author_name, content, is_secret, ip, user_agent FROM guestbook_entry_revisions',
      )
      expect(revisions.rows).toEqual([
        { author_name: '민수', content: '안녕하세요', is_secret: false, ip: IP, user_agent: 'Editor/2' },
      ])
      const list = await (await adminAgent()).get('/guestbook')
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

    it('수정 저장 요청의 PIN 실패도 같은 제한에 걸린다', async () => {
      const id = await createEntry()
      for (let i = 0; i < 5; i++) await update(id, { pin: '9999', authorName: 'a', content: 'b' }).expect(403)
      await editPost(id, { pin: '0123' }).expect(429)
    })

    it('틀린 PIN을 동시에 보내도 실제로 검증되는 요청은 5개까지이고, 끝난 뒤의 정답 PIN도 차단된다', async () => {
      const inner = createPinGuard()
      let admitted = 0
      const counting: PinGuard = {
        begin(entryId, ip) {
          const attempt = inner.begin(entryId, ip)
          if (!attempt.blocked) admitted += 1
          return attempt
        },
      }
      const racing = createApp({ config: testConfig(), pool, pinGuard: counting })
      const id = await createEntry()
      const attempts = Array.from({ length: 60 }, (_, i) =>
        request(racing)
          .post(`/guestbook/${id}/edit`)
          .set('X-Forwarded-For', '203.0.113.60')
          .type('form')
          // 도착 순서와 무관하게 결과가 정해지도록 동시 요청은 전부 오답으로 보낸다
          .send({ pin: String(1000 + i) }),
      )
      const statuses = (await Promise.all(attempts)).map((r) => r.status)
      expect(admitted).toBe(5)
      expect(statuses.filter((s) => s === 403)).toHaveLength(5)
      expect(statuses.filter((s) => s === 429)).toHaveLength(55)
      // 동시 요청이 모두 끝난 뒤에는 정답 PIN도 차단 시간 동안 통하지 않는다
      await request(racing)
        .post(`/guestbook/${id}/edit`)
        .set('X-Forwarded-For', '203.0.113.60')
        .type('form')
        .send({ pin: '0123' })
        .expect(429)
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
      await request(app)
        .post(`/guestbook/${id}/edit`)
        .set('Origin', 'https://evil.example')
        .type('form')
        .send({ pin: '0123' })
        .expect(403)
    })
  })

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

    it('다른 사람이 보낸 검증 오류 재렌더 응답에도 비밀글 본문이 없다', async () => {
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

    it('삭제해도 하루 작성 한도는 풀리지 않는다', async () => {
      for (let i = 0; i < 3; i++) await write(entry()).expect(303)
      const { rows } = await pool.query('SELECT min(id)::int AS id FROM guestbook_entries')
      const admin = await adminAgent()
      await admin.post(`/admin/guestbook/${rows[0].id}/delete`).expect(303)
      await write(entry()).expect(429)
    })

    it('동시에 4개를 보내면 정확히 3개만 성공한다', async () => {
      const results = await Promise.all([1, 2, 3, 4].map((n) => write(entry({ content: `동시${n}` }))))
      expect(results.map((r) => r.status).sort()).toEqual([303, 303, 303, 429])
    })
  })
})
