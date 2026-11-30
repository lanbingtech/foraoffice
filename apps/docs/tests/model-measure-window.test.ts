import { Editor } from '@tiptap/core'
import { EditorState, Plugin } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { describe, expect, it, vi } from 'vitest'
import { editorExtensions } from '../src/renderer/editor/extensions'
import { createModelMeasureWindow } from '../src/renderer/editor/model-measure-window'
import { setPageGaps } from '../src/renderer/editor/pagination-gaps'
import {
  commitTypographyWidth,
  observeTypographyWidth,
} from '../src/renderer/editor/typography-width'

describe('model measurement window', () => {
  it('commits one paper width before the next animation frame, in view installation order', () => {
    const paper = document.createElement('div')
    const owner = document.createElement('div')
    let width = 600
    Object.defineProperty(paper, 'offsetWidth', { get: () => width })
    const calls: string[] = []
    const stopCjk = observeTypographyWidth(paper, () => calls.push('cjk'))
    const stopTabs = observeTypographyWidth(paper, () => calls.push('tabs'))
    const stopOwner = observeTypographyWidth(owner, () => calls.push('owner'))
    try {
      commitTypographyWidth(paper)
      commitTypographyWidth(paper)
      expect(calls).toEqual(['cjk', 'tabs'])
      width++
      stopCjk()
      commitTypographyWidth(paper)
      expect(calls).toEqual(['cjk', 'tabs', 'tabs'])
    } finally {
      stopCjk()
      stopTabs()
      stopOwner()
    }
  })

  it('leaves committed page paper and its owned DOM in the active editor', () => {
    const owner = new Editor({
      element: document.createElement('div'),
      extensions: editorExtensions,
      content: { type: 'doc', content: [{ type: 'docParagraph' }, { type: 'docParagraph' }] },
    })
    const footer = document.createElement('footer')
    const notes = document.createElement('aside')
    const first = document.createElement('header')
    const view = owner.view
    setPageGaps(
      view,
      [
        {
          el: view.dom.children[1] as HTMLElement,
          metrics: { marginTop: 80, marginBottom: 80, marginLeft: 80, marginRight: 80 },
          hfEls: [footer],
          notes,
        },
      ],
      { els: [first], key: 'first' },
    )
    const paper = footer.parentElement
    expect(paper?.contains(notes)).toBe(true)
    expect(view.dom.contains(first)).toBe(true)
    const measurement = createModelMeasureWindow(document.createElement('div'), owner.state)
    try {
      const local = measurement.render(0, 2).view.dom
      expect(local.children).toHaveLength(2)
      expect(view.dom.contains(first)).toBe(true)
      expect(view.dom.contains(footer)).toBe(true)
      expect(notes.parentElement).toBe(paper)
      expect(footer.parentElement).toBe(paper)
    } finally {
      measurement.destroy()
      owner.destroy()
    }
  })

  it('constructs only the requested source blocks with the Docs schema and node views', () => {
    const owner = new Editor({ element: null, extensions: editorExtensions })
    const { schema } = owner
    const blocks = Array.from({ length: 1000 }, (_, i) =>
      schema.nodes.docParagraph.create(null, schema.text(String(i))),
    )
    const equation = schema.nodes.docInlineMath.create({
      mathml: '<math><mi>x</mi></math>',
      text: 'x',
    })
    blocks[992] = schema.nodes.docParagraph.create(null, equation)
    const source = EditorState.create({ doc: schema.topNodeType.create(null, blocks) })
    const host = document.createElement('div')
    const window = createModelMeasureWindow(host, source, {
      attributes: { class: 'doc-page' },
      nodeViews: owner.extensionManager.nodeViews,
      markViews: owner.extensionManager.markViews,
    })
    try {
      const { view, sourceFrom, sourceTo } = window.render(990, 994)
      expect(view.state.doc.childCount).toBe(4)
      expect(view.state.doc.child(2)).toBe(blocks[992])
      expect(view.dom.children).toHaveLength(4)
      expect(view.dom.classList.contains('doc-page')).toBe(true)
      expect(view.dom.querySelector('math mi')?.textContent).toBe('x')
      expect(source.doc.nodeAt(sourceFrom)).toBe(blocks[990])
      expect(source.doc.nodeAt(sourceTo)).toBe(blocks[994])
      expect(view.editable).toBe(false)
      window.render(0, 1)
      expect(host.children).toHaveLength(1)
      expect(host.textContent).toBe('0')
      expect(window.render.bind(window, 1, 1001)).toThrow(RangeError)
    } finally {
      window.destroy()
      owner.destroy()
    }
    expect(host.children).toHaveLength(0)
  })

  it('maps source decorations and side-sensitive boundary widgets without running owner plugin views', () => {
    const owner = new Editor({ element: null, extensions: editorExtensions })
    const { schema } = owner
    const block = (s: string) => schema.nodes.docParagraph.create(null, schema.text(s))
    const blocks = ['left', 'middle', 'right'].map(block)
    const doc = schema.topNodeType.create(null, blocks)
    const from = blocks[0].nodeSize
    const to = from + blocks[1].nodeSize
    const widget = (pos: number, side: number, label: string) =>
      Decoration.widget(pos, () => document.createTextNode(label), { side })
    const decorations = vi.fn((state: EditorState) => {
      expect(state.doc).toBe(doc)
      return DecorationSet.create(state.doc, [
        Decoration.inline(1, to + 2, { class: 'marked' }),
        Decoration.node(from, to, { class: 'center' }),
        widget(from, -1, 'outside-left'),
        widget(from, 1, '['),
        widget(to, -1, ']'),
        widget(to, 1, 'outside-right'),
      ])
    })
    const pluginView = vi.fn(() => ({}))
    const plugin = new Plugin({ props: { decorations }, view: pluginView })
    const source = EditorState.create({ doc, plugins: [plugin] })
    const window = createModelMeasureWindow(document.createElement('div'), source)
    try {
      const { view } = window.render(1, 2)
      expect(view.dom.querySelector('p.center .marked')?.textContent).toBe('middle')
      expect(view.dom.textContent).toBe('[middle]')
      const next = window.render(0, 1)
      expect(next.view.dom.textContent).toBe('leftoutside-left')
      expect(view.isDestroyed).toBe(true)
      expect(decorations).toHaveBeenCalledTimes(1)
      expect(pluginView).not.toHaveBeenCalled()
    } finally {
      window.destroy()
      owner.destroy()
    }
  })
})
