import { describe, expect, it } from 'vitest'
import type { EditorView } from '@tiptap/pm/view'
import { sameOtherTableFills } from '../src/renderer/editor/pagination-gaps'
import { gridLayoutSettlement, naturalPreviewHosts } from '../src/renderer/table-preview-projection'
import {
  measureTablePreview,
  fillLineBoxes,
  measureBlocks,
  withNaturalTable,
  type BlockBox,
} from '../src/renderer/pagination'

describe('table grid preview pagination', () => {
  it('settles release, cancellation and later gestures once each without idle preview passes', async () => {
    let passes = 0
    const settle = gridLayoutSettlement(() => {
      passes++
    })
    settle.preview()
    settle.preview()
    await Promise.resolve()
    expect(passes).toBe(0)
    settle.commit()
    settle.finish()
    await Promise.resolve()
    expect(passes).toBe(1)
    settle.preview()
    settle.finish()
    await Promise.resolve()
    expect(passes).toBe(2)
    settle.finish()
    await Promise.resolve()
    expect(passes).toBe(2)
    settle.commit()
    await Promise.resolve()
    expect(passes).toBe(3)
  })

  it('falls back when an added page introduces an unmeasured header story in its section', () => {
    const pm = document.createElement('div')
    const table = pm.appendChild(document.createElement('table'))
    const blocks = [{ el: table, top: 0, height: 120 }]
    const cut = (section: number, variant: 'default' | 'even') => ({
      section,
      lead: { kind: 'block' as const, block: 0 },
      hf: { variant, headerPx: 20, footerPx: 20 },
    })
    const previous = { blocks, cuts: [cut(0, 'default'), cut(1, 'even')] }
    expect(
      naturalPreviewHosts(pm, table, previous, {
        blocks,
        cuts: [...previous.cuts, cut(0, 'default')],
      }),
    ).toEqual([table])
    expect(
      naturalPreviewHosts(pm, table, previous, {
        blocks,
        cuts: [...previous.cuts, cut(0, 'even')],
      }),
    ).toBeUndefined()
  })

  it('allows translated row fills but invalidates a changed downstream table floor', () => {
    const table = document.createElement('table')
    const next = document.createElement('table')
    const layout = (nextTop: number, targetPx: number) => ({
      blocks: [table, next].map((el, i) => ({
        el,
        top: i ? nextTop : 0,
        height: 40,
        tableRows: [{ height: 40 }],
      })),
      fills: [{ blockTop: nextTop, row: 0, targetPx }],
    })
    expect(sameOtherTableFills(table, layout(50, 65), layout(70, 65))).toBe(true)
    expect(sameOtherTableFills(table, layout(50, 65), layout(70, 70))).toBe(false)
    expect(sameOtherTableFills(next, layout(50, 65), layout(70, 70))).toBe(true)
  })
  it('limits natural measurement to its hosts and restores nested scopes on failure', () => {
    const parent = document.createElement('div')
    const table = parent.appendChild(document.createElement('table'))
    const para = parent.appendChild(document.createElement('p'))
    const edits: MutationRecord[] = []
    const observer = new MutationObserver((records) => edits.push(...records))
    const domObserver = {
      start: () => observer.observe(parent, { attributes: true, subtree: true }),
      stop() {
        edits.push(...observer.takeRecords())
        observer.disconnect()
      },
    }
    domObserver.start()
    const view = { domObserver } as unknown as EditorView
    withNaturalTable(
      table,
      () => {
        expect(() =>
          withNaturalTable(
            [table, para],
            () => {
              expect(parent.classList.contains('measuring-natural')).toBe(false)
              expect(para.classList.contains('measuring-natural')).toBe(true)
              throw new Error('interrupted measurement')
            },
            view,
          ),
        ).toThrow('interrupted measurement')
        expect(table.classList.contains('measuring-natural')).toBe(true)
        expect(para.classList.contains('measuring-natural')).toBe(false)
      },
      view,
    )
    expect(table.classList.contains('measuring-natural')).toBe(false)
    expect(edits).toHaveLength(0)
    para.setAttribute('title', 'authored change')
    domObserver.stop()
    expect(edits.map((record) => record.attributeName)).toEqual(['title'])
  })
  it('follows row boundaries through a width trade and restoration at constant table size', () => {
    const el = document.createElement('table')
    el.innerHTML =
      '<colgroup><col><col></colgroup><tbody><tr><td></td></tr><tr><td></td></tr></tbody>'
    el.getBoundingClientRect = () => new DOMRect(0, 0, 100, 100)
    let firstHeight = 40
    el.rows[0].getBoundingClientRect = () => new DOMRect(0, 0, 100, firstHeight)
    el.rows[1].getBoundingClientRect = () => new DOMRect(0, firstHeight, 100, 100 - firstHeight)
    const read = (width: number) => {
      el.querySelector('col')!.style.width = width + '%'
      const b: BlockBox = { top: 0, height: 100, el }
      fillLineBoxes([b], [{ contentHeight: 50, forceBreak: false }], 1)
      return b.tableRows?.map((r) => r.height)
    }
    expect(read(40)).toEqual([40, 60])
    firstHeight = 70
    expect(read(30)).toEqual([70, 30])
    firstHeight = 40
    expect(read(40)).toEqual([40, 60])
  })

  it('preserves adjoining margins, reuses paragraph samples, and measures new row cuts', () => {
    const pm = document.createElement('div')
    pm.innerHTML = '<p>before</p><table><tbody><tr><td>cell</td></tr></tbody></table><p>after</p>'
    const [before, , after] = Array.from(pm.children)
    const table = pm.querySelector('table')!
    let height = 50
    before.getBoundingClientRect = () => new DOMRect(0, 0, 200, 20)
    table.getBoundingClientRect = () => new DOMRect(0, 27, 200, height)
    after.getBoundingClientRect = () => new DOMRect(0, 35 + height, 200, 30)
    const previous = measureBlocks(pm, 0, 1)
    previous.blocks[1].tableRows = [{ height }]
    previous.blocks[2].lineBoxes = [{ offsetInBlock: 0, height: 30 }]
    height += 23
    const local = measureTablePreview(pm, table, 1, previous)!
    const full = measureBlocks(pm, 0, 1)
    expect(local.totalHeight).toBe(full.totalHeight)
    expect(local.blocks.map((b) => [b.top, b.height, b.domHeight, b.spaceAfterPx])).toEqual(
      full.blocks.map((b) => [b.top, b.height, b.domHeight, b.spaceAfterPx]),
    )
    expect(local.blocks[1].tableRows).toBeUndefined()
    expect(local.blocks[2].lineBoxes).toBe(previous.blocks[2].lineBoxes)
    expect(previous.blocks[1].domHeight).toBe(50)
    after.remove()
    expect(measureTablePreview(pm, table, 1, previous)).toBeUndefined()
    pm.appendChild(after)
    previous.blocks[2].floated = true
    after.getBoundingClientRect = () => new DOMRect(0, 35 + height, 200, 30)
    expect(measureTablePreview(pm, table, 1, previous)).toBeUndefined()
  })

  it('needs only the changed table border box, independent of document length', () => {
    const pm = document.createElement('div')
    const table = pm.appendChild(document.createElement('table'))
    let reads = 0
    const rect = (top: number) => {
      reads++
      return new DOMRect(0, top, 120, 20)
    }
    table.getBoundingClientRect = () => rect(0)
    const blocks: BlockBox[] = [{ el: table, top: 0, domHeight: 15, height: 15, fixedWidthPx: 120 }]
    for (let i = 0; i < 963; i++) {
      const el = pm.appendChild(document.createElement('p'))
      const top = 15 + i * 20
      el.getBoundingClientRect = () => rect(top + 5)
      blocks.push({ el, top, domHeight: 20, height: 20, widthPx: 120 })
    }
    const result = measureTablePreview(pm, table, 1, { blocks, totalHeight: 19275, floats: [] })
    expect(result?.totalHeight).toBe(19280)
    expect(reads).toBe(1)
  })
})
