import type { Transaction } from '@tiptap/pm/state'

/** mark types Word counts as direct character formatting when a paragraph style is applied */
const DIRECT_MARKS = ['bold', 'italic', 'underline', 'strike'] as const
const DIRECT_TEXT_STYLE_ATTRS = ['color', 'sizeHalfPoints', 'font', 'fontAscii'] as const

/**
 * Word's rule for direct character formatting under a new paragraph style: a
 * property covering more than half of the paragraph's text is dropped from the
 * whole paragraph (it was standing in for the style), a smaller run keeps it.
 */
export function shedMajorityDirectFormatting(tr: Transaction, pos: number): void {
  const node = tr.doc.nodeAt(pos)
  if (!node?.isTextblock) return
  const total = node.textContent.length
  if (total === 0) return
  const covered = new Map<string, number>()
  node.forEach((child) => {
    if (!child.isText) return
    const len = child.text!.length
    for (const m of child.marks) {
      if ((DIRECT_MARKS as readonly string[]).includes(m.type.name)) {
        covered.set(m.type.name, (covered.get(m.type.name) ?? 0) + len)
      } else if (m.type.name === 'docTextStyle') {
        for (const a of DIRECT_TEXT_STYLE_ATTRS) {
          if (m.attrs[a] != null) covered.set(`ts:${a}`, (covered.get(`ts:${a}`) ?? 0) + len)
        }
      }
    }
  })
  const shed = [...covered].filter(([, n]) => n * 2 > total).map(([k]) => k)
  if (shed.length === 0) return
  const start = pos + 1
  const end = pos + node.nodeSize - 1
  const schema = tr.doc.type.schema
  for (const k of shed) if (!k.startsWith('ts:')) tr.removeMark(start, end, schema.marks[k])
  const attrsToClear = shed.filter((k) => k.startsWith('ts:')).map((k) => k.slice(3))
  if (attrsToClear.length === 0) return
  const type = schema.marks.docTextStyle
  const jobs: Array<{ from: number; to: number; attrs: Record<string, unknown> | null }> = []
  node.forEach((child, offset) => {
    const m = child.marks.find((mm) => mm.type === type)
    if (!m || !attrsToClear.some((a) => m.attrs[a] != null)) return
    const attrs = { ...m.attrs }
    for (const a of attrsToClear) attrs[a] = null
    const keep = Object.values(attrs).some((v) => v != null && v !== false)
    jobs.push({
      from: start + offset,
      to: start + offset + child.nodeSize,
      attrs: keep ? attrs : null,
    })
  })
  for (const job of jobs) {
    tr.removeMark(job.from, job.to, type)
    if (job.attrs) tr.addMark(job.from, job.to, type.create(job.attrs))
  }
}

/** direct paragraph formatting dropped by Word's Ctrl+Q (the style's own values then show through) */
export const DIRECT_PARA_ATTRS: Record<string, unknown> = {
  align: null,
  lineSpacing: null,
  lineRule: null,
  lineRawTwips: null,
  indentLeft: null,
  indentRight: null,
  indentFirstLine: null,
  indentFirstLineChars: null,
  spaceBefore: null,
  spaceAfter: null,
  spaceBeforeAuto: null,
  spaceAfterAuto: null,
  contextualSpacing: null,
  keepNext: null,
  keepLines: null,
  widowControl: null,
  suppressLineNumbers: null,
  shadingFill: null,
  borders: null,
  borderLines: null,
  tabStops: null,
  dropCap: null,
  pageBreakBefore: false,
  pageBreakBeforeOwn: null,
}
