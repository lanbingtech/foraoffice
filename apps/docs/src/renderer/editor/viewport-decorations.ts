import { Decoration } from '@tiptap/pm/view'
import type { EditingViewport, ViewportModelBlock } from './viewport-editing'

export type ViewportDecorations = readonly {
  from: number
  to: number
  through: number
  attrs: Record<string, string>
  inline: boolean
}[]

export function projectViewportDecorations(
  decorations: ViewportDecorations,
  editing: EditingViewport,
  blocks: readonly ViewportModelBlock[],
): Decoration[] {
  const result: Decoration[] = []
  if (decorations.length === 0) return result
  const clipped = new Map<number, { to: number; localFrom: number; localTo: number }>()
  editing.doc.forEach((node, localFrom, index) => {
    const block = blocks[index]
    const cell = block.tableCellText
    if (cell) {
      const paragraph = editing.source.nodeAt(cell.position)
      if (paragraph)
        clipped.set(cell.position, {
          to: cell.position + paragraph.nodeSize,
          localFrom,
          localTo: localFrom + node.nodeSize,
        })
    } else if (block.pictures)
      clipped.set(block.from, { to: block.to, localFrom, localTo: localFrom + node.nodeSize })
  })
  for (const span of decorations) {
    const from = editing.toLocal(span.from)
    const to = editing.toLocal(span.to)
    if (span.inline) {
      if (from !== undefined && to !== undefined && from < to)
        result.push(Decoration.inline(from, to, span.attrs))
      continue
    }
    if (from !== undefined && to !== undefined && from < to) {
      result.push(Decoration.node(from, to, span.attrs))
    } else {
      const paragraph = clipped.get(span.from)
      if (paragraph?.to === span.to)
        result.push(Decoration.node(paragraph.localFrom, paragraph.localTo, span.attrs))
    }
  }
  return result
}
