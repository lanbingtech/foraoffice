import type { FloatingObjectDragDocument } from './extensions'
import type { TextboxDisplay } from '@genoffice/docx-engine'
import { drawingMembers, isDrawingCarrier } from './drawing-group'
import type { Editor } from '@tiptap/core'
import type { EditorState, Transaction } from '@tiptap/pm/state'
import { NodeSelection, Plugin, PluginKey } from '@tiptap/pm/state'
import { getActiveSubEditor } from './active-editor'

/**
 * Which box of a multi-drawing node the user pressed. A paragraph
 * anchoring several shapes packs them into one node and the NodeSelection
 * covers all of them, so the ribbon needs this to show and edit the pressed
 * box instead of always the first one.
 */
interface SelectedBoxState {
  pos: number
  index: number
  group?: boolean
}

const key = new PluginKey<SelectedBoxState | null>('docSelectedBox')

export function selectedBoxPlugin(
  owner?: FloatingObjectDragDocument,
): Plugin<SelectedBoxState | null> {
  return new Plugin<SelectedBoxState | null>({
    key,
    view(view) {
      let active: Element[] = []
      const clear = () => {
        for (const rotator of active) rotator.classList.remove('drawing-selected')
        active = []
      }
      const update = (current: typeof view) => {
        clear()
        const selected = selectedDrawing(current.state, owner)
        if (!selected) return
        const host = current.nodeDOM(selected.pos)
        if (!(host instanceof HTMLElement)) return
        const boxes = host.querySelectorAll('.doc-textbox')
        selected.indices.forEach((index) => {
          const rotator = boxes[index]?.closest('.box-rotator')
          if (rotator) {
            rotator.classList.add('drawing-selected')
            active.push(rotator)
          }
        })
      }
      // A layout publication may remount an already selected local node.
      update(view)
      return { update, destroy: clear }
    },
    state: {
      init: () => null,
      apply(tr, prev) {
        const meta = tr.getMeta(key) as SelectedBoxState | null | undefined
        if (meta !== undefined) return meta
        if (!prev) return null
        const pos = tr.mapping.map(prev.pos)
        const sel = tr.selection
        if (!(sel instanceof NodeSelection) || sel.from !== pos) return null
        return pos === prev.pos ? prev : { ...prev, pos }
      },
    },
  })
}

/** Select the drawing carrier at `pos` with `index` as the box the ribbon addresses. */
export function selectBoxAt(
  tr: Transaction,
  pos: number,
  index: number,
  group = false,
): Transaction {
  return tr
    .setSelection(NodeSelection.create(tr.doc, pos))
    .setMeta(key, { pos, index, ...(group && { group }) })
}

/** Carry the addressed child across a page's coordinate mapping. */
export function projectSelectedBox(source: Transaction, target: Transaction): void {
  const box = source.getMeta(key) as SelectedBoxState | undefined
  if (box && target.selection instanceof NodeSelection)
    target.setMeta(key, { ...box, pos: target.selection.from })
}

/** the box whose text the active sub-editor edits: its ordinal among the node's rendered boxes */
function subEditorBoxIndex(sub: Editor): number | null {
  const el = sub.view.dom.closest('.doc-textbox')
  const wrapper = el?.closest('.doc-protected')
  if (!el || !wrapper) return null
  return Array.from(wrapper.querySelectorAll('.doc-textbox')).indexOf(el)
}

export function selectedDrawingType(editor: Editor) {
  const sel = editor.state.selection
  return sel instanceof NodeSelection && isDrawingCarrier(sel.node.type.name)
    ? sel.node.type.name
    : 'docProtected'
}

/**
 * Index of the addressed box when the selection addresses a drawing carrier; 0
 * otherwise. Typing into a sibling text box moves the address to that box: the
 * press that recorded the index did not go through the floating-object handler.
 */
export function selectedBoxIndex(state: EditorState): number {
  const sel = state.selection
  if (!(sel instanceof NodeSelection)) return 0
  const boxes = sel.node.attrs.textboxes as unknown[] | null
  if (!Array.isArray(boxes)) return 0
  const sub = getActiveSubEditor()
  const subIndex = sub ? subEditorBoxIndex(sub) : null
  if (subIndex !== null && subIndex >= 0 && subIndex < boxes.length) return subIndex
  const s = key.getState(state)
  if (!s || s.pos !== sel.from) return 0
  return s.index < boxes.length ? s.index : 0
}

/** A carrier selection is only a position. Mutations must resolve the object
 * explicitly, or a keyboard shortcut can delete its siblings too. */
export function selectedDrawing(state: EditorState, owner?: FloatingObjectDragDocument) {
  const sel = state.selection
  if (!(sel instanceof NodeSelection) || !isDrawingCarrier(sel.node.type.name)) return
  const boxes = sel.node.attrs.textboxes as TextboxDisplay[] | null
  if (!boxes?.length) return
  const saved = owner && key.getState(owner.readState())
  const address =
    saved && saved.pos === owner?.toSource(sel.from)
      ? { ...saved, pos: sel.from }
      : key.getState(state)
  const single = boxes.length === 1 && sel.node.type.name === 'docProtected'
  if (!single && address?.pos !== sel.from) return
  const index = address?.index ?? 0
  const source = boxes[index]?.drawingSource
  if (!source) return
  const indices = drawingMembers(boxes, index, !!address?.group && !!source?.group)
  return { pos: sel.from, indices, boxes }
}
