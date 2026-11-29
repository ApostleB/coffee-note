import { Router, type Request, type Response } from 'express'
import { sameOriginOnly } from '../auth.js'
import { HttpError, parseId } from '../errors.js'
import { GUESTBOOK_DAILY_LIMIT, type GuestbookRepo, type RequestMeta } from '../guestbook.js'
import type { PinGuard } from '../guestbook-guard.js'
import { parseEntryFields, type EntryErrors, type EntryValues } from '../guestbook-input.js'
import { hashPin, isValidPin, verifyPin } from '../guestbook-pin.js'
import { toEntryView } from '../guestbook-view.js'
import { clientKey } from '../login-guard.js'

/** pepper: PIN 해시에 섞는 서버 비밀값 (config.sessionSecret) */
export type GuestbookDeps = { guestbook: GuestbookRepo; pinGuard: PinGuard; pepper: string }

const EMPTY_VALUES: EntryValues = { authorName: '', content: '', isSecret: false }

function requestMeta(req: Request): RequestMeta {
  // 아래 미들웨어가 req.ip 없는 요청을 이미 거부했다
  const ip = req.ip ?? ''
  return { ip, clientKey: clientKey(ip), userAgent: (req.get('user-agent') ?? '').slice(0, 500) }
}

/** 목록 페이지 번호. 숫자가 아니거나 1 미만이면 1 */
function pageOf(value: unknown): number {
  return typeof value === 'string' && /^[1-9]\d{0,5}$/.test(value) ? Number(value) : 1
}

export function guestbookRouter({ guestbook, pinGuard, pepper }: GuestbookDeps): Router {
  const router = Router()
  // 비밀글·PIN 화면이 중간 캐시에 남지 않게 한다
  router.use('/guestbook', (req, res, next) => {
    // 주소를 알 수 없는 요청이 빈 키 하나로 묶여 다른 사용자의 한도·차단을 소모하지 않게 거부한다
    if (!req.ip) throw new HttpError(400, '요청을 처리할 수 없습니다')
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
    if (!isValidPin(pin) || Object.keys(errors).length > 0) {
      await renderIndex(res, { page: 1, status: 400, values, errors })
      return
    }
    const meta = requestMeta(req)
    const limited = () =>
      renderIndex(res, {
        page: 1,
        status: 429,
        values,
        formError: `하루 작성 횟수(${GUESTBOOK_DAILY_LIMIT}회)를 초과했습니다. 내일 다시 남겨 주세요.`,
      })
    // 한도를 넘은 요청이 비싼 PIN 해시 계산을 하지 않도록 먼저 확인한다 (최종 판단은 create의 락 안에서)
    if (await guestbook.isLimited(meta.clientKey)) {
      await limited()
      return
    }
    const created = await guestbook.create(data, await hashPin(pin, pepper), meta)
    if (!created.ok) {
      await limited()
      return
    }
    res.redirect(303, '/guestbook')
  })

  const entryNotFound = () => new HttpError(404, '글을 찾을 수 없습니다')

  function renderPin(res: Response, id: number, status: number, error: string | null): void {
    res.status(status).render('guestbook/pin', { title: '방명록 글 수정', id, error })
  }

  /** 요청의 PIN을 확인한다. 통과하면 PIN을, 아니면 응답을 이미 보냈으므로 null을 돌려준다 */
  async function authorize(req: Request, res: Response, id: number): Promise<string | null> {
    const pinHash = await guestbook.getPinHash(id)
    if (pinHash === null) throw entryNotFound()
    // 검증(비동기)이 끝나기 전에 시도를 선점해, 동시 요청으로 실패 횟수 제한을 우회하지 못하게 한다
    const attempt = pinGuard.begin(id, req.ip!)
    if (attempt.blocked) {
      const minutes = Math.ceil(attempt.retryAfterMs / 60_000)
      res.set('Retry-After', String(Math.ceil(attempt.retryAfterMs / 1000)))
      renderPin(res, id, 429, `비밀번호를 너무 많이 틀렸습니다. ${minutes}분 후 다시 시도하세요.`)
      return null
    }
    const pin: unknown = req.body?.pin
    let valid: boolean
    try {
      valid = isValidPin(pin) && (await verifyPin(pin, pinHash, pepper))
    } catch (err) {
      // 검증 자체가 예외로 끝난 시도는 실패로 세지 않고 자리만 돌려준다
      attempt.release()
      throw err
    }
    if (!valid) {
      attempt.fail()
      renderPin(res, id, 403, '비밀번호가 올바르지 않습니다.')
      return null
    }
    attempt.succeed()
    return pin as string
  }

  // 비밀글이어도 PIN을 확인하기 전에는 본문을 보여주지 않는다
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

  return router
}
