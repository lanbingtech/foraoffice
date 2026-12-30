import { Selection, type Transaction } from '@tiptap/pm/state'
import type { DrawingGroupTranslations, TextboxDisplay } from '@genoffice/docx-engine'

/** Body paragraphs and native table cells keep the anchored object tree. Only mixed paragraphs also own inline children. */
export function isDrawingCarrier(name: string | undefined) {
  return name === 'docProtected' || name === 'docDrawingParagraph' || name === 'docCellBoxes'
}

/** Expose whole-text replacement only when it cannot discard embedded objects or fields. */
export function editableBoxText(box: TextboxDisplay): string | undefined {
  if (
    box.readOnly ||
    box.picture ||
    box.txbxIndex === undefined ||
    !box.paras.length ||
    box.paras.some(
      (p) =>
        p.cells ||
        p.runs.some(
          (r) => r.image || r.math || r.ruby || r.noteRef || r.fieldResultGroup || r.link,
        ),
    )
  )
    return
  return box.paras.map((p) => p.runs.map((r) => r.text).join('')).join('\n')
}

export const DRAWING_GROUP_TRANSLATIONS = 'drawingGroupTranslations'
export const DRAWING_EMU_PER_PX = 9525

export function drawingGroupTranslations(attrs: Record<string, unknown>): DrawingGroupTranslations {
  return (attrs[DRAWING_GROUP_TRANSLATIONS] as DrawingGroupTranslations | null) ?? {}
}

/** Keep child geometry in its own space. Apply the parent translation only when laying it out. */
export function placedDrawingBoxes(
  boxes: TextboxDisplay[],
  attrs: Record<string, unknown>,
): TextboxDisplay[] {
  if (!attrs[DRAWING_GROUP_TRANSLATIONS]) return boxes
  const moves = drawingGroupTranslations(attrs)
  return boxes.map((box) => {
    const source = box.drawingSource
    const group = source?.group
    if (!group) return box
    const move = moves[source.drawingIndex]
    if (!move) return box
    const dy = move.dyEmu / DRAWING_EMU_PER_PX
    return {
      ...box,
      offsetXEmu: (box.offsetXEmu ?? 0) + move.dxEmu,
      offsetYEmu: (box.offsetYEmu ?? 0) + move.dyEmu,
      inlineExtentPx: group.inline ? undefined : box.inlineExtentPx,
      bandTopPx: box.bandTopPx === undefined ? undefined : box.bandTopPx + dy,
      bandBottomPx: box.bandBottomPx === undefined ? undefined : box.bandBottomPx + dy,
    }
  })
}

/** A top/bottom-wrapped group excludes text across its outer extent, including internal whitespace. */
export function drawingGroupBands(
  boxes: readonly TextboxDisplay[],
  attrs: Record<string, unknown>,
): Array<[number, number]> {
  const result: Array<[number, number]> = []
  const moves = drawingGroupTranslations(attrs)
  const seen = new Set<number>()
  for (const { drawingSource: source } of boxes) {
    const group = source?.group
    if (!group || seen.has(source.drawingIndex)) continue
    seen.add(source.drawingIndex)
    const move = moves[source.drawingIndex]
    const top = group.bandTopPx ?? (group.inline && move ? 0 : undefined)
    if (top === undefined) continue
    const y = Math.round(top + (move?.dyEmu ?? 0) / DRAWING_EMU_PER_PX)
    const bottom = y + group.heightPx
    if (bottom > 0) result.push([Math.max(0, y), bottom])
  }
  return result
}

/** Address the source paragraph, never a media relationship or the current
 * DOM. The original drawing may no longer be visible at the time of save. */
export interface DrawingOrigin {
  block: number
  cell?: { row: number; cell: number; paragraph: number }
  slots: number[]
}

/** A PM child index is live. Its OOXML occurrence is stable across sibling cuts. */
export function drawingOrdinals(count: number, removed: readonly number[] = []) {
  const deleted = new Set(removed)
  return Array.from({ length: count + removed.length }, (_, i) => i).filter((i) => !deleted.has(i))
}

export function removeDrawingObjects(tr: Transaction, pos: number, indices: readonly number[]) {
  const node = tr.doc.nodeAt(pos)
  const boxes = node?.attrs.textboxes as TextboxDisplay[] | undefined
  if (
    !node ||
    !isDrawingCarrier(node.type.name) ||
    !boxes ||
    !indices.length ||
    indices.some((i) => !boxes[i]?.drawingSource)
  )
    throw Error('Missing native drawing source')
  if (new Set(indices).size !== indices.length) throw Error('Duplicate native drawing occurrence')
  const removed: number[] = node.attrs.removedBoxes ?? []
  const ordinals = drawingOrdinals(boxes.length, removed)
  const keep = boxes.filter((_, i) => !indices.includes(i))
  tr.setNodeAttribute(
    pos,
    'removedBoxes',
    [...removed, ...indices.map((i) => ordinals[i])].sort((a, b) => a - b),
  )
  tr.setNodeAttribute(pos, 'textboxes', keep)
  const moves = drawingGroupTranslations(node.attrs)
  if (Object.keys(moves).length) {
    const next = Object.fromEntries(
      Object.entries(moves).filter(([id]) =>
        keep.some((b) => b.drawingSource?.drawingIndex === Number(id)),
      ),
    )
    if (Object.keys(next).length !== Object.keys(moves).length)
      tr.setNodeAttribute(pos, DRAWING_GROUP_TRANSLATIONS, Object.keys(next).length ? next : null)
  }
  // An object cut must leave the keyboard in the document, outside any
  // child story that will be replaced on paste.
  const after = tr.doc.resolve(pos + node.nodeSize)
  tr.setSelection(
    Selection.findFrom(after, 1, true) ??
      Selection.findFrom(tr.doc.resolve(pos), -1, true) ??
      Selection.near(after),
  )
  return tr
}

/** A real group shares the outer DrawingML occurrence, never just its paragraph. */
export function drawingMembers(
  boxes: readonly TextboxDisplay[],
  index: number,
  wholeGroup: boolean,
) {
  const source = boxes[index]?.drawingSource
  if (!wholeGroup) return [index]
  if (!source?.group) throw Error('The target has no editable group.')
  return boxes.flatMap((box, i) =>
    box.drawingSource?.drawingIndex === source.drawingIndex ? [i] : [],
  )
}
