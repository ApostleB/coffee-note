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
