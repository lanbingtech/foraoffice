import type { Node as PmNode } from '@tiptap/pm/model'
import { NodeSelection, type Transaction } from '@tiptap/pm/state'
import { selectBoxAt } from './selected-box'
import type { TextboxDisplay } from '@genoffice/docx-engine'
import {
  DRAWING_EMU_PER_PX,
  DRAWING_GROUP_TRANSLATIONS,
  type DrawingOrigin,
  drawingOrdinals,
} from './drawing-group'

export function drawingSlice(doc: PmNode, pos: number, indices?: number[]) {
  const node = doc.nodeAt(pos)
  if (!node) return
  if (!indices) return node.type.name === 'docInlineImage' ? node : undefined
  const $pos = doc.resolve(pos)
  const origin = node.attrs.drawingOrigin as DrawingOrigin | null
  const block = origin?.block ?? ($pos.depth ? $pos.node(1).attrs.docxIndex : node.attrs.docxIndex)
  if (block == null) return
  let cell = origin?.cell
  if (!origin && node.type.name === 'docCellBoxes') {
    const at = $pos.parent.attrs.sourceCell
    if (!at || node.attrs.anchor == null) return
    cell = { row: at.row, cell: at.cell, paragraph: node.attrs.anchor }
  }
  const all = node.attrs.textboxes as TextboxDisplay[]
  const slots = drawingOrdinals(all.length, node.attrs.removedBoxes ?? [])
  const ids = origin?.slots ?? node.attrs.sourceOrdinals ?? slots.map((_, i) => i)
  const members = indices.map((i) => all[i])
  const binding: DrawingOrigin = { block, cell, slots: indices.map((i) => ids[slots[i]]) }
  return node.type.schema.nodes.docProtected.create({
    drawingOrigin: binding,
    textboxes: members,
    label: 'Drawing',
    blockType: 'passthrough',
  })
}

/** Inline pictures live at the text insertion position. Floating drawings
 * are siblings immediately before the paragraph that owns the native anchor. */
export function insertDrawingAt(
  tr: Transaction,
  pos: number,
  objects: PmNode,
  group: boolean,
  point = { x: 0, y: 0 },
) {
  const $at = tr.doc.resolve(pos)
  const parent = $at.parent
  if (!parent.inlineContent || $at.depth === 0) return false
  if (objects.type.name === 'docInlineImage') {
    const image = objects.type.create(
      {
        ...objects.attrs,
        drawingIndex:
          $at.depth === 4 || parent.type.name === 'docDrawingParagraph' ? 'inserted' : null,
        bodyPicture: true,
      },
      null,
      objects.marks,
    )
    if (!parent.canReplaceWith($at.index(), $at.index(), image.type)) return false
    tr.insert(pos, image)
    tr.setSelection(NodeSelection.create(tr.doc, pos))
    return true
  }
  const start = $at.before()
  const owner = $at.node(-1)
  const cell = owner.type.spec.tableRole === 'cell' || owner.type.spec.tableRole === 'header_cell'
  if (!cell && $at.depth !== 1) return false
  const overlay = tr.doc.type.schema.nodes[cell ? 'docCellBoxes' : 'docProtected']
  if (!owner.canReplaceWith($at.index(-1), $at.index(-1), overlay)) return false
  const boxes = objects.attrs.textboxes as TextboxDisplay[]
  const first = boxes[0]?.drawingSource
  if (!first) return false
  // Keep the group coordinate system. Rebase its parent exactly once, so
  // offsets within a group remain the same at every zoom and after reopening.
  const left = Math.min(...boxes.map((b) => b.offsetXEmu ?? 0))
  const top = Math.min(...boxes.map((b) => b.offsetYEmu ?? 0))
  const dx = Math.round(point.x * DRAWING_EMU_PER_PX) - left
  const dy = Math.round(point.y * DRAWING_EMU_PER_PX) - top
  const textboxes = boxes.map((b) => ({
    ...b,
    floating: true,
    pagePinned: false,
    pageRelV: false,
    pageRelX: false,
    outsideCell: false,
    inlineExtentPx: undefined,
    bandTopPx: undefined,
    bandBottomPx: undefined,
    ...(!first.group && {
      offsetXEmu: (b.offsetXEmu ?? 0) + dx,
      offsetYEmu: (b.offsetYEmu ?? 0) + dy,
    }),
  }))
  const moves = first.group ? { [first.drawingIndex]: { dxEmu: dx, dyEmu: dy } } : null
  tr.insert(
    start,
    overlay.create({ ...objects.attrs, textboxes, [DRAWING_GROUP_TRANSLATIONS]: moves }),
  )
  selectBoxAt(tr, start, 0, group)
  return true
}
