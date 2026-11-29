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
