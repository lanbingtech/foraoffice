import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { rowBorderAt } from './table-border-hover'
import { columnResizingPluginKey } from '@tiptap/pm/tables'
import type { EditorView } from '@tiptap/pm/view'
import { displayedCanvasScale } from '../canvas-scale'

export interface RowHeightPreview {
  pos: number
  heightPx: number
  /** Keep the border on the pointer until pagination installs the new fragments. */
  untilLayout?: boolean
}

export const tableRowDragKey = new PluginKey<RowHeightPreview[] | null>('docTableRowDrag')

/**
 * Paint rows at the given heights while a drag is live (null ends the preview).
 * A node decoration, not an inline style: a style written straight onto the
 * <tr> is a DOM mutation ProseMirror redraws away.
 */
export function previewRowHeights(view: EditorView, rows: RowHeightPreview[] | null): void {
  view.dispatch(view.state.tr.setMeta(tableRowDragKey, rows))
}

const MIN_ROW_PX = 4

interface RowTarget {
  tr: HTMLTableRowElement
  /** absolute pos of the docTableRow node */
  pos: number
}

function columnHandleLive(view: EditorView): boolean {
  const state = columnResizingPluginKey.getState(view.state) as
    { activeHandle: number; dragging: unknown } | undefined
  return !!state && (state.activeHandle >= 0 || !!state.dragging)
}

/** the new w:trHeight for a row drawn `startPx` tall after a pointer delta of `deltaPx` */
export function draggedRowHeightTwips(startPx: number, deltaPx: number): number {
  return Math.round(Math.max(MIN_ROW_PX, startPx + deltaPx) * 15)
}

/** Page bands and the extra space used to align fragments are canvas layout,
 * not part of the authored row. Read these once, at pointer down. */
export function rowDragGeometry(tr: HTMLTableRowElement) {
  const drawn = tr.getBoundingClientRect().height
  const canvas = tr.closest<HTMLElement>('.doc-zoom')
  const scale = canvas
    ? displayedCanvasScale(canvas)
    : (tr.offsetHeight && drawn / tr.offsetHeight) || 1
  const painted = canvas ? drawn / scale : tr.offsetHeight
  let extra = Number(tr.dataset.splitExtra) || 0
  for (const gap of tr.querySelectorAll('.page-gap-split-row, .page-gap-cell-spacer')) {
    if (gap.closest('tr') === tr) extra += gap.getBoundingClientRect().height / scale
  }
  return { height: painted - extra, extra, scale }
}

/**
 * Height the row's rule adds on top of w:trHeight (cell margins, gridline
 * terms). Measured, not computed: the terms are CSS variables, and the row's
 * used height would also count cell content.
 */
export function rowChromePx(tr: HTMLElement, heightTwips: number): number {
  const cell = tr.querySelector('td,th')
  if (!(cell instanceof HTMLElement) || !tr.style.getPropertyValue('--doc-row-height')) return 0
  const probe = tr.ownerDocument.createElement('div')
  probe.style.cssText = `position:absolute;visibility:hidden;height:calc(var(--doc-row-height) - ${heightTwips / 15}px)`
  cell.appendChild(probe)
  const scale = tr.offsetHeight > 0 ? tr.getBoundingClientRect().height / tr.offsetHeight : 1
  const chrome = probe.getBoundingClientRect().height / scale
  probe.remove()
  return Number.isFinite(chrome) ? chrome : 0
}

function startDrag(
  view: EditorView,
  event: MouseEvent,
  target: RowTarget,
  onEnd: () => void,
): () => void {
  const { tr, pos } = target
  const win = view.dom.ownerDocument.defaultView ?? window
  const initialDoc = view.state.doc
  const { height: startCss, extra, scale: screenPerCss } = rowDragGeometry(tr)
  const startY = event.clientY
  let previousY = startY
  const cssAt = (clientY: number) =>
    Math.max(MIN_ROW_PX, startCss + (clientY - startY) / screenPerCss)
  const preview = (heightPx: number | null) =>
    previewRowHeights(view, heightPx === null ? null : [{ pos, heightPx: heightPx + extra }])

  const cleanup = () => {
    onEnd()
    win.removeEventListener('mousemove', move)
    win.removeEventListener('mouseup', finish)
    win.removeEventListener('keydown', cancel, true)
    win.removeEventListener('blur', abort)
  }
  function abort() {
    cleanup()
    preview(null)
  }
  function move(moveEvent: MouseEvent) {
    if (!view.editable || view.state.doc !== initialDoc) return abort()
    if (moveEvent.buttons === 0) return finish(moveEvent)
    if (moveEvent.clientY === previousY) return
    previousY = moveEvent.clientY
    preview(previousY === startY ? null : cssAt(previousY))
  }
  function finish(upEvent: MouseEvent) {
    if (!view.editable || view.state.doc !== initialDoc) return abort()
    cleanup()
    const deltaPx = (upEvent.clientY - startY) / screenPerCss
    if (Math.abs(deltaPx) < 0.5) return preview(null)
    const row = view.state.doc.nodeAt(pos)
    if (!row || row.type.name !== 'docTableRow') return preview(null)
    const heightRule = row.attrs.heightRule === 'exact' ? 'exact' : 'atLeast'
    const held =
      extra > 0 ? [{ pos, heightPx: cssAt(upEvent.clientY) + extra, untilLayout: true }] : null
    const commit = (heightTwips: number, correction: boolean) =>
      view.dispatch(
        view.state.tr
          .setNodeAttribute(pos, 'heightTwips', heightTwips)
          .setNodeAttribute(pos, 'heightRule', heightRule)
          .setMeta(tableRowDragKey, held)
          .setMeta('addToHistory', !correction),
      )
    const twips = draggedRowHeightTwips(startCss, deltaPx)
    commit(twips, false)
    // w:trHeight is a content floor: cell margins and gridlines render on top of
    // it, so take that chrome back out and the border stays under the pointer
    // (the correction shares the undo step)
    const painted = view.nodeDOM(pos)
    if (!(painted instanceof HTMLElement)) return
    const chromePx = rowChromePx(painted, twips)
    if (chromePx > 0.5) commit(Math.max(15, twips - Math.round(chromePx * 15)), true)
  }
  function cancel(keyEvent: KeyboardEvent) {
    if (keyEvent.key !== 'Escape') return
    keyEvent.preventDefault()
    keyEvent.stopPropagation()
    abort()
  }
  win.addEventListener('mousemove', move)
  win.addEventListener('mouseup', finish)
  win.addEventListener('keydown', cancel, true)
  win.addEventListener('blur', abort)
  event.preventDefault()
  return cleanup
}

/** Word's horizontal border drag: pulling a row's bottom border sets that row's height */
export function tableRowDrag(): Plugin {
  let stop: (() => void) | undefined
  return new Plugin<RowHeightPreview[] | null>({
    key: tableRowDragKey,
    state: {
      init: () => null,
      apply(tr, prev) {
        const meta = tr.getMeta(tableRowDragKey) as RowHeightPreview[] | null | undefined
        if (meta !== undefined) return meta
        if (!prev || !tr.docChanged) return prev
        const kept: RowHeightPreview[] = []
        for (const row of prev) {
          if (row.untilLayout) continue
          const pos = tr.mapping.mapResult(row.pos)
          if (!pos.deleted) kept.push({ ...row, pos: pos.pos })
        }
        return kept.length ? kept : null
      },
    },
    view: () => ({ destroy: () => stop?.() }),
    props: {
      decorations(state) {
        const drag = tableRowDragKey.getState(state)
        if (!drag) return DecorationSet.empty
        const decorations: Decoration[] = []
        for (const { pos, heightPx } of drag) {
          const row = state.doc.nodeAt(pos)
          if (!row || row.type.name !== 'docTableRow') continue
          decorations.push(
            Decoration.node(pos, pos + row.nodeSize, {
              class: 'doc-row-resizing',
              style: `--doc-row-preview:${heightPx.toFixed(1)}px`,
            }),
          )
        }
        return DecorationSet.create(state.doc, decorations)
      },
      handleDOMEvents: {
        mousedown: (view, event) => {
          if (!view.editable || event.button !== 0 || columnHandleLive(view)) return false
          const target = rowBorderAt(view, event)
          if (!target) return false
          stop?.()
          stop = startDrag(view, event, target, () => {
            stop = undefined
          })
          return true
        },
      },
    },
  })
}
