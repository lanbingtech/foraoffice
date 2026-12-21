import type { ResolvedPos } from '@tiptap/pm/model'
import { TextSelection, type EditorState } from '@tiptap/pm/state'
import {
  CellSelection,
  cellAround,
  columnResizingPluginKey,
  inSameTable,
  tableEditingKey,
} from '@tiptap/pm/tables'
import type { AuthoredDocument } from './authored-document'
import { sourceCompositionKey } from './source-composition'
import { leadingCellAt, rowBorderAt } from './table-border-hover'
import type { ViewportSurface } from './viewport-surface'

/** Resolve drag endpoints in the owner document, including within a page with
 * absolutely positioned text and across pages of a split table. */
export function installViewportPointerSelection(
  canvas: HTMLElement,
  owner: Pick<AuthoredDocument, 'read' | 'dispatch'>,
  surfaceAt: (element: Element) => ViewportSurface | undefined,
  lifetime: AbortSignal,
): void {
  const doc = canvas.ownerDocument
  const events = { capture: true, signal: lifetime }
  let drag:
    | {
        document: EditorState['doc']
        anchor: number
        head: number
        x: number
        y: number
        moved: boolean
        collapseOnClick: boolean
        anchorCell: ResolvedPos | null
        selectingCells: boolean
      }
    | undefined
  const cancel = () => {
    const selectingCells = drag?.selectingCells
    drag = undefined
    if (selectingCells) {
      const { state } = owner.read()
      if (tableEditingKey.getState(state) != null)
        owner.dispatch(state.tr.setMeta(tableEditingKey, -1))
    }
  }
  const hit = (surface: ViewportSurface, event: MouseEvent) =>
    surface.hitTest({ left: event.clientX, top: event.clientY })
  // Use the enclosing node first, just as prosemirror-tables does for hits
  // on padding and the boundary between two adjacent cells.
  const cellAt = (document: EditorState['doc'], point: { inside: number; pos: number }) =>
    (point.inside >= 0 && cellAround(document.resolve(point.inside))) ||
    cellAround(document.resolve(point.pos))
  function selectCells(state: EditorState, head: ResolvedPos) {
    if (!drag?.anchorCell) return
    const anchor = drag.anchorCell
    const starting = !drag.selectingCells
    drag.selectingCells = true
    const selected = state.selection
    if (
      !starting &&
      selected instanceof CellSelection &&
      selected.$anchorCell.pos === anchor.pos &&
      selected.$headCell.pos === head.pos
    )
      return
    const tr = state.tr.setSelection(new CellSelection(anchor, head)).setMeta('pointer', true)
    if (starting) tr.setMeta(tableEditingKey, anchor.pos)
    owner.dispatch(tr)
  }
  canvas.addEventListener(
    'mousedown',
    (event) => {
      cancel()
      if (
        event.button !== 0 ||
        event.detail > 1 ||
        event.altKey ||
        event.metaKey ||
        event.ctrlKey ||
        !(event.target instanceof Element) ||
        event.target.closest('input,textarea,select,button,img,[draggable="true"]')
      )
        return
      const start = surfaceAt(event.target)
      const view = start?.view
      const { state } = owner.read()
      if (
        !start ||
        !view?.editable ||
        view.composing ||
        sourceCompositionKey.getState(state) ||
        event.target.closest('[contenteditable]') !== view.dom
      )
        return
      // A physical border drag belongs to the grid controller, never to the
      // cross-page content-selection controller.
      const resize = columnResizingPluginKey.getState(view.state)
      if (
        !event.shiftKey &&
        ((resize?.activeHandle ?? -1) >= 0 ||
          leadingCellAt(view, event) !== undefined ||
          rowBorderAt(view, event))
      )
        return
      const point = hit(start, event)
      if (
        !point ||
        (!event.shiftKey &&
          !(state.selection instanceof CellSelection) &&
          state.selection.from <= point.pos &&
          point.pos < state.selection.to)
      )
        return
      const cell = event.target.closest('td,th') ? cellAt(state.doc, point) : null
      const anchorCell =
        event.shiftKey && cell
          ? state.selection instanceof CellSelection
            ? state.selection.$anchorCell
            : cellAround(state.selection.$anchor)
          : cell
      const anchor = event.shiftKey ? state.selection.anchor : point.pos
      drag = {
        document: state.doc,
        anchor,
        head: anchor,
        x: event.clientX,
        y: event.clientY,
        moved: false,
        collapseOnClick:
          !event.shiftKey &&
          state.selection instanceof TextSelection &&
          !state.selection.empty &&
          state.doc.resolve(point.pos).parent.inlineContent,
        anchorCell,
        selectingCells: false,
      }
      if (
        event.shiftKey &&
        anchorCell &&
        cell &&
        inSameTable(anchorCell, cell) &&
        (cell.pos !== anchorCell.pos || state.selection instanceof CellSelection)
      ) {
        event.preventDefault()
        selectCells(state, cell)
        view.focus()
      }
    },
    events,
  )
  const extend = (event: MouseEvent) => {
    if (!drag) return
    const { state } = owner.read()
    if (state.doc !== drag.document || sourceCompositionKey.getState(state)) return cancel()
    if (!drag.moved && drag.x === event.clientX && drag.y === event.clientY) return
    drag.moved = true
    const el = doc.elementFromPoint(event.clientX, event.clientY)
    const surface = el && surfaceAt(el)
    const view = surface?.view
    // A hit on the contenteditable itself is between placed blocks. Chromium
    // can report position zero there even when the pointer is far down a page.
    const point =
      surface &&
      view?.editable &&
      !view.composing &&
      el &&
      el !== view.dom &&
      el.closest('[contenteditable]') === view.dom
        ? hit(surface, event)
        : null
    event.preventDefault()
    if (drag.anchorCell && point) {
      const cell = el?.closest('td,th') ? cellAt(state.doc, point) : null
      if (cell?.pos !== drag.anchorCell.pos || drag.selectingCells) {
        if (cell && inSameTable(drag.anchorCell, cell)) selectCells(state, cell)
        else if (!drag.selectingCells) selectCells(state, drag.anchorCell)
        if (view && !view.hasFocus()) view.focus()
        return
      }
    }
    if (drag.selectingCells) return
    if (point && state.doc.resolve(point.pos).parent.inlineContent) drag.head = point.pos
    const selection = TextSelection.between(
      state.doc.resolve(drag.anchor),
      state.doc.resolve(drag.head),
    )
    if (!selection.eq(state.selection))
      owner.dispatch(state.tr.setSelection(selection).setMeta('pointer', true))
    if (point && view && !view.hasFocus()) view.focus()
  }
  doc.addEventListener(
    'mousemove',
    (event) => {
      if (event.buttons === 1) extend(event)
      else cancel()
    },
    events,
  )
  // Prevent the browser from starting its own text range while this gesture
  // owns the selection. Native caret clicks, multi-clicks and dragging an
  // existing selection still use ProseMirror's normal mouse handlers.
  doc.addEventListener(
    'selectstart',
    (event) => {
      if (drag?.moved) event.preventDefault()
    },
    events,
  )
  doc.addEventListener(
    'selectionchange',
    (event) => {
      if (drag?.moved && !drag.selectingCells) event.stopImmediatePropagation()
    },
    events,
  )
  doc.addEventListener(
    'mouseup',
    (event) => {
      if (event.button !== 0) return
      extend(event)
      if (drag?.collapseOnClick && !drag.moved) {
        const { state } = owner.read()
        const pos = drag.anchor
        if (
          state.doc === drag.document &&
          (state.selection.anchor !== pos || state.selection.head !== pos)
        )
          owner.dispatch(
            state.tr.setSelection(TextSelection.create(state.doc, pos)).setMeta('pointer', true),
          )
      }
      cancel()
    },
    events,
  )
  doc.addEventListener('dragstart', cancel, events)
  doc.addEventListener('pointercancel', cancel, events)
  lifetime.addEventListener('abort', cancel, { once: true })
  doc.defaultView?.addEventListener('blur', cancel, { signal: lifetime })
}
