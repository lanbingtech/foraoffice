import { AttrStep } from '@tiptap/pm/transform'
import type { Transaction } from '@tiptap/pm/state'

interface GridPaginator {
  paginate(table: HTMLTableElement): void
  finish(): void
}
const paginators = new WeakMap<HTMLElement, GridPaginator>()
const activeGrids = new WeakMap<HTMLElement, HTMLTableElement>()

export function registerTableGridPagination(
  editor: HTMLElement,
  paginator: GridPaginator,
): () => void {
  paginators.set(editor, paginator)
  return () => paginators.delete(editor)
}

export function activeTableGrid(editor: HTMLElement): HTMLTableElement | undefined {
  return activeGrids.get(editor)
}

/** A column preview changes the live grid without a document transaction.
 * Reuse the existing fragments while their vertical geometry is unchanged.
 * Inspect only the resized table, including the actual lines that straddle a
 * split. Horizontal movement alone is not a pagination invalidation. */
function fragmentGeometry(table: HTMLTableElement): number[] {
  const box = table.getBoundingClientRect()
  const geometry = [box.height]
  if (getComputedStyle(table).float !== 'none') geometry.push(box.width, table.offsetLeft)
  if (table.querySelector('.page-gap')) {
    // Two adjacent rows can trade a wrapped line without changing the total
    // height. The first row after a break may now fit on the preceding sheet.
    for (const row of table.rows) geometry.push(row.getBoundingClientRect().height)
  }
  for (const el of table.querySelectorAll(
    '.page-gap, .page-split-cell > :not(.ProseMirror-widget), .page-split-run',
  )) {
    for (const rect of el.getClientRects()) geometry.push(rect.top - box.top, rect.bottom - box.top)
  }
  // A word at a split may wrap onto the continuation line while the
  // paragraph keeps the same height. Check both ends of each text run.
  const range = table.ownerDocument.createRange()
  for (const block of table.querySelectorAll('.page-split-cell > :has(.page-split-run)')) {
    const text = table.ownerDocument.createTreeWalker(block, NodeFilter.SHOW_TEXT)
    for (let node = text.nextNode(); node; node = text.nextNode()) {
      const size = node.textContent?.length ?? 0
      if (!size) continue
      range.setStart(node, 0)
      range.setEnd(node, 1)
      geometry.push(range.getBoundingClientRect().top - box.top)
      range.setStart(node, size - 1)
      range.setEnd(node, size)
      geometry.push(range.getBoundingClientRect().top - box.top)
    }
  }
  return geometry
}

export function watchTableGrid(table: HTMLTableElement) {
  const root = table.closest<HTMLElement>('.ProseMirror')
  if (!root || !paginators.has(root)) return
  activeGrids.set(root, table)
  let previous = fragmentGeometry(table)
  const changed = () => {
    const paginator = paginators.get(root)
    if (!paginator || !root.contains(table)) return
    const next = fragmentGeometry(table)
    if (next.length === previous.length && next.every((v, i) => Math.abs(v - previous[i]) < 0.5))
      return
    paginator.paginate(table)
    previous = fragmentGeometry(table)
  }
  return {
    changed,
    bind(current: HTMLTableElement) {
      table = current
      activeGrids.set(root, table)
    },
    finish(notify = true) {
      if (activeGrids.get(root) === table) {
        activeGrids.delete(root)
        if (notify) paginators.get(root)?.finish()
      }
    },
  }
}

/** Drag commits, undo and redo all carry the grid attribute step. */
export function changesTableGrid(tr: Transaction): boolean {
  return tr.steps.some((step) => step instanceof AttrStep && step.attr === 'colWidthsPct')
}
