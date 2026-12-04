import type { Node as PmNode } from '@tiptap/pm/model'
import type { EditorView } from '@tiptap/pm/view'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { columnResizingPluginKey } from '@tiptap/pm/tables'
import { displayedCanvasScale } from '../canvas-scale'
import { alignTableGapFills } from './pagination-gaps'
import { MIN_TABLE_COLUMN_PX, setTableGridAtCell, tableGridAtCell } from './table-sizing'

export const tableColumnDragKey = new PluginKey('docTableColumnDrag')

/**
 * Word's border drag: an inner border trades width between the two columns it
 * separates, so the table keeps its width; the last column's right border moves
 * the table edge, up to the section content width. `delta` is in model px.
 */
export function dragColumnBorder(
  start: readonly number[],
  col: number,
  delta: number,
  maxTotal: number,
  minimum = MIN_TABLE_COLUMN_PX,
): number[] {
  const widths = start.slice()
  if (col < 0 || col >= widths.length || !Number.isFinite(delta)) return widths
  if (col < widths.length - 1) {
    const pair = widths[col] + widths[col + 1]
    const minLeft = Math.min(minimum, widths[col])
    const minRight = Math.min(minimum, widths[col + 1])
    const left = Math.min(pair - minRight, Math.max(minLeft, widths[col] + delta))
    widths[col] = left
    widths[col + 1] = pair - left
    return widths
  }
  const total = widths.reduce((sum, width) => sum + width, 0)
  // a grid already wider than the page may shrink but never grow further
  const room = Math.max(0, maxTotal - total)
  const floor = Math.min(minimum, widths[col])
  widths[col] = Math.min(widths[col] + room, Math.max(floor, widths[col] + delta))
  return widths
}

/**
 * Word's corner drag: the whole grid scales with the pointer so columns keep
 * their proportions; the table never grows past the section content width.
 */
export function scaleTableGrid(
  start: readonly number[],
  delta: number,
  maxTotal: number,
  minimum = MIN_TABLE_COLUMN_PX,
): number[] {
  const total = start.reduce((sum, width) => sum + width, 0)
  if (!(total > 0) || !Number.isFinite(delta)) return start.slice()
  // uniform scaling stops once the narrowest column reaches the minimum
  const minFactor = Math.max(...start.map((width) => Math.min(minimum, width) / width))
  const target = Math.min(Math.max(maxTotal, total), Math.max(total * minFactor, total + delta))
  return start.map((width) => (width / total) * target)
}

function tableDomAt(view: EditorView, tableStart: number): HTMLTableElement | null {
  let dom: Node | null = view.domAtPos(tableStart).node
  while (dom && dom.nodeName !== 'TABLE') dom = dom.parentNode
  return dom as HTMLTableElement | null
}

export interface Preview {
  table: HTMLTableElement
  colgroup: HTMLElement
  /** inline styles to put back when the drag ends without a commit */
  tableStyle: string | null
  colStyles: (string | null)[]
  createdCols: HTMLElement[]
  alignPaper: (width: number) => void
  commitPaper: (table: Node | null | undefined) => void
}

export function startPreview(table: HTMLTableElement, columns: number): Preview | null {
  const colgroup = table.firstElementChild as HTMLElement | null
  if (!colgroup || colgroup.tagName !== 'COLGROUP') return null
  const createdCols: HTMLElement[] = []
  while (colgroup.children.length < columns) {
    const col = document.createElement('col')
    colgroup.appendChild(col)
    createdCols.push(col)
  }
  const cols = Array.from(colgroup.children) as HTMLElement[]
  const hasPaper = !!table.querySelector('.page-gap')
  const pm = table.closest<HTMLElement>('.ProseMirror')
  const scale = hasPaper ? displayedCanvasScale(table.closest('.doc-zoom')) : 1
  const startLeft = hasPaper ? table.getBoundingClientRect().left : 0
  let lastWidth: number | undefined
  return {
    table,
    colgroup,
    tableStyle: table.getAttribute('style'),
    colStyles: cols.map((col) => col.getAttribute('style')),
    createdCols,
    // Inner borders keep the table span fixed. Only a changing outer edge
    // can move the origin of all its rows, by the same amount.
    alignPaper: (width) => {
      if (!hasPaper || (lastWidth !== undefined && Math.abs(width - lastWidth) < 0.01)) return
      lastWidth = width
      const dx = (startLeft - table.getBoundingClientRect().left) / scale
      table.style.setProperty('--table-gap-dx', dx + 'px')
    },
    commitPaper: (committed) => {
      if (hasPaper && pm && committed instanceof HTMLTableElement) {
        committed.style.removeProperty('--table-gap-dx')
        alignTableGapFills(pm, scale, committed)
      }
    },
  }
}

/**
 * Paint a grid onto the table the way renderHTML will after the commit
 * (colgroup percentages of a fixed table width), so the preview is the result.
 */
export function paintPreview(preview: Preview, widths: number[], tableCssWidth: number): void {
  const total = widths.reduce((sum, width) => sum + width, 0)
  const { table, colgroup } = preview
  table.style.width = `${tableCssWidth}px`
  table.style.maxWidth = 'none'
  table.style.tableLayout = 'fixed'
  const cols = Array.from(colgroup.children) as HTMLElement[]
  widths.forEach((width, index) => {
    if (cols[index]) cols[index].style.width = `${((width / total) * 100).toFixed(4)}%`
  })
  preview.alignPaper(tableCssWidth)
}

export function restorePreview(preview: Preview): void {
  const { table, colgroup, tableStyle, colStyles, createdCols } = preview
  if (tableStyle === null) table.removeAttribute('style')
  else table.setAttribute('style', tableStyle)
  const cols = Array.from(colgroup.children) as HTMLElement[]
  cols.forEach((col, index) => {
    const style = colStyles[index]
    if (style === null || style === undefined) col.removeAttribute('style')
    else col.setAttribute('style', style)
  })
  for (const col of createdCols) col.remove()
}

/**
 * Starts a Word-style border drag when prosemirror-tables has a live resize
 * handle. Runs before the library's own mousedown so its single-column preview
 * (which let the whole table shrink or spill past the margin, genoffice#1156)
 * never starts; the library still owns hover detection and the handle widget.
 */
function startDrag(
  view: EditorView,
  event: MouseEvent,
  gridBorderPx: (table: PmNode) => number,
): boolean {
  if (!view.editable || event.button !== 0) return false
  const resize = columnResizingPluginKey.getState(view.state) as
    { activeHandle: number; dragging: unknown } | undefined
  if (!resize || resize.activeHandle < 0 || resize.dragging) return false
  const cellPos = resize.activeHandle
  const $cell = view.state.doc.resolve(cellPos)
  const tableStart = $cell.start(-1)
  const table = tableDomAt(view, tableStart)
  if (!table) return false
  const style = getComputedStyle(table)
  const maxWidth =
    Number.parseFloat(style.getPropertyValue('--doc-content-w')) ||
    Number.parseFloat(style.getPropertyValue('--section-content-w')) ||
    table.parentElement?.clientWidth ||
    624
  // A responsive or clamped grid can differ from the imported widths. Freeze
  // the displayed box in unzoomed CSS pixels, excluding the borders added by renderHTML.
  const cssWidth = style.width.endsWith('px') ? Number.parseFloat(style.width) : 0
  const grid = tableGridAtCell(
    view.state,
    cellPos,
    maxWidth,
    cssWidth - gridBorderPx($cell.node(-1)),
  )
  if (!grid) return false
  const started = startPreview(table, grid.widths.length)
  if (!started) return false
  const preview: Preview = started

  let start = grid.widths
  const startTotal = start.reduce((sum, width) => sum + width, 0)
  if (style.tableLayout === 'auto') {
    // AutoFit Contents can size the columns independently of the imported grid.
    const columns = Array.from(
      preview.colgroup.children,
      (col) => col.getBoundingClientRect().width,
    )
    if (columns.length === start.length && columns.every((width) => width > 0)) {
      const measured = columns.reduce((sum, width) => sum + width, 0)
      start = columns.map((width) => (width / measured) * startTotal)
    }
  }
  const rect = table.getBoundingClientRect()
  // screen px per model px: folds in the canvas zoom and any clamp of the
  // rendered width, so the border stays under the pointer at every zoom
  const screenPerModel = rect.width > 0 ? rect.width / startTotal : 1
  // CSS px per model px (CSS zoom leaves offsetWidth unscaled)
  const startCssWidth = cssWidth || table.offsetWidth || startTotal
  const rtl = style.direction === 'rtl'
  const startX = event.clientX
  const win = view.dom.ownerDocument.defaultView ?? window
  let current = start

  const widthsAt = (clientX: number): number[] => {
    const delta = ((clientX - startX) / screenPerModel) * (rtl ? -1 : 1)
    return dragColumnBorder(start, grid.col, delta, Math.max(maxWidth, startTotal))
  }
  const paint = (widths: number[]) => {
    const total = widths.reduce((sum, width) => sum + width, 0)
    paintPreview(preview, widths, startCssWidth + total - startTotal)
  }

  const cleanup = () => {
    win.removeEventListener('mousemove', move)
    win.removeEventListener('mouseup', finish, true)
    win.removeEventListener('keydown', cancel, true)
    view.dispatch(view.state.tr.setMeta(columnResizingPluginKey, { setDragging: null }))
  }
  function move(moveEvent: MouseEvent) {
    // the button came up outside the window
    if (moveEvent.buttons === 0) return finish(moveEvent)
    current = widthsAt(moveEvent.clientX)
    paint(current)
  }
  function finish(upEvent: MouseEvent) {
    current = widthsAt(upEvent.clientX)
    cleanup()
    const changed = current.some((width, index) => Math.abs(width - start[index]) > 0.01)
    // the commit re-renders the table from the model (same grid as the preview)
    if (!changed || !setTableGridAtCell(cellPos, current)(view.state, view.dispatch)) {
      restorePreview(preview)
    } else {
      preview.commitPaper(view.nodeDOM(tableStart - 1))
    }
  }
  function cancel(keyEvent: KeyboardEvent) {
    if (keyEvent.key !== 'Escape') return
    keyEvent.preventDefault()
    keyEvent.stopPropagation()
    cleanup()
    restorePreview(preview)
  }

  // freeze the handle on this border while dragging (prosemirror-tables stops
  // re-targeting hover and keeps the handle widget) — and the table in place
  view.dispatch(
    view.state.tr.setMeta(columnResizingPluginKey, {
      setDragging: { startX, startWidth: start[grid.col] },
    }),
  )
  paint(start)
  win.addEventListener('mousemove', move)
  // Finish this already-constrained drag before the editor's fallback mouseup
  // can queue another resize for prosemirror-tables' native handler.
  win.addEventListener('mouseup', finish, true)
  win.addEventListener('keydown', cancel, true)
  event.preventDefault()
  return true
}

export function tableColumnDrag(gridBorderPx: (table: PmNode) => number): Plugin {
  return new Plugin({
    key: tableColumnDragKey,
    props: {
      handleDOMEvents: {
        mousedown: (view, event) => startDrag(view, event, gridBorderPx),
      },
    },
  })
}
