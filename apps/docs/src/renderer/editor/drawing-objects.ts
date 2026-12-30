import { closeHistory } from '@tiptap/pm/history'
import type { FloatingObjectDragDocument } from './extensions'
import type { Node as PmNode } from '@tiptap/pm/model'
import { Plugin, NodeSelection } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import { selectedDrawing, selectBoxAt } from './selected-box'
import { removeDrawingObjects } from './drawing-group'

export function deleteDrawingSelection(view: EditorView, source?: FloatingObjectDragDocument) {
  const selection = selectedDrawing(view.state, source)
  if (!selection) return false
  if (!view.editable) return true
  view.dispatch(removeDrawingObjects(view.state.tr, selection.pos, selection.indices))
  return true
}

interface CutAnchor {
  token: string
  before: PmNode
  after: PmNode
  from: number
  index?: number
  group: boolean
}

// A native drawing owns part-local relationships. Keep its source with the
// document rather than sending XML or private paragraph bytes to the clipboard.
// Page views may be remounted between a cut and paste.
const cuts = new WeakMap<object, CutAnchor>()

export function pasteCutDrawing(
  view: EditorView,
  html: string,
  source?: FloatingObjectDragDocument,
) {
  const state = source?.readState() ?? view.state
  const cut = cuts.get(state.schema)
  if (!cut || !html.includes('data-docs-cut="' + cut.token + '"') || !view.editable) return false
  let pos: number | undefined
  state.doc.descendants((node, at) => {
    if (node === cut.after) pos = at
    return pos === undefined
  })
  if (pos === undefined) return false
  const tr = closeHistory(state.tr).replaceWith(pos, pos + cut.after.nodeSize, cut.before)
  if (cut.index !== undefined) selectBoxAt(tr, pos, cut.index, cut.group)
  else tr.setSelection(NodeSelection.create(tr.doc, pos + cut.from))
  if (source) source.dispatch(tr)
  else view.dispatch(tr)
  cuts.delete(state.schema)
  return true
}

function selectedHtml(view: EditorView, pos: number, indices: readonly number[]) {
  const carrier = view.nodeDOM(pos)
  if (!(carrier instanceof HTMLElement)) return
  const root = carrier.ownerDocument.createElement('div')
  const elements = carrier.querySelectorAll('.doc-textbox')
  for (const i of indices) {
    const el = elements[i]
    if (!el) return
    const copy = el.cloneNode(true) as HTMLElement
    copy.style.position = 'relative'
    copy.style.left = copy.style.top = 'auto'
    for (const child of copy.querySelectorAll('[contenteditable]'))
      child.removeAttribute('contenteditable')
    root.append(copy)
  }
  return root
}

export function drawingClipboard(
  view: EditorView,
  event: ClipboardEvent,
  source?: FloatingObjectDragDocument,
) {
  const clipboard = event.clipboardData
  if (event.type === 'paste') {
    if (!clipboard || !pasteCutDrawing(view, clipboard.getData('text/html'), source)) return false
    event.preventDefault()
    return true
  }
  const selected = selectedDrawing(view.state, source)
  const { selection } = view.state
  if (!(selection instanceof NodeSelection)) return false
  const image =
    selection.node.type.name === 'docInlineImage' && selection.node.attrs.drawingIndex != null
  if (!selected && !image) return false
  event.preventDefault()
  const cut = event.type === 'cut'
  if (!clipboard || (cut && !view.editable)) return true
  const root = selected
    ? selectedHtml(view, selected.pos, selected.indices)
    : view.serializeForClipboard(selection.content()).dom
  if (!root) return true
  const label = selected
    ? selected.indices
        .map((i) => {
          const box = selected.boxes[i]
          return (
            box.paras.map((p) => p.runs.map((r) => r.text).join('')).join('\n') ||
            box.drawingSource?.name ||
            'Shape'
          )
        })
        .join('\n')
    : selection.node.attrs.altText || 'Image'
  const token = crypto.randomUUID()
  if (cut) root.firstElementChild?.setAttribute('data-docs-cut', token)
  try {
    clipboard.setData('text/html', root.innerHTML)
    clipboard.setData('text/plain', label)
  } catch {
    return true
  }
  if (!cut) return true
  const state = source?.readState() ?? view.state
  const local = selected?.pos ?? selection.$from.before()
  const pos = source ? source.toSource(local) : local
  if (pos === undefined) return true
  const before = state.doc.nodeAt(pos)
  if (!before?.eq(view.state.doc.nodeAt(local)!)) return true
  const tr = closeHistory(state.tr)
  const from = selection.from - local
  if (selected) removeDrawingObjects(tr, pos, selected.indices)
  else tr.delete(pos + from, pos + from + selection.node.nodeSize)
  tr.setMeta('uiEvent', 'cut')
  if (source) source.dispatch(tr)
  else view.dispatch(tr)
  const after = (source?.readState() ?? view.state).doc.nodeAt(pos)
  if (after?.eq(tr.doc.nodeAt(pos)!))
    cuts.set(state.schema, {
      token,
      before,
      after,
      from,
      index: selected?.indices[0],
      group: (selected?.indices.length ?? 0) > 1,
    })
  return true
}

export function drawingCommands(source?: FloatingObjectDragDocument) {
  return new Plugin({
    view(view) {
      const root = view.dom.ownerDocument
      // Native copy/cut may target the nested editable inline story or
      // document.body (object selection). Never intercept the text subeditor.
      const ownsFocus = () => {
        const active = root.activeElement
        return (
          active === view.dom ||
          (!!active && view.dom.contains(active) && !!active.closest('.doc-textbox-stray'))
        )
      }
      const route = (e: ClipboardEvent) => {
        if (!ownsFocus()) return
        if (!e.defaultPrevented && drawingClipboard(view, e, source)) e.stopImmediatePropagation()
      }
      const key = (e: KeyboardEvent) => {
        if (!ownsFocus()) return
        if (
          !e.defaultPrevented &&
          (e.key === 'Delete' || e.key === 'Backspace') &&
          deleteDrawingSelection(view, source)
        ) {
          e.preventDefault()
          e.stopImmediatePropagation()
        }
      }
      for (const type of ['copy', 'cut', 'paste'] as const) root.addEventListener(type, route, true)
      root.addEventListener('keydown', key, true)
      return {
        destroy() {
          for (const type of ['copy', 'cut', 'paste'] as const)
            root.removeEventListener(type, route, true)
          root.removeEventListener('keydown', key, true)
        },
      }
    },
  })
}
