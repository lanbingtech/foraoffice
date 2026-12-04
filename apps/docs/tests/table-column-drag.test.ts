import { Editor } from '@tiptap/core'
import { columnResizingPluginKey } from '@tiptap/pm/tables'
import { parseDocx } from '@genoffice/docx-engine'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildDocx } from '../../../packages/docx-engine/tests/helpers/build-docx'
import { blocksToPmDoc, pmTableToModel, type PmNode } from '../src/renderer/editor/convert'
import { setColumnLayout } from '../src/renderer/editor/column-layout'
import {
  alignGapHfStrips,
  alignTableGapFills,
  setPageGaps,
} from '../src/renderer/editor/pagination-gaps'
import { editorExtensions } from '../src/renderer/editor/extensions'
import { setTableGridAtCell } from '../src/renderer/editor/table-sizing'
import { dragColumnBorder, tableColumnDragKey } from '../src/renderer/editor/table-column-drag'

// three 4000-twip columns: 266.67px each, 800px in all
const TABLE =
  '<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/></w:tblPr>' +
  '<w:tblGrid><w:gridCol w:w="4000"/><w:gridCol w:w="4000"/><w:gridCol w:w="4000"/></w:tblGrid>' +
  '<w:tr><w:tc><w:p><w:r><w:t>A</w:t></w:r></w:p></w:tc>' +
  '<w:tc><w:p><w:r><w:t>B</w:t></w:r></w:p></w:tc>' +
  '<w:tc><w:p><w:r><w:t>C</w:t></w:r></w:p></w:tc></w:tr>' +
  '<w:tr><w:tc><w:p><w:r><w:t>D</w:t></w:r></w:p></w:tc>' +
  '<w:tc><w:p><w:r><w:t>E</w:t></w:r></w:p></w:tc>' +
  '<w:tc><w:p><w:r><w:t>F</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'

const sum = (widths: number[]) => widths.reduce((total, width) => total + width, 0)

describe('dragColumnBorder (Word border drag)', () => {
  it('trades width between the two neighbouring columns and keeps the table width', () => {
    const widths = dragColumnBorder([200, 200, 200], 0, 50, 624)
    expect(widths).toEqual([250, 150, 200])
    expect(sum(widths)).toBe(600)
    expect(dragColumnBorder([200, 200, 200], 1, -80, 624)).toEqual([200, 120, 280])
  })

  it('stops at the minimum column width on either side of the border', () => {
    expect(dragColumnBorder([200, 200, 200], 0, 500, 624)).toEqual([360, 40, 200])
    expect(dragColumnBorder([200, 200, 200], 0, -500, 624)).toEqual([40, 360, 200])
  })

  it('keeps an existing narrow column at its width until its border moves', () => {
    expect(dragColumnBorder([6, 648, 6], 0, 0, 660)).toEqual([6, 648, 6])
    expect(dragColumnBorder([6, 648, 6], 1, 0, 660)).toEqual([6, 648, 6])
    expect(dragColumnBorder([6, 648, 6], 0, 12, 660)).toEqual([18, 636, 6])
  })

  it('moves the table edge with the last border, never past the content width', () => {
    expect(dragColumnBorder([200, 200, 200], 2, -50, 624)).toEqual([200, 200, 150])
    expect(dragColumnBorder([200, 200, 200], 2, 100, 624)).toEqual([200, 200, 224])
    // an already over-wide grid may shrink but never grow
    expect(dragColumnBorder([300, 300, 300], 2, 50, 624)).toEqual([300, 300, 300])
    expect(dragColumnBorder([300, 300, 300], 2, -50, 624)).toEqual([300, 300, 250])
  })

  it('ignores an out-of-range column', () => {
    expect(dragColumnBorder([200, 200], 5, 50, 624)).toEqual([200, 200])
  })
})

async function openTable(): Promise<{ editor: Editor; cells: number[]; table: HTMLTableElement }> {
  const parsed = await parseDocx(await buildDocx({ bodyXml: TABLE }))
  const element = document.createElement('div')
  document.body.appendChild(element)
  const editor = new Editor({
    element,
    extensions: editorExtensions,
    content: blocksToPmDoc(parsed.blocks) as never,
  })
  editor.view.dom.style.setProperty('--section-content-w', '900px')
  const cells: number[] = []
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === 'docTableCell') cells.push(pos)
  })
  return { editor, cells, table: editor.view.dom.querySelector('table')! }
}

function gridOf(editor: Editor): number[] {
  const model = pmTableToModel(editor.getJSON().content![0] as unknown as PmNode)
  return model.colWidthsTwips!.map((twips) => Math.round(twips / 15))
}

function mouse(type: string, clientX: number, buttons = 1): MouseEvent {
  return new MouseEvent(type, { clientX, buttons, button: 0, bubbles: true, cancelable: true })
}

function press(editor: Editor, clientX: number): boolean {
  const plugin = tableColumnDragKey.get(editor.state)!
  const mousedown = plugin.props.handleDOMEvents!.mousedown!
  return Boolean(mousedown.call(plugin, editor.view, mouse('mousedown', clientX)))
}

/** press on the border the resize plugin is hovering (its handle is the cell pos) */
function pressHandle(editor: Editor, cellPos: number, clientX: number): boolean {
  editor.view.dispatch(editor.state.tr.setMeta(columnResizingPluginKey, { setHandle: cellPos }))
  return press(editor, clientX)
}

describe('Word-style column border drag in the editor', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    document.body.innerHTML = ''
  })

  it('previews and commits the same grid, following the pointer at 150% zoom', async () => {
    const { editor, cells, table } = await openTable()
    const before = gridOf(editor)
    expect(before).toEqual([267, 267, 267])
    // 800 model px drawn 1200 screen px wide (canvas zoom 150%)
    vi.spyOn(table, 'getBoundingClientRect').mockReturnValue({
      width: 1200,
      height: 40,
      top: 0,
      left: 0,
      right: 1200,
      bottom: 40,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    })

    expect(pressHandle(editor, cells[0], 400)).toBe(true)
    // 150 screen px to the left = 100 model px
    window.dispatchEvent(mouse('mousemove', 250))
    const cols = Array.from(table.querySelectorAll('col')).map((col) => col.style.width)
    expect(cols.map((width) => Number.parseFloat(width))).toEqual([
      expect.closeTo(20.83, 1),
      expect.closeTo(45.83, 1),
      expect.closeTo(33.33, 1),
    ])

    window.dispatchEvent(mouse('mouseup', 250, 0))
    const after = gridOf(editor)
    expect(after).toEqual([167, 367, 267])
    // the table keeps its width: only the two neighbours traded space
    expect(sum(after)).toBe(sum(before))
    expect(columnResizingPluginKey.getState(editor.state)?.dragging).toBeFalsy()
    editor.destroy()
  })

  it('keeps a mixed-section table on its sheet and freezes its displayed grid on drop', async () => {
    const { editor, cells, table } = await openTable()
    setColumnLayout(editor.view, [
      { el: table, contentWPx: 620, marginLeftPx: 80, pageDx: 164.4, dx: 0, dy: 0 },
    ])
    // This imported 800px grid is displayed at 620px in its section.
    // jsdom does not resolve the CSS layout, so supply the used box width.
    editor.view.dom.style.setProperty('--section-content-w', '450px')
    table.style.width = '620px'
    vi.spyOn(table, 'getBoundingClientRect').mockReturnValue({ width: 620 } as DOMRect)
    expect(pressHandle(editor, cells[0], 204)).toBe(true)
    window.dispatchEvent(mouse('mousemove', 228))
    table.querySelector('td')!.dispatchEvent(mouse('mouseup', 228, 0))
    await new Promise((resolve) => setTimeout(resolve, 5))

    // Check the replacement NodeView before any pagination pass can repair it.
    const committed = editor.view.dom.querySelector('table')!
    expect(committed.classList.contains('doc-col-block')).toBe(true)
    expect(committed.style.getPropertyValue('--page-cx')).toBe('164.4px')
    const widths = gridOf(editor)
    expect(widths).toEqual([231, 183, 207])
    editor.destroy()
  })

  it('remounts both kinds of table break with their measured paper box before a layout pass', async () => {
    const { editor, table, cells } = await openTable()
    const { view } = editor
    const row = table.rows[0]
    const metrics = {
      marginTop: 96,
      marginBottom: 96,
      marginLeft: 80,
      marginRight: 80,
      pageLeft: 120,
      pageWidth: 816,
    }
    const widgetPos = view.posAtDOM(row.cells[1], 0)
    setPageGaps(view, [
      {
        pos: widgetPos,
        kind: 'cell',
        metrics,
        splitBand: {
          row,
          top: 100,
          height: 220,
          rowOffset: 70,
          rowHeight: 400,
          naturalHeight: 400,
          widgetPos,
        },
      },
      { pos: view.posAtDOM(table.tBodies[0], 1), kind: 'table', cols: 3, metrics },
    ])
    vi.spyOn(HTMLTableRowElement.prototype, 'getBoundingClientRect').mockReturnValue({
      left: 210,
    } as DOMRect)
    alignTableGapFills(view.dom, 1)
    const before = [...table.querySelectorAll<HTMLElement>('.page-gap-paper')]
    expect(before).toHaveLength(2)
    // A model edit (with no drag plugin to repair the geometry) replaces
    // the NodeView and recreates both widgets from the decoration set.
    expect(setTableGridAtCell(cells[0], [254, 279, 267])(view.state, view.dispatch)).toBe(true)
    const papers = [...view.dom.querySelectorAll<HTMLElement>('.page-gap-paper')]
    expect(papers).toHaveLength(2)
    for (const [index, paper] of papers.entries()) {
      expect(paper).not.toBe(before[index])
      expect([paper.style.left, paper.style.width]).toEqual(['-90px', '816px'])
    }
    expect(papers[0].style.top).toBe('70px')
    editor.destroy()
  })

  it('positions fresh running headers, footnotes and watermarks as a table paper remounts', async () => {
    const { editor, table } = await openTable()
    const { view } = editor
    const pos = view.posAtDOM(table.tBodies[0], 1)
    const margins = { marginTop: 96, marginBottom: 96, marginLeft: 120, marginRight: 120 }
    const strip = (bodyLeft?: number) => {
      const el = document.createElement('div')
      el.className = 'page-gap-hf'
      if (bodyLeft !== undefined) {
        el.style.left = '0px'
        el.style.transform = 'none'
        el.style.setProperty('--hf-ml', bodyLeft + 'px')
      }
      return el
    }
    let previous: HTMLElement | undefined
    // Equal page widths use CSS centering, mirrored pages supply independent
    // insets, and a portrait sheet within a wider canvas has its own origin.
    for (const [mode, pageLeft] of [undefined, 0, 164].entries()) {
      const footer = strip(mode ? 210 : undefined)
      const header = strip(mode ? 284 : undefined)
      const watermark = document.createElement('img')
      watermark.dataset.paperX = '232'
      watermark.style.transform = 'translateX(-50%)'
      const notes = document.createElement('div')
      notes.dataset.paperX = '190'
      setPageGaps(view, [
        {
          pos,
          kind: 'table',
          cols: 3,
          metrics: { ...margins, pageLeft, pageWidth: pageLeft === undefined ? undefined : 794 },
          notes,
          hfEls: [footer, header, watermark],
          hfKey: String(mode),
        },
      ])
      expect(footer.isConnected).toBe(true)
      if (previous) expect(previous.isConnected).toBe(false)
      previous = footer
      const x = pageLeft ?? 0
      const expected = [
        mode ? 210 - x + 'px' : '',
        mode ? 284 - x + 'px' : '',
        232 - x + 'px',
        190 - x + 'px',
      ]
      const positions = () => [footer, header, watermark, notes].map((el) => el.style.left)
      expect(positions()).toEqual(expected)
      alignGapHfStrips(view.dom, 96, 1)
      expect(positions()).toEqual(expected)
      expect(watermark.style.transform).toBe('translateX(-50%)')
    }
    editor.destroy()
  })

  it('Escape cancels the drag and restores the table', async () => {
    const { editor, cells, table } = await openTable()
    const styleBefore = table.getAttribute('style')
    const colsBefore = Array.from(table.querySelectorAll('col')).map((col) =>
      col.getAttribute('style'),
    )
    expect(pressHandle(editor, cells[1], 500)).toBe(true)
    window.dispatchEvent(mouse('mousemove', 560))
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(table.getAttribute('style')).toBe(styleBefore)
    expect(
      Array.from(table.querySelectorAll('col')).map((col) => col.getAttribute('style')),
    ).toEqual(colsBefore)
    window.dispatchEvent(mouse('mouseup', 600, 0))
    expect(gridOf(editor)).toEqual([267, 267, 267])
    editor.destroy()
  })

  it('starts an AutoFit Contents drag at the visible column boundaries', async () => {
    const { editor, cells, table } = await openTable()
    table.style.tableLayout = 'auto'
    table.style.width = '660px'
    const cols = table.querySelector('colgroup')!
    cols.replaceChildren()
    vi.spyOn(HTMLTableColElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLTableColElement,
    ) {
      return { width: this === cols.children[1] ? 648 : 6 } as DOMRect
    })
    expect(pressHandle(editor, cells[0], 6)).toBe(true)
    expect(parseFloat(cols.querySelector('col')!.style.width)).toBeCloseTo((6 / 660) * 100)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(cols.children).toHaveLength(0)
    editor.destroy()
  })

  it('leaves the table alone when no resize handle is live', async () => {
    const { editor } = await openTable()
    expect(press(editor, 10)).toBe(false)
    editor.destroy()
  })
})
