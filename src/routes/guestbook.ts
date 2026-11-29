import { Router, type Request, type Response } from 'express'
import { sameOriginOnly } from '../auth.js'
import { GUESTBOOK_DAILY_LIMIT, type GuestbookRepo, type RequestMeta } from '../guestbook.js'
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

export function guestbookRouter({ guestbook }: GuestbookDeps): Router {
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
    if (!isValidPin(pin) || Object.keys(errors).length > 0) {
      await renderIndex(res, { page: 1, status: 400, values, errors })
      return
    }
    const created = await guestbook.create(data, await hashPin(pin), requestMeta(req))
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
