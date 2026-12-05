import type { Node as PmNode } from '@tiptap/pm/model'
import type { EditorView } from '@tiptap/pm/view'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { columnResizingPluginKey } from '@tiptap/pm/tables'
import { clearBorderHover, leadingCellAt } from './table-border-hover'
import { displayedCanvasScale } from '../canvas-scale'
import { alignTableGapFills } from './pagination-gaps'
import { watchTableGrid } from './table-grid-pagination'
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
  if (!widths.length || col < -1 || col >= widths.length || !Number.isFinite(delta)) return widths
  if (col >= 0 && col < widths.length - 1) {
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
  const edge = Math.max(0, col)
  const floor = Math.min(minimum, widths[edge])
  const requested = widths[edge] + (col < 0 ? -delta : delta)
  widths[edge] = Math.min(widths[edge] + room, Math.max(floor, requested))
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

/** Layout can replace a table NodeView without changing the document. The
 * gesture owns the preview grid and reapplies it to the current NodeView. */
const mountedPreviews = new WeakMap<EditorView, () => void>()

function bindGrid(table: HTMLTableElement, count: number) {
  const colgroup = table.firstElementChild
  if (!(colgroup instanceof HTMLTableColElement) || colgroup.tagName !== 'COLGROUP') return
  const originalColumns = Array.from(colgroup.children, (col) => col.getAttribute('style'))
  const originalStyle = table.getAttribute('style')
  for (let i = originalColumns.length; i < count; i++) {
    colgroup.appendChild(table.ownerDocument.createElement('col'))
  }
  return { table, colgroup, originalColumns, originalStyle }
}

export function startPreview(
  view: EditorView,
  pos: number,
  table: HTMLTableElement,
  count: number,
) {
  const initial = bindGrid(table, count)
  if (!initial) return
  let binding = initial
  const document = view.state.doc
  const layout = watchTableGrid(table)
  let grid:
    | {
        widths: number[]
        width: number
        margin?: { side: 'marginLeft' | 'marginRight'; px: number }
      }
    | undefined
  let lastWidth: number | undefined

  function writeGrid() {
    if (!grid) return
    const { widths, width, margin } = grid
    const { style } = binding.table
    if (margin) style[margin.side] = margin.px + 'px'
    style.width = width + 'px'
    style.maxWidth = 'none'
    style.tableLayout = 'fixed'
    const total = widths.reduce((sum, w) => sum + w, 0)
    widths.forEach((w, index) => {
      const col = binding.colgroup.children[index] as HTMLTableColElement
      col.style.width = ((w / total) * 100).toFixed(4) + '%'
    })
  }
  function align(current: HTMLTableElement) {
    if (view.dom.contains(current)) {
      alignTableGapFills(view.dom, displayedCanvasScale(current.closest('.doc-zoom')), current)
    }
  }
  function rebind() {
    if (view.state.doc !== document) return
    const current = view.nodeDOM(pos)
    if (!(current instanceof HTMLTableElement) || current === binding.table) return
    const next = bindGrid(current, count)
    if (!next) return
    binding = next
    layout?.bind(current)
    writeGrid()
    lastWidth = undefined
  }
  mountedPreviews.set(view, rebind)

  function end(notify = true) {
    if (mountedPreviews.get(view) === rebind) mountedPreviews.delete(view)
    layout?.finish(notify)
  }
  return {
    get colgroup() {
      return binding.colgroup
    },
    get table() {
      return binding.table
    },
    paint(
      widths: number[],
      width: number,
      margin?: { side: 'marginLeft' | 'marginRight'; px: number },
    ) {
      grid = { widths, width, margin }
      writeGrid()
      if (lastWidth !== width) align(binding.table)
      lastWidth = width
      layout?.changed()
    },
    dispose() {
      end(false)
    },
    restore() {
      if (mountedPreviews.get(view) === rebind) mountedPreviews.delete(view)
      const { table, colgroup, originalColumns, originalStyle } = binding
      if (originalStyle === null) table.removeAttribute('style')
      else table.setAttribute('style', originalStyle)
      Array.from(colgroup.children).forEach((col, index) => {
        if (index >= originalColumns.length) col.remove()
        else if (originalColumns[index] === null) col.removeAttribute('style')
        else col.setAttribute('style', originalColumns[index]!)
      })
      align(table)
      layout?.changed()
      end()
    },
    commitPaper(current: Node | null | undefined) {
      end()
      if (current instanceof HTMLTableElement) align(current)
    },
  }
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
  if (!resize || resize.dragging) return false
  const leading = leadingCellAt(view, event)
  const cellPos = leading ?? resize.activeHandle
  if (cellPos < 0) return false
  const initialDoc = view.state.doc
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
  const started = startPreview(view, tableStart - 1, table, grid.widths.length)
  if (!started) return false
  const preview = started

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
  const col = leading !== undefined ? -1 : grid.col
  const leadingDrag = col === -1
  const attrs = $cell.node(-1).attrs
  const startLeft = Number.parseFloat(style.marginLeft) || 0
  const startRight =
    attrs.tblFloat === 'right'
      ? Number.parseFloat(style.marginRight) || 0
      : maxWidth - startLeft - startCssWidth
  const startIndent = rtl ? startRight : startLeft
  const alignedOpposite = attrs.tblFloatSource
    ? rtl
      ? attrs.tblFloatXSpec === 'left'
      : attrs.tblFloatXSpec === 'right'
    : !rtl && attrs.tblAlign === 'right'
  const startX = event.clientX
  const win = view.dom.ownerDocument.defaultView ?? window
  let current = start

  const widthsAt = (clientX: number): number[] => {
    const delta = ((clientX - startX) / screenPerModel) * (rtl ? -1 : 1)
    const limit = leadingDrag
      ? startTotal + Math.max(0, startIndent)
      : Math.max(maxWidth, startTotal)
    return dragColumnBorder(start, col, delta, limit)
  }
  const paint = (widths: number[]) => {
    const total = widths.reduce((sum, width) => sum + width, 0)
    const margin = leadingDrag
      ? attrs.tblFloat === 'right'
        ? { side: 'marginRight' as const, px: rtl ? startRight + startTotal - total : startRight }
        : { side: 'marginLeft' as const, px: rtl ? startLeft : startLeft + startTotal - total }
      : undefined
    preview.paint(widths, startCssWidth + total - startTotal, margin)
  }

  const cleanup = (disarm = true) => {
    win.removeEventListener('mousemove', move)
    win.removeEventListener('mouseup', finish, true)
    win.removeEventListener('keydown', cancel, true)
    win.removeEventListener('blur', abort)
    win.removeEventListener('pointercancel', abort)
    endDrags.delete(view)
    if (disarm) clearBorderHover(view)
  }
  function move(moveEvent: MouseEvent) {
    if (!view.editable || view.state.doc !== initialDoc) return abort()
    // the button came up outside the window
    if (moveEvent.buttons === 0) return finish(moveEvent)
    current = widthsAt(moveEvent.clientX)
    paint(current)
  }
  function finish(upEvent: MouseEvent) {
    if (!view.editable || view.state.doc !== initialDoc) return abort()
    current = widthsAt(upEvent.clientX)
    cleanup()
    const changed = current.some((width, index) => Math.abs(width - start[index]) > 0.01)
    // the commit re-renders the table from the model (same grid as the preview)
    const dispatch = (tr: typeof view.state.tr) => {
      if (leadingDrag && !alignedOpposite) {
        const shift = start[0] - current[0]
        if (attrs.tblFloatSource) {
          const pageMargin =
            attrs.tblFloatHorzAnchor === 'page'
              ? Number.parseFloat(style.getPropertyValue('--doc-margin-left')) || 0
              : 0
          const left =
            attrs.tblFloat === 'right' ? maxWidth - startRight - startCssWidth : startLeft
          tr.setNodeAttribute(
            tableStart - 1,
            'tblFloatXTwips',
            Math.round((left + pageMargin + (rtl ? 0 : shift)) * 15),
          )
            .setNodeAttribute(tableStart - 1, 'tblFloatXSpec', null)
            .setNodeAttribute(tableStart - 1, 'tblFloatXEdited', true)
        } else {
          const indent = Math.round((startIndent + shift) * 15)
          tr.setNodeAttribute(tableStart - 1, 'indentTwips', indent).setNodeAttribute(
            tableStart - 1,
            'authoredIndentTwips',
            indent + (attrs.legacyIndentOffset ?? 0),
          )
          if (attrs.tblAlign === 'center' || attrs.tblAlign === 'right')
            tr.setNodeAttribute(tableStart - 1, 'tblAlign', 'left')
        }
      }
      view.dispatch(tr)
    }
    if (!changed || !setTableGridAtCell(cellPos, current)(view.state, dispatch)) {
      preview.restore()
    } else {
      preview.commitPaper(view.nodeDOM(tableStart - 1))
    }
  }
  function cancel(keyEvent: KeyboardEvent) {
    if (keyEvent.key !== 'Escape') return
    keyEvent.preventDefault()
    keyEvent.stopPropagation()
    abort()
  }
  function abort() {
    cleanup()
    preview.restore()
  }

  // freeze the handle on this border while dragging (prosemirror-tables stops
  // re-targeting hover and keeps the handle widget) — and the table in place
  view.dispatch(
    view.state.tr.setMeta(columnResizingPluginKey, {
      setDragging: { startX, startWidth: start[Math.max(0, col)] },
    }),
  )
  paint(start)
  endDrags.set(view, (destroying = false) => {
    cleanup(!destroying)
    if (destroying) preview.dispose()
    else preview.restore()
  })
  win.addEventListener('blur', abort)
  win.addEventListener('pointercancel', abort)
  win.addEventListener('mousemove', move)
  // Finish this already-constrained drag before the editor's fallback mouseup
  // can queue another resize for prosemirror-tables' native handler.
  win.addEventListener('mouseup', finish, true)
  win.addEventListener('keydown', cancel, true)
  event.preventDefault()
  return true
}

const endDrags = new WeakMap<EditorView, (destroying?: boolean) => void>()

export function tableColumnDrag(gridBorderPx: (table: PmNode) => number): Plugin {
  return new Plugin({
    key: tableColumnDragKey,
    view(view) {
      return {
        update(_, prev) {
          // A changed table markup remounts its NodeView. Restore only the original
          // preview element, and cancel before an old cell position can be reused.
          if (!view.editable || prev.doc !== view.state.doc) endDrags.get(view)?.()
          else mountedPreviews.get(view)?.()
        },
        destroy() {
          endDrags.get(view)?.(true)
        },
      }
    },
    props: {
      handleDOMEvents: {
        mousedown: (view, event) => startDrag(view, event, gridBorderPx),
      },
    },
  })
}
