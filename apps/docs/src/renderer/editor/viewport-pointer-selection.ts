import { TextSelection, type EditorState } from '@tiptap/pm/state'
import type { AuthoredDocument } from './authored-document'
import { sourceCompositionKey } from './source-composition'
import type { ViewportSurface } from './viewport-surface'

/** A DOM text selection is confined to its contenteditable. Continue a mouse
 * drag in model coordinates once it reaches a second editable page. */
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
        start: ViewportSurface
        document: EditorState['doc']
        anchor: number
        crossed: boolean
      }
    | undefined
  const cancel = () => {
    drag = undefined
  }
  const hit = (surface: ViewportSurface, event: MouseEvent) =>
    surface.sourcePositionAt({ left: event.clientX, top: event.clientY })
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
      const pos = hit(start, event)
      if (
        pos === undefined ||
        (!event.shiftKey && state.selection.from <= pos && pos < state.selection.to)
      )
        return
      drag = {
        start,
        document: state.doc,
        anchor: event.shiftKey ? state.selection.anchor : pos,
        crossed: false,
      }
    },
    events,
  )
  const extend = (event: MouseEvent) => {
    if (!drag) return
    const { state } = owner.read()
    if (state.doc !== drag.document || sourceCompositionKey.getState(state)) return cancel()
    const el = doc.elementFromPoint(event.clientX, event.clientY)
    const surface = el && surfaceAt(el)
    if (
      !surface?.view?.editable ||
      surface.view.composing ||
      el?.closest('[contenteditable]') !== surface.view.dom ||
      (!drag.crossed && surface === drag.start)
    )
      return
    const head = hit(surface, event)
    if (head === undefined) return
    drag.crossed = true
    event.preventDefault()
    const selection = TextSelection.between(state.doc.resolve(drag.anchor), state.doc.resolve(head))
    if (!selection.eq(state.selection))
      owner.dispatch(state.tr.setSelection(selection).setMeta('pointer', true))
    if (!surface.view.hasFocus()) surface.view.focus()
  }
  doc.addEventListener(
    'mousemove',
    (event) => {
      if (event.buttons === 1) extend(event)
      else cancel()
    },
    events,
  )
  doc.addEventListener(
    'mouseup',
    (event) => {
      if (event.button !== 0) return
      extend(event)
      cancel()
    },
    events,
  )
  doc.addEventListener('dragstart', cancel, events)
  doc.addEventListener('pointercancel', cancel, events)
  doc.defaultView?.addEventListener('blur', cancel, { signal: lifetime })
}
