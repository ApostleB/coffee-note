export const NAME_MAX = 20
export const CONTENT_MAX = 1000

export type EntryInput = { authorName: string; content: string; isSecret: boolean }
export type EntryValues = EntryInput
export type EntryErrors = Partial<Record<'authorName' | 'content' | 'pin', string>>

const asText = (value: unknown) => (typeof value === 'string' ? value : '')
const normalize = (value: string) => value.replaceAll('\r\n', '\n').trim()

function checkText(raw: unknown, label: string, max: number): string | undefined {
  if (typeof raw !== 'string') return `${label}을(를) 입력하세요`
  // PostgreSQL text는 NUL 문자를 저장할 수 없다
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
