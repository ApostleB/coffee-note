import { describe, expect, it } from 'vitest'
import { parseEntryFields } from '../src/guestbook-input.js'
import { formatKst, toEntryView } from '../src/guestbook-view.js'

describe('parseEntryFields', () => {
  it('trim 하고 CRLF를 LF로 맞춘다', () => {
    const { data, errors } = parseEntryFields({ authorName: '  민수 ', content: ' 안녕\r\n하세요 ', isSecret: '1' })
    expect(errors).toEqual({})
    expect(data).toEqual({ authorName: '민수', content: '안녕\n하세요', isSecret: true })
  })

  it('단독 CR도 LF로 맞춘다', () => {
    expect(parseEntryFields({ authorName: 'a', content: '1\r2\r\n3\n4' }).data.content).toBe('1\n2\n3\n4')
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
  const row = {
    id: 1,
    authorName: '민수',
    content: '비밀 내용',
    isSecret: true,
    createdAt: new Date('2026-11-29T15:30:00Z'),
    edited: true,
  }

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
