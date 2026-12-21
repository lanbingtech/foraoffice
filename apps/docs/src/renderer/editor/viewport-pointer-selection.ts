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
import { multiSelectKey } from './multi-select'
import { sourceCompositionKey } from './source-composition'
import { leadingCellAt, rowBorderAt } from './table-border-hover'
import type { ViewportSurface } from './viewport-surface'
import { wordUnitAt } from './dblclick-word'

type SelectionUnit = 'character' | 'word' | 'paragraph'

export interface ViewportPointerSelection {
  startPress(event: MouseEvent): boolean
  clickedPosition(event: MouseEvent): number | undefined
}

function unitAt(pos: ResolvedPos, unit: SelectionUnit): readonly [number, number] {
  if (!pos.parent.isTextblock || unit === 'character') return [pos.pos, pos.pos]
  if (unit === 'paragraph') return [pos.start(), pos.end()]
  const leaf = '\ufffc'
  const text = pos.parent.textBetween(0, pos.parent.content.size, leaf, leaf)
  const word = wordUnitAt(text, Math.min(pos.parentOffset, text.length - 1))
  return word ? [pos.start() + word[0], pos.start() + word[1]] : [pos.pos, pos.pos]
}

/** Resolve drag endpoints in the owner document, including within a page with
 * absolutely positioned text and across pages of a split table. */
export function installViewportPointerSelection(
  scroller: HTMLElement,
  owner: Pick<AuthoredDocument, 'read' | 'dispatch'>,
  surfaceAt: (
    element: Element,
    point?: { left: number; top: number },
  ) => ViewportSurface | undefined,
  lifetime: AbortSignal,
): ViewportPointerSelection {
  const doc = scroller.ownerDocument
  const events = { capture: true, signal: lifetime }
  let drag:
    | {
        document: EditorState['doc']
        surface: ViewportSurface
        unit: SelectionUnit
        origin: readonly [number, number]
        anchor: number
        head: number
        x: number
        y: number
        moved: boolean
        anchorCell: ResolvedPos | null
        selectingCells: boolean
      }
    | undefined
  let click: { target: EventTarget | null; position: number } | undefined
  const cancel = () => {
    const selectingCells = drag?.selectingCells
    drag = undefined
    if (selectingCells) {
      const { state } = owner.read()
      if (tableEditingKey.getState(state) != null)
        owner.dispatch(state.tr.setMeta(tableEditingKey, -1))
    }
  }
  const coords = (event: MouseEvent) => ({ left: event.clientX, top: event.clientY })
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
  const startPress = (event: MouseEvent): boolean => {
    cancel()
    click = undefined
    if (
      event.button !== 0 ||
      event.altKey ||
      event.metaKey ||
      event.ctrlKey ||
      !(event.target instanceof Element) ||
      event.target.closest('input,textarea,select,button,[role="button"],img,[draggable="true"]')
    )
      return false
    const editable = event.target.closest('[contenteditable]')
    const start = surfaceAt(event.target, coords(event))
    const view = start?.view
    const { state } = owner.read()
    if (
      !start ||
      !view?.editable ||
      view.composing ||
      sourceCompositionKey.getState(state) ||
      (editable && editable !== view.dom)
    )
      return false
    // A physical border drag belongs to the grid controller, never to the
    // cross-page content-selection controller.
    const resize = columnResizingPluginKey.getState(view.state)
    if (
      !event.shiftKey &&
      ((resize?.activeHandle ?? -1) >= 0 ||
        leadingCellAt(view, event) !== undefined ||
        rowBorderAt(view, event))
    )
      return false
    const inCell = !!event.target.closest('td,th')
    const point = inCell ? start.hitTest(coords(event)) : null
    const text =
      point && state.doc.resolve(point.pos).parent.inlineContent
        ? { pos: point.pos, direct: true }
        : start.textPosition(coords(event), event.target)
    if (!text) return false
    const { pos: position, direct } = text
    if (
      direct &&
      event.detail <= 1 &&
      !event.shiftKey &&
      !(state.selection instanceof CellSelection) &&
      state.selection.from <= position &&
      position < state.selection.to &&
      selectionUnderPointer(view.dom, event)
    )
      return false
    const cell = point && inCell ? cellAt(state.doc, point) : null
    const anchorCell =
      event.shiftKey && cell
        ? state.selection instanceof CellSelection
          ? state.selection.$anchorCell
          : cellAround(state.selection.$anchor)
        : cell
    const unit =
      !direct || event.shiftKey
        ? 'character'
        : event.detail === 2
          ? 'word'
          : event.detail >= 3
            ? 'paragraph'
            : 'character'
    const origin = event.shiftKey
      ? ([state.selection.anchor, state.selection.anchor] as const)
      : unitAt(state.doc.resolve(position), unit)
    drag = {
      document: state.doc,
      surface: start,
      unit,
      origin,
      anchor: origin[0],
      head: event.shiftKey ? position : origin[1],
      x: event.clientX,
      y: event.clientY,
      moved: false,
      anchorCell,
      selectingCells: false,
    }
    // Own the mouse press before Chromium or ProseMirror start another
    // gesture. Both can otherwise paint or commit a different range on gaps.
    event.preventDefault()
    if (
      event.shiftKey &&
      anchorCell &&
      cell &&
      inSameTable(anchorCell, cell) &&
      (cell.pos !== anchorCell.pos || state.selection instanceof CellSelection)
    ) {
      selectCells(state, cell)
    } else {
      const selection = TextSelection.between(
        state.doc.resolve(drag.anchor),
        state.doc.resolve(drag.head),
      )
      const clearAddedRanges = !editable && multiSelectKey.getState(state)?.ranges.length
      if (clearAddedRanges || !selection.eq(state.selection)) {
        const tr = state.tr.setSelection(selection).setMeta('pointer', true)
        if (clearAddedRanges) tr.setMeta(multiSelectKey, { clear: true })
        owner.dispatch(tr)
      }
    }
    view.focus()
    return true
  }
  scroller.addEventListener(
    'mousedown',
    (event) => {
      // A gutter press has no ProseMirror host to forward it to startPress.
      if (
        !event.defaultPrevented &&
        event.target instanceof Element &&
        !event.target.closest('[contenteditable]')
      )
        startPress(event)
    },
    { signal: lifetime },
  )
  const extend = (event: MouseEvent) => {
    if (!drag) return
    const { state } = owner.read()
    if (state.doc !== drag.document || sourceCompositionKey.getState(state)) return cancel()
    if (!drag.moved && drag.x === event.clientX && drag.y === event.clientY) return
    drag.moved = true
    const point = coords(event)
    const el = doc.elementFromPoint(point.left, point.top)
    const surface = el && surfaceAt(el, point)
    const view = surface?.view
    event.preventDefault()
    if (!view?.editable || view.composing || !surface || !el) return
    const editable = el.closest('[contenteditable]')
    if (editable && editable !== view.dom) return
    const cellHit = drag.anchorCell && el.closest('td,th') ? surface.hitTest(point) : null
    const text = cellHit ? { pos: cellHit.pos, direct: true } : surface.textPosition(point, el)
    if (drag.anchorCell && text?.direct) {
      const cell = cellHit ? cellAt(state.doc, cellHit) : null
      if (cell?.pos !== drag.anchorCell.pos || drag.selectingCells) {
        if (cell && inSameTable(drag.anchorCell, cell)) selectCells(state, cell)
        else if (!drag.selectingCells) selectCells(state, drag.anchorCell)
        if (!view.hasFocus()) view.focus()
        return
      }
    }
    if (drag.selectingCells) return
    if (text) {
      const position = state.doc.resolve(text.pos)
      if (position.parent.inlineContent) {
        const [from, to] = unitAt(position, drag.unit)
        const [originFrom, originTo] = drag.origin
        if (from < originFrom) {
          drag.anchor = originTo
          drag.head = from
        } else {
          drag.anchor = originFrom
          drag.head = Math.max(originTo, to)
        }
      }
    }
    const selection = TextSelection.between(
      state.doc.resolve(drag.anchor),
      state.doc.resolve(drag.head),
    )
    if (!selection.eq(state.selection))
      owner.dispatch(state.tr.setSelection(selection).setMeta('pointer', true))
    if (text && !view.hasFocus()) view.focus()
  }
  doc.addEventListener(
    'mousemove',
    (event) => {
      // A hover sample does not end an active press. Release, cancellation
      // or the next press ends the gesture.
      if (event.buttons & 1) extend(event)
    },
    events,
  )
  doc.addEventListener(
    'mousedown',
    (event) => {
      if (event.button === 0) cancel()
    },
    events,
  )
  doc.addEventListener(
    'mouseup',
    (event) => {
      if (event.button !== 0) return
      extend(event)
      if (
        drag &&
        !drag.moved &&
        !drag.selectingCells &&
        event.target instanceof Node &&
        drag.surface.view?.dom.contains(event.target)
      )
        click = { target: event.target, position: drag.head }
      cancel()
    },
    events,
  )
  doc.addEventListener('dragstart', cancel, events)
  doc.addEventListener('pointercancel', cancel, events)
  lifetime.addEventListener('abort', cancel, { once: true })
  doc.defaultView?.addEventListener('blur', cancel, { signal: lifetime })
  return {
    startPress,
    clickedPosition(event: MouseEvent): number | undefined {
      const position = click?.target === event.target ? click?.position : undefined
      click = undefined
      return position
    },
  }
}

function selectionUnderPointer(dom: HTMLElement, event: MouseEvent): boolean {
  const selection = dom.ownerDocument.getSelection()
  if (
    !selection?.rangeCount ||
    selection.isCollapsed ||
    !dom.contains(selection.anchorNode) ||
    !dom.contains(selection.focusNode)
  )
    return false
  return Array.from(selection.getRangeAt(0).getClientRects()).some(
    (rect) =>
      event.clientX >= rect.left &&
      event.clientX <= rect.right &&
      event.clientY >= rect.top &&
      event.clientY <= rect.bottom,
  )
}
