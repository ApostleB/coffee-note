import express from 'express'
import request from 'supertest'
import { describe, expect, it } from 'vitest'
import { createPinGuard } from '../src/guestbook-guard.js'
import type { GuestbookRepo } from '../src/guestbook.js'
import { guestbookRouter } from '../src/routes/guestbook.js'

// req.ip를 알 수 없는 요청이 빈 문자열 하나로 묶이지 않고 거부되는지 본다 (DB는 쓰지 않는다)
describe('방명록: req.ip가 없는 요청', () => {
  function appWithoutIp() {
    const app = express()
    app.use(express.urlencoded({ extended: false }))
    app.use((req, _res, next) => {
      Object.defineProperty(req, 'ip', { value: undefined })
      next()
    })
    const guestbook = new Proxy({}, { get: () => () => Promise.reject(new Error('저장소에 닿으면 안 된다')) }) as GuestbookRepo
    app.use(guestbookRouter({ guestbook, pinGuard: createPinGuard(), pepper: 's'.repeat(32) }))
    app.use((err: { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(err.status ?? 500).end()
    })
    return app
  }

  it('작성·수정·PIN 확인을 모두 400으로 거부한다', async () => {
    const app = appWithoutIp()
    await request(app).get('/guestbook').expect(400)
    await request(app).post('/guestbook').type('form').send({ authorName: 'a', content: 'b', pin: '0123' }).expect(400)
    await request(app).post('/guestbook/1/edit').type('form').send({ pin: '0123' }).expect(400)
    await request(app).post('/guestbook/1').type('form').send({ pin: '0123' }).expect(400)
  })
})
