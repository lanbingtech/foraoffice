import { Schema } from '@tiptap/pm/model'
import { EditorState, TextSelection, type Plugin, type Transaction } from '@tiptap/pm/state'
import { Decoration } from '@tiptap/pm/view'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createViewportSurface,
  type ViewportSurface,
} from '../src/renderer/editor/viewport-surface'
import type { ViewportContent } from '../src/renderer/editor/viewport-layout'

const schema = new Schema({
  marks: { inserted: { toDOM: () => ['ins', 0] } },
  nodes: {
    doc: { content: 'block+' },
    docTable: { group: 'block', content: 'docTableRow+', toDOM: () => ['table', ['tbody', 0]] },
    docTableRow: { content: 'docTableCell+', toDOM: () => ['tr', 0] },
    docTableCell: { content: 'docParagraph+', toDOM: () => ['td', 0] },
    docParagraph: {
      group: 'block',
      content: 'inline*',
      toDOM: () => ['p', 0],
    },
    docAnchor: { group: 'block', atom: true, toDOM: () => ['div'], toText: () => 'source atom' },
    docToc: {
      group: 'block',
      atom: true,
      toDOM: () => [
        'div',
        ['span', { class: 'doc-toc-tail' }],
        ['span', { class: 'doc-toc-tail' }],
      ],
    },
    docInlineImage: {
      inline: true,
      group: 'inline',
      atom: true,
      attrs: { name: {}, wrap: { default: null } },
      toDOM: (node) => ['img', { alt: node.attrs.name }],
    },
    text: { group: 'inline' },
  },
})

const paragraph = (text: string) => schema.nodes.docParagraph.create(null, schema.text(text))
const picture = (name: string) => schema.nodes.docInlineImage.create({ name })
const box = (left: number, top: number, width = 120, height = 22) => ({ left, top, width, height })
const canvas = box(0, 0, 500, 1600)

const mounted: ViewportSurface[] = []
afterEach(() => {
  for (const item of mounted.splice(0)) item.destroy()
  document.body.replaceChildren()
})

function fixture(isEditable = true, plugins: Plugin[] = []) {
  const doc = schema.node('doc', null, [
    paragraph('abc'),
    paragraph('DEF'),
    schema.nodes.docParagraph.create(null, [picture('one'), picture('two'), picture('three')]),
    paragraph('xyz'),
  ])
  let state = EditorState.create({ doc, selection: TextSelection.create(doc, 7, 6), plugins })
  let revision = 0
  const requestRange = vi.fn()
  const dispatch = vi.fn<(tr: Transaction) => readonly Transaction[] | void>((tr) => {
    const applied = state.applyTransaction(tr)
    state = applied.state
    if (applied.transactions.some((transaction) => transaction.docChanged)) revision++
    return applied.transactions
  })
  const mount = document.createElement('div')
  document.body.appendChild(mount)
  const surface = createViewportSurface(mount, {
    readSource: () => ({ state, revision }),
    editable: () => isEditable,
    dispatch,
    requestRange,
    documentBoundary: (edge) => (edge === 'end' ? state.doc.content.size - 1 : 1),
    decorations: (_source, editing) => [
      Decoration.node(0, editing.doc.firstChild!.nodeSize, {
        class: 'formatted',
        style: 'border-left:2px solid; border-top:3px solid',
      }),
    ],
    nodeViews: () => ({
      docInlineImage(node, view) {
        const dom = view.dom.ownerDocument.createElement('img')
        dom.alt = node.attrs.name
        dom.dataset.view = 'image'
        return { dom }
      },
    }),
  })
  mounted.push(surface)
  return {
    surface,
    requestRange,
    dispatch,
    read: () => ({ state, revision }),
    setEditable: (value: boolean) => (isEditable = value),
  }
}

function placed(blocks: ViewportContent['blocks']): ViewportContent {
  return { canvas, blocks }
}

describe('model-backed editing surface', () => {
  it.each(['before mouseup', 'after mouseup'])(
    'commits a plain click when the old drag sync runs %s',
    (timing) => {
      const { surface, read } = fixture()
      surface.publish({
        publication: 1,
        revision: 0,
        sequence: 1,
        content: placed([{ from: 5, to: 10, box: box(30, 400) }]),
      })
      const view = surface.view!
      const line = view.dom.querySelector('p')!
      vi.spyOn(view, 'posAtCoords').mockReturnValue({ pos: 3, inside: 0 })
      view.focus()
      expect(read().state.selection.empty).toBe(false)
      line.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
      // The browser places its caret before reporting selectionchange. A pending
      // selectionToDOM from the drag may run immediately after mouseup.
      const native = window.getSelection()!
      native.collapse(line.firstChild!, 2)
      if (timing === 'before mouseup')
        native.setBaseAndExtent(line.firstChild!, 1, line.firstChild!, 0)
      line.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }))
      expect([read().state.selection.anchor, read().state.selection.head]).toEqual([8, 8])
      view.dispatch(view.state.tr.insertText('!'))
      expect(read().state.doc.child(1).textContent).toBe('DE!F')
    },
  )

  it('leaves modified clicks, inline atoms, existing carets and read-only text to the native view', () => {
    for (const editable of [true, false]) {
      const { surface, read } = fixture(editable)
      surface.publish({
        publication: 1,
        revision: 0,
        sequence: 1,
        content: placed([{ from: 5, to: 10, box: box(30, 400) }]),
      })
      const view = surface.view!
      const block = view.state.doc.firstChild!
      const click = (event: MouseEventInit, node = block) =>
        view.props.handleClickOn!(view, 3, node, 0, new MouseEvent('mouseup', event), true)
      // A 2px drag across a narrow character can still be classified as a click.
      const native = window.getSelection()!
      const line = view.dom.querySelector('p')!
      const text = line.firstChild!
      vi.spyOn(view, 'posAtCoords').mockReturnValue({ pos: 2, inside: 0 })
      line.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 20, buttons: 1 }))
      line.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 18, buttons: 1 }))
      native.setBaseAndExtent(text, 1, text, 0)
      line.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 18 }))
      expect(native.toString()).toBe('D')
      expect([read().state.selection.anchor, read().state.selection.head]).toEqual([7, 6])
      native.collapse(text, 2)
      for (const event of [
        { shiftKey: true },
        { metaKey: true },
        { ctrlKey: true },
        { altKey: true },
        { button: 1 },
      ])
        expect(click(event)).toBe(false)
      expect(click({}, picture('one'))).toBe(false)
      expect(read().state.selection.empty).toBe(false)
      if (!editable) expect(click({})).toBe(false)
      else {
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 3)))
        expect(click({})).toBe(false)
      }
    }
  })
  it('extends to the document end and deletes the entire selection beyond the mounted page', () => {
    const { surface, read } = fixture()
    surface.publish({
      publication: 1,
      revision: 0,
      sequence: 1,
      content: placed([{ from: 5, to: 10, box: box(30, 400) }]),
    })
    const view = surface.view!
    view.dom.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, key: 'End', ctrlKey: true, shiftKey: true }),
    )
    const selected = read().state
    expect(selected.selection.anchor).toBe(7)
    expect(selected.selection.head).toBe(selected.doc.content.size - 1)
    const expected = selected.tr.deleteSelection().doc
    view.dom.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Delete' }))
    expect(read().state.doc.eq(expected)).toBe(true)
  })

  it('replaces a selection spanning pages when the visible end receives typed text', () => {
    const { surface, read, dispatch } = fixture()
    const original = read().state
    dispatch(original.tr.setSelection(TextSelection.create(original.doc, 2, 8)))
    surface.publish({
      publication: 1,
      revision: 0,
      sequence: 1,
      content: placed([{ from: 5, to: 10, box: box(30, 400) }]),
    })
    const expected = read().state.tr.insertText('替换').doc
    const view = surface.view!
    view.dispatch(view.state.tr.insertText('替换'))
    expect(read().state.doc.eq(expected)).toBe(true)
    const afterFirst = read().state.tr.insertText('B').doc
    view.dispatch(view.state.tr.insertText('B'))
    expect(read().state.doc.eq(afterFirst)).toBe(true)
  })
  it('does not project fresh input from a retired layout before replacement', () => {
    const { surface, dispatch, requestRange } = fixture()
    const content = placed([{ from: 5, to: 10, box: box(33, 318) }])
    surface.publish({ publication: 1, revision: 0, sequence: 1, content })
    const view = surface.view!
    surface.invalidate(1)
    view.dispatch(view.state.tr.insertText('!'))
    expect(dispatch).not.toHaveBeenCalled()
    expect(requestRange).toHaveBeenLastCalledWith(expect.objectContaining({ reason: 'layout' }))
    surface.publish({ publication: 2, revision: 0, sequence: 2, content })
    view.dispatch(view.state.tr.insertText('!'))
    expect(dispatch).toHaveBeenCalledTimes(1)
  })

  it('replaces a window without replacing its editor root and keeps the native selection mapped', () => {
    const { surface } = fixture()
    const middle = { from: 5, to: 10, box: box(33, 318) }
    expect(
      surface.publish({ publication: 1, revision: 0, sequence: 1, content: placed([middle]) }),
    ).toBe('applied')
    const view = surface.view!
    const node = view.nodeDOM(0) as HTMLElement
    expect(node.style.top).toBe('318px')
    expect(node.style.left).toBe('33px')
    expect(node.style.width).toBe('120px')
    expect(node.style.height).toBe('22px')
    expect(node.classList.contains('formatted')).toBe(true)
    expect(view.dom.style.height).toBe('1600px')

    view.focus()
    expect(
      surface.publish({
        publication: 1,
        revision: 0,
        sequence: 2,
        content: placed([{ from: 0, to: 5, box: box(33, 280) }, middle]),
      }),
    ).toBe('applied')
    expect(surface.view).toBe(view)
    expect([view.state.selection.anchor, view.state.selection.head]).toEqual([7, 6])
    const native = document.getSelection()!
    expect(view.posAtDOM(native.anchorNode!, native.anchorOffset)).toBe(7)
    expect(view.posAtDOM(native.focusNode!, native.focusOffset)).toBe(6)
  })

  it('writes edits through to the current source and ignores old revisions and older geometry', () => {
    const { surface, dispatch, read } = fixture()
    const content = placed([{ from: 5, to: 10, box: box(30, 400) }])
    expect(surface.publish({ publication: 2, revision: 0, sequence: 2, content })).toBe('applied')
    expect(surface.publish({ publication: 1, revision: 0, sequence: 3, content })).toBe('stale')
    expect(surface.publish({ publication: 2, revision: 0, sequence: 1, content })).toBe('stale')

    const view = surface.view!
    view.dispatch(view.state.tr.insertText('中', 2))
    expect(read().state.doc.child(1).textContent).toBe('D中EF')
    expect(view.state.doc.textContent).toBe('D中EF')
    view.dispatch(view.state.tr.insertText('!', 3))
    expect(read().state.doc.child(1).textContent).toBe('D中!EF')
    expect(view.state.doc.textContent).toBe('D中!EF')
    expect(dispatch).toHaveBeenCalledTimes(2)
    expect(surface.publish({ publication: 3, revision: 0, sequence: 3, content })).toBe('stale')
  })

  it('gives composition its DOM and applies only the newest deferred window on completion', async () => {
    const { surface } = fixture()
    const content = placed([{ from: 5, to: 10, box: box(30, 400) }])
    expect(surface.publish({ publication: 1, revision: 0, sequence: 1, content })).toBe('applied')
    const view = surface.view!
    const node = view.nodeDOM(0) as HTMLElement
    view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    expect(view.composing).toBe(true)
    expect(
      surface.publish({
        publication: 1,
        revision: 0,
        sequence: 3,
        content: placed([{ from: 5, to: 10, box: box(30, 440) }]),
      }),
    ).toBe('deferred')
    expect(
      surface.publish({
        publication: 1,
        revision: 0,
        sequence: 2,
        content: placed([{ from: 5, to: 10, box: box(30, 420) }]),
      }),
    ).toBe('stale')
    expect(view.nodeDOM(0)).toBe(node)
    expect(node.style.top).toBe('400px')
    view.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    await vi.waitFor(() => expect((view.nodeDOM(0) as HTMLElement).style.top).toBe('440px'))
    expect(surface.view).toBe(view)
  })
})
