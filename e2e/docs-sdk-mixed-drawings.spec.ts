import { GROUPED_DRAWING_WITH_FALLBACK } from '../packages/docx-engine/tests/helpers/grouped-drawing'
import { readFile, writeFile } from 'node:fs/promises'
import { test, expect, type Page } from '@playwright/test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createDocsHttpMcpServer } from '../apps/docs/src/services/docs-http-mcp'

import type { DocsEditorHandle } from '../apps/docs/src/renderer/embedded'
import type { DocsQueryResult } from '../apps/docs/src/shared/document-query'
import { buildDocx, TINY_PNG_BASE64 } from '../packages/docx-engine/tests/helpers/build-docx'
import {
  buildAnchoredTextboxParagraphXml,
  inlinePictureDrawingXml,
  parseDocx,
} from '../packages/docx-engine/src'
import { withCommentEditor } from './docs-comment-fixture'

type MixedHost = Window & { editor: DocsEditorHandle; saved: ArrayBuffer }

const shape = (text: string, id: number) =>
  buildAnchoredTextboxParagraphXml({
    anchor: 'paragraph',
    wrap: 'none',
    xEmu: 250000,
    yEmu: 250000,
    widthEmu: 1360000,
    heightEmu: 440000,
    fillHex: 'EEEEEE',
    zOrder: 3,
    insetsEmu: { l: 0, r: 0, t: 0, b: 0 },
    id,
    paragraphs: [{ runs: [{ text }] }],
  })
const mixed = (text: string, id: number) =>
  shape(text, id).replace(
    /<\/w:p>$/,
    () =>
      '<w:r>' +
      inlinePictureDrawingXml({ rId: 'rId10', docPrId: id + 1, widthPx: 304, heightPx: 172 }) +
      '</w:r></w:p>',
  )
test('cut follows a new caret in a table and the body after save', async () => {
  const table =
    '<w:tbl><w:tblPr><w:tblW w:w="7000" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="7000"/></w:tblGrid><w:tr><w:tc><w:tcPr><w:tcW w:w="7000" w:type="dxa"/></w:tcPr>' +
    '<w:p><w:r><w:t>Cell target</w:t></w:r></w:p>' +
    '</w:tc></w:tr></w:tbl>'
  const bytes = await buildDocx({
    bodyXml:
      mixed('Body label', 10) + '<w:p><w:r><w:t>Body target</w:t></w:r></w:p>' + table + '<w:p/>',
    withImage: true,
  })
  await withCommentEditor(
    Buffer.from(bytes),
    async (page) => {
      const box = page.locator('.doc-page .doc-textbox').filter({ hasText: 'Body label' })
      const picture = page.locator('.doc-page img.doc-inline-img')
      const cell = page.locator('.doc-page td').first()
      await box.click()
      await page.keyboard.press(cmdKey + '+x')
      await expect(box).toHaveCount(0)
      await cell.getByText('Cell target', { exact: true }).click()
      await page.keyboard.press(cmdKey + '+v')
      await expect(cell.locator('.doc-textbox')).toHaveCount(1, { timeout: 2100 })
      await expect(picture).toHaveCount(1)
      await picture.click({ position: { x: 240, y: 105 } })
      await page.keyboard.press(cmdKey + '+x')
      await expect(picture).toHaveCount(0)
      const dest = page.getByText('Body target', { exact: true }).first()
      await dest.click()
      await page.keyboard.press('End')
      await page.keyboard.press(cmdKey + '+v')
      await expect(
        page
          .locator('.doc-page p')
          .filter({ hasText: 'Body target' })
          .locator('img.doc-inline-img'),
      ).toHaveCount(1, { timeout: 2500 })
      const saved = await saveBytes(page, 'new-location')
      const destination = saved.blocks.find((b) => b.table)!.table!.rows[0][0]
      expect(destination.anchoredBoxes?.[0].paras[0].runs[0].text).toBe('Body label')
      expect(destination.paras[0]).toBe('Cell target')
      expect(
        saved.blocks
          .find((b) => b.runs?.some((r) => r.text === 'Body target'))
          ?.runs?.filter((r) => r.image),
      ).toHaveLength(1)
      expect(
        await page.evaluate(() => (window as unknown as MixedHost).editor.documents.open()),
      ).toBe(true)
      await expect(cell.locator('.doc-textbox')).toContainText('Body label')
      await usingHost(page, async ({ query, tool, client }) => {
        const text = (await query('objects')).find((i) => i.format?.object?.text === 'Body label')!
        const paragraphs = await query('paragraphs')
        const end = paragraphs.find((i) => i.html.includes('Body target'))!
        const op = { op: 'moveDrawing', target: { engine: text.target }, destination: end.target }
        const stale = await client.callTool({
          name: 'apply_ops',
          arguments: {
            ops: [{ ...op, destination: { ...end.target, revision: end.target.revision + 1 } }],
          },
        })
        expect(stale.isError).toBe(true)
        await tool('apply_ops', { dryRun: true, ops: [op] })
        await expect(cell.locator('.doc-textbox')).toHaveCount(1)
        await tool('apply_ops', { ops: [op] })
        await expect(cell.locator('.doc-textbox')).toHaveCount(0)
        await expect(page.locator('.doc-page .doc-textbox')).toContainText('Body label')
        const result = await saveBytes(page, 'mcp-relocated')
        expect(
          result.blocks.find((b) => b.table)!.table!.rows[0][0].anchoredBoxes ?? [],
        ).toHaveLength(0)
        const moved = result.blocks.find((b) =>
          b.textboxes?.some((b) => b.paras[0].runs[0].text === 'Body label'),
        )!
        expect(moved.originalXml).toContain('Body target')
        expect(moved.strayRuns?.some((r) => !!r.image)).toBe(true)
      })
    },
    false,
    TINY_PNG_BASE64,
  )
})

test('MCP moves the addressed picture into a table paragraph between two characters atomically', async () => {
  const table =
    '<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="7200"/></w:tblGrid><w:tr><w:tc><w:p><w:r><w:t>AB</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'
  const data = await buildDocx({ withImage: true, bodyXml: mixed('Static', 44) + table + '<w:p/>' })
  await withCommentEditor(
    Buffer.from(data),
    async (page) => {
      await usingHost(page, async ({ query, client, tool }) => {
        const a = (await query('images')).find((i) =>
          i.supportedOperations.includes('moveDrawing'),
        )!
        const cell = (await query('paragraphs')).find((i) => i.html.includes('AB'))!
        const move = {
          op: 'moveDrawing',
          target: { engine: a.target },
          destination: cell.target,
          offset: 1,
          deleteStructures: a.structures!.map((s) => s.id),
        }
        const wrong = await client.callTool({
          name: 'apply_ops',
          arguments: { ops: [{ ...move, offset: 33 }] },
        })
        expect(wrong.isError).toBe(true)
        await expect(page.locator('.doc-drawing-objects img.doc-inline-img')).toHaveCount(1)
        await tool('apply_ops', { ops: [move] })
        await expect(page.locator('td img.doc-inline-img')).toHaveCount(1, { timeout: 3000 })
        const saved = await saveBytes(page, 'mcp-picture-cell')
        expect(saved.blocks[0].textboxes).toHaveLength(1)
        expect(saved.blocks[0].originalXml).not.toContain('<pic:pic')
        const table = saved.blocks.find((b) => b.table)!.table!
        const runList = table.rows[0][0].richParas![0].runs
        expect(runList.map((r) => (r.image ? 'image' : r.text))).toEqual(['A', 'image', 'B'])
      })
    },
    false,
    TINY_PNG_BASE64,
  )
})

test('cut from a cell to a body paragraph preserves native editing and history', async () => {
  const paragraph = (text: string) => '<w:p><w:r><w:t>' + text + '</w:t></w:r></w:p>'
  const rows = mixed('From cell', 36)
  const bytes = await buildDocx({
    withImage: true,
    bodyXml:
      paragraph('Dest paragraph') +
      '<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="7000"/></w:tblGrid><w:tr><w:tc>' +
      rows +
      paragraph('After source') +
      '</w:tc></w:tr><w:tr><w:tc>' +
      paragraph('Second cell') +
      '</w:tc></w:tr></w:tbl><w:p/>',
  })
  await withCommentEditor(
    Buffer.from(bytes),
    async (page) => {
      const first = page.locator('.doc-page td').first()
      const second = page.locator('.doc-page td').nth(1)
      const dest = page.getByText('Dest paragraph', { exact: true }).first()
      const moved = page.locator('.doc-page .doc-protected .doc-textbox')
      await first.locator('.doc-textbox').click({ timeout: 3000 })
      await page.keyboard.press(cmdKey + '+x')
      await expect(first.locator('.doc-textbox')).toHaveCount(0)
      await dest.click()
      await page.keyboard.press(cmdKey + '+v')
      await expect(moved).toHaveCount(1, { timeout: 3000 })
      await expect(first.locator('.doc-textbox')).toHaveCount(0)
      await page.keyboard.press(cmdKey + '+z')
      await expect(moved).toHaveCount(0, { timeout: 3000 })
      await page.keyboard.press(cmdKey + '+z')
      await expect(first.locator('.doc-textbox')).toHaveCount(1, { timeout: 3000 })
      await page.keyboard.press(cmdKey + '+Shift+z')
      await page.keyboard.press(cmdKey + '+Shift+z')
      await expect(first.locator('.doc-textbox')).toHaveCount(0)
      await expect(moved).toHaveCount(1)
      await first.locator('img.doc-inline-img').click({ position: { x: 224, y: 100 } })
      await page.keyboard.press(cmdKey + '+x')
      await second.getByText('Second cell', { exact: true }).click()
      await page.keyboard.press(cmdKey + '+v')
      await expect(first.locator('img.doc-inline-img')).toHaveCount(0)
      await expect(second.locator('img.doc-inline-img')).toHaveCount(1, { timeout: 2500 })
      await usingHost(page, async ({ query, tool }) => {
        const box = (await query('objects')).find(
          (obj) => obj.format?.object?.text === 'From cell',
        )!
        expect(box.target.expectedType).toBe('docProtected')
        await tool('apply_ops', {
          ops: [{ op: 'setShapeText', target: { engine: box.target }, text: 'Moved to body' }],
        })
        const saved = await saveBytes(page, 'back-to-body')
        const table = saved.blocks.find((b) => b.table)!.table!
        expect(table.rows[0][0].anchoredBoxes ?? []).toHaveLength(0)
        expect(
          table.rows[0][0].richParas?.flatMap((p) => p.runs.filter((r) => r.image)) ?? [],
        ).toHaveLength(0)
        expect(table.rows[1][0].richParas?.[0].runs.filter((r) => r.image)).toHaveLength(1)
        expect(saved.blocks[0].textboxes?.[0].paras[0].runs[0].text).toBe('Moved to body')
        expect(saved.blocks[0].originalXml).toContain('Dest paragraph')
      })
    },
    false,
    TINY_PNG_BASE64,
  )
})

test('body and native table drawing isolation without local files', async () => {
  const table =
    '<w:tbl><w:tblPr><w:tblW w:w="7000" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="7000"/></w:tblGrid><w:tr><w:tc><w:tcPr><w:tcW w:w="7000" w:type="dxa"/></w:tcPr>' +
    mixed('Table box', 50) +
    '</w:tc></w:tr></w:tbl>'
  const bytes = await buildDocx({
    bodyXml: mixed('Body label', 10) + table + '<w:p/>',
    withImage: true,
  })
  await withCommentEditor(
    Buffer.from(bytes),
    async (page) => {
      const host = page
        .locator('.doc-page .doc-protected')
        .filter({ hasText: 'Body label' })
        .first()
      const picture = host.locator('img.doc-inline-img')
      const box = host.locator('.doc-textbox')
      const label = page.locator('.doc-page .doc-cell-boxes .doc-textbox').first()
      await expect(label).toBeVisible()
      await picture.click({ position: { x: 234, y: 91 } })
      await page.keyboard.press(cmdKey + '+x')
      await expect(picture).toHaveCount(0)
      await expect(box).toHaveCount(1)
      await page.keyboard.press(cmdKey + '+v')
      await expect(picture).toHaveCount(1)
      await picture.click({ position: { x: 234, y: 91 } })
      await page.getByText('Home', { exact: true }).first().click({ timeout: 3500 })
      await page
        .getByRole('button', { name: /^Cut\b/ })
        .first()
        .click({ timeout: 4000 })
      await expect(picture).toHaveCount(0, { timeout: 2500 })
      await expect(box).toHaveCount(1)
      await page.keyboard.press(cmdKey + '+z')
      await expect(picture).toHaveCount(1)
      await box.click()
      await page.keyboard.press(cmdKey + '+x')
      await expect(page.locator('.doc-page').getByText('Body label', { exact: true })).toHaveCount(
        0,
      )
      await expect(page.locator('.doc-page .doc-textbox-stray img.doc-inline-img')).toHaveCount(1)
      await page.keyboard.press(cmdKey + '+v')
      await expect(box).toHaveCount(1)
      const tableImage = page.locator('.doc-page td img.doc-inline-img').first()
      await tableImage.click({ position: { x: 244, y: 100 } })
      await expect(page.locator('td .doc-inline-pic.ProseMirror-selectednode')).toHaveCount(1)
      await page.keyboard.press(cmdKey + '+x')
      await expect(tableImage).toHaveCount(0, { timeout: 3500 })
      await expect(label).toContainText('Table box')
      await page.keyboard.press(cmdKey + '+z')
      await expect(tableImage).toHaveCount(1)
      await label.click()
      await expect(page.locator('.doc-cell-boxes.ProseMirror-selectednode')).toHaveCount(1)
      await page.keyboard.press('Delete')
      await expect(label).toHaveCount(0)
      await expect(page.locator('.doc-page .doc-textbox-stray img.doc-inline-img')).toHaveCount(1)
      await expect(page.locator('.doc-page td img.doc-inline-img')).toHaveCount(1)
      await page.keyboard.press(cmdKey + '+z')
      await expect(label).toHaveCount(1)
      await tableImage.click({ position: { x: 244, y: 100 } })
      await expect(page.locator('td .doc-inline-pic.ProseMirror-selectednode')).toHaveCount(1, {
        timeout: 2000,
      })
      await page.getByText('Replace Picture', { exact: true }).first().click({ timeout: 4000 })
      await expect(page.locator('td .doc-img-crop')).toHaveCount(1)
      await expect(label).toContainText('Table box')
      await expect(picture).toHaveCount(1)
      await page.keyboard.press(cmdKey + '+z')
      await expect(page.locator('td .doc-img-crop')).toHaveCount(0)
      await usingHost(page, async ({ query, tool }) => {
        const tableBox = (await query('objects')).find(
          (it) => it.format?.object?.text === 'Table box',
        )!
        expect(tableBox.target.expectedType).toBe('docCellBoxes')
        const tablePic = (await query('images')).find(
          (it) => it.blockIndex === tableBox.blockIndex,
        )!
        expect(tablePic.supportedOperations).toContain('replaceImage')
        const ops = [
          { op: 'setShapeText', target: { engine: tableBox.target }, text: 'Table saved' },
          { op: 'setImageProperties', target: { engine: tablePic.target }, widthPx: 155 },
        ]
        await tool('apply_ops', { ops })
        const result = await saveBytes(page, 'native-cell')
        const cell = result.blocks.find((b) => b.table)!.table!.rows[0][0]
        expect(cell.anchoredBoxes?.[0].paras[0].runs[0].text).toBe('Table saved')
        expect(cell.richParas![0].runs.find((r) => r.image)?.image?.widthPx).toBeCloseTo(155)
        expect(result.blocks[0].strayRuns?.find((r) => r.image)?.image?.widthPx).toBeCloseTo(304)
        await page.mouse.click(22, 270)
        expect(
          await page.evaluate(() => (window as unknown as MixedHost).editor.documents.open()),
        ).toBe(true)
        await expect(label).toContainText('Table saved')
        await expect(picture).toBeVisible()
      })
    },
    true,
    TINY_PNG_BASE64,
  )
})

test('a table overlay is movable, resizable and rotatable independently of adjacent native shapes', async () => {
  const draw = (text: string, id: number, offset: number) =>
    buildAnchoredTextboxParagraphXml({
      anchor: 'paragraph',
      wrap: 'none',
      xEmu: offset,
      yEmu: 220000,
      widthEmu: 1460000,
      heightEmu: 452000,
      fillHex: 'eeeeee',
      zOrder: 4,
      insetsEmu: { l: 0, r: 0, t: 0, b: 0 },
      id,
      paragraphs: [{ runs: [{ text }] }],
    })
  const group = draw('Left', 24, 260000).replace(/<\/w:p>$/, () =>
    draw('Right', 42, 2190000).replace(/^<w:p[^>]*>/, ''),
  )
  const pic = inlinePictureDrawingXml({ rId: 'rId10', docPrId: 22, widthPx: 480, heightPx: 177 })
  const data = await buildDocx({
    withImage: true,
    bodyXml:
      '<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="7400"/></w:tblGrid><w:tr><w:tc>' +
      group.replace(/<\/w:p>$/, () => '<w:r>' + pic + '</w:r></w:p>') +
      '</w:tc></w:tr></w:tbl><w:p/>',
  })
  const original = (await parseDocx(data)).blocks[0].table!.rows[0][0]
  await withCommentEditor(
    Buffer.from(data),
    async (page) => {
      const host = page.locator('.doc-page .doc-cell-boxes').first()
      const box = host.locator('.box-rotator').nth(1)
      const text = box.locator('.doc-textbox')
      await expect(text).toContainText('Right')
      await text.hover()
      await expect(host.locator('.box-resize-handle').first()).toHaveCSS('pointer-events', 'none')
      const drag = async (target: typeof text, dx: number, dy: number) => {
        const rect = (await target.boundingBox())!
        const x = rect.x + rect.width / 2,
          y = rect.y + rect.height / 2
        await page.mouse.move(x, y)
        await page.mouse.down()
        await page.mouse.move(x + dx, y + dy, { steps: 6 })
        await page.mouse.up()
      }
      const originalRect = (await text.boundingBox())!
      await drag(text, 12, 18)
      await expect
        .poll(async () => Math.round((await text.boundingBox())!.x - originalRect.x), {
          timeout: 2300,
        })
        .toBe(12)
      await expect
        .poll(async () => Math.round((await text.boundingBox())!.y - originalRect.y))
        .toBe(18)
      await drag(box.locator('.box-resize-handle'), 22, 9)
      await expect
        .poll(async () => Math.round((await text.boundingBox())!.width - originalRect.width))
        .toBe(22)
      await expect(box.locator('.box-rotate-handle')).toHaveCSS('pointer-events', 'auto', {
        timeout: 2500,
      })
      await drag(box.locator('.box-rotate-handle'), 85, 39)
      const saved = await saveBytes(page, 'geometry-cell')
      const cell = saved.blocks[0].table!.rows[0][0]
      expect(cell.anchoredBoxes?.[0]).toEqual(original.anchoredBoxes?.[0])
      const edited = cell.anchoredBoxes![1]
      const source = original.anchoredBoxes![1]
      expect(edited.widthPx).toBe(source.widthPx! + 22)
      expect(edited.heightPx).toBe(source.heightPx! + 9)
      expect(edited.rotDeg).toBeGreaterThan(30)
      expect(edited.offsetXEmu).toBe((source.offsetXEmu ?? 0) + 12 * 9525)
      expect(edited.offsetYEmu).toBe((source.offsetYEmu ?? 0) + 18 * 9525)
      expect(cell.richParas?.[0].runs.find((r) => r.image)?.image?.widthPx).toBeCloseTo(480)
    },
    false,
    TINY_PNG_BASE64,
  )
})

async function groupFixture() {
  const group = GROUPED_DRAWING_WITH_FALLBACK.replace(
    '<wp:inline>',
    '<wp:anchor relativeHeight="1" behindDoc="0" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="column"><wp:posOffset>0</wp:posOffset></wp:positionH><wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>',
  )
    .replace('</wp:inline>', '</wp:anchor>')
    .replace('<wp:docPr', '<wp:wrapNone/><wp:docPr')

  const inline = inlinePictureDrawingXml({
    rId: 'rId10',
    docPrId: 184,
    widthPx: 602,
    heightPx: 365,
  })
  return buildDocx({
    withImage: true,
    bodyXml:
      group.replace(/<\/w:p>$/, () => '<w:r>' + inline + '</w:r></w:p>') +
      '<w:p><w:r><w:t>Destination</w:t></w:r></w:p><w:p/>',
  })
}

test('a native group moves together and keeps its anchor, fallback and all members', async () => {
  const bytes = await groupFixture()
  const original = (await parseDocx(bytes)).blocks[0].textboxes!
  await withCommentEditor(
    Buffer.from(bytes),
    async (page) => {
      const source = page.locator('.doc-page .doc-protected-drawing-group').first()
      await source.locator('.doc-textbox').first().hover()
      const handle = source.locator('.doc-move-handle[data-drawing-group]').first()
      await handle.click({ timeout: 3000 })
      await page.keyboard.press(cmdKey + '+x')
      await expect(page.locator('.doc-page .doc-textbox')).toHaveCount(0)
      const dest = page.getByText('Destination', { exact: true }).first()
      await dest.click()
      await page.keyboard.type('edited ')
      await page.keyboard.press(cmdKey + '+v')
      await expect(page.locator('.doc-page .doc-textbox')).toHaveCount(original.length, {
        timeout: 3300,
      })
      const saved = await saveBytes(page, 'relocated-group')
      const block = saved.blocks.find((b) => b.originalXml?.includes('Destination'))!
      expect(block.originalXml).toContain('edited ')
      expect(block.originalXml).toContain('<v:group')
      expect(block.textboxes?.map((b) => b.shapeId)).toEqual(original.map((b) => b.shapeId))
      expect(saved.blocks.filter((b) => b.originalXml?.includes('<wpg:wgp'))).toHaveLength(1)
      expect(saved.blocks[0].originalXml).toContain('<pic:pic')
      expect(saved.blocks[0].originalXml).not.toContain('<v:group')
    },
    false,
    TINY_PNG_BASE64,
  )
})

test('group deletion uses the exact native occurrence and preserves adjacent pictures', async () => {
  const bytes = await groupFixture()
  await withCommentEditor(
    Buffer.from(bytes),
    async (page) => {
      await usingHost(page, async ({ query, client, tool }) => {
        const all = await query('objects')
        const first = all[0]
        expect(first.supportedOperations).toContain('deleteDrawing')
        const invalid = await client.callTool({
          name: 'apply_ops',
          arguments: {
            ops: [
              { op: 'deleteDrawing', target: { engine: first.target } },
              { op: 'setShapeText', target: { engine: first.target }, text: 'Removed' },
            ],
          },
        })
        expect(invalid.isError).toBe(true)
        expect(await query('objects')).toHaveLength(all.length)
        const ops = [{ op: 'deleteDrawing', target: { engine: first.target }, group: true }]
        await tool('apply_ops', { dryRun: true, ops })
        expect(await query('objects')).toHaveLength(all.length)
        await tool('apply_ops', { ops })
        expect(await query('objects')).toHaveLength(0)
        const stored = await saveBytes(page, 'native-group')
        expect(stored.blocks[0].originalXml).toContain('<pic:pic')
        expect(stored.blocks[0].originalXml).not.toMatch(/<wpg:wgp|<v:group/)
        expect(
          await page.evaluate(() => (window as unknown as MixedHost).editor.documents.open()),
        ).toBe(true)
        await expect(page.locator('.doc-page .doc-textbox')).toHaveCount(0)
        await expect(
          page.locator('.doc-page img.doc-inline-img,.doc-page img.doc-protected-img'),
        ).toHaveCount(1)
      })
    },
    true,
    TINY_PNG_BASE64,
  )
})

test('embedded picture and native textbox edits survive HTTP MCP operations and reopen', async () => {
  const anchor = buildAnchoredTextboxParagraphXml({
    anchor: 'paragraph',
    wrap: 'none',
    xEmu: 125000,
    yEmu: 130000,
    widthEmu: 1450000,
    heightEmu: 460000,
    fillHex: 'EEEEEE',
    insetsEmu: { l: 0, r: 0, t: 0, b: 0 },
    zOrder: 5,
    id: 9,
    paragraphs: [{ runs: [{ text: 'Overlay' }] }],
  })
  const inline = inlinePictureDrawingXml({ rId: 'rId10', docPrId: 14, widthPx: 400, heightPx: 260 })
  const bytes = await buildDocx({
    withImage: true,
    bodyXml: anchor.replace(/<\/w:p>$/, () => '<w:r>' + inline + '</w:r></w:p>'),
  })
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=='
  await withCommentEditor(
    Buffer.from(bytes),
    async (page) => {
      await usingHost(page, async ({ client, tool, query }) => {
        const picture = page.locator('.doc-page .doc-textbox-stray img.doc-inline-img').first()
        await picture.click({ position: { x: 310, y: 120 } })
        await expect(page.locator('.doc-inline-pic.ProseMirror-selectednode')).toBeVisible()
        const button = page.getByText('Replace Picture', { exact: true }).first()
        await expect(button).toBeVisible()
        await button.click()
        const cropped = page.locator('.doc-textbox-stray .doc-img-crop')
        await expect(cropped).toHaveCount(1)
        await page.keyboard.press('ControlOrMeta+z')
        await expect(cropped).toHaveCount(0)
        await page.keyboard.press('ControlOrMeta+Shift+z')
        await expect(cropped).toHaveCount(1)
        const label = page.locator('.doc-textbox-editor').filter({ hasText: 'Overlay' }).first()
        await label.dblclick()
        await expect(label).toBeFocused()
        await page.keyboard.type('Edited')
        await page.mouse.click(20, 240)
        const [shape] = await query('objects')
        expect(shape.supportedOperations).toContain('setShapeText')
        expect(shape.format?.object?.text).toContain('Edited')
        const [image] = await query('images')
        expect(image.supportedOperations).toContain('replaceImage')
        const media = await client.callTool({
          name: 'read_document_media',
          arguments: { mediaRef: image.mediaRef },
        })
        expect(media.content).toEqual(
          expect.arrayContaining([expect.objectContaining({ type: 'image', data: png })]),
        )
        await tool('apply_ops', {
          dryRun: true,
          ops: [
            { op: 'setShapeText', target: { engine: shape.target }, text: 'Preview' },
            { op: 'setImageProperties', target: { engine: image.target }, widthPx: 120 },
          ],
        })
        expect((await query('objects'))[0].format?.object?.text).toContain('Edited')
        expect((await query('images'))[0].imageLayout?.widthPx).toBeCloseTo(400)
        const replacement = 'data:image/png;base64,' + TINY_PNG_BASE64
        const invalid = await client.callTool({
          name: 'apply_ops',
          arguments: {
            ops: [
              { op: 'setShapeText', target: { engine: shape.target }, text: 'Must roll back' },
              {
                op: 'replaceImage',
                target: { engine: image.target },
                dataUrl: 'data:image/png;base64,AAAA',
              },
            ],
          },
        })
        expect(invalid.isError).toBe(true)
        expect((await query('objects'))[0].format?.object?.text).toContain('Edited')
        await tool('apply_ops', {
          ops: [
            { op: 'setShapeText', target: { engine: shape.target }, text: 'Verified label' },
            { op: 'setShapeFormat', target: { engine: shape.target }, rotationDegrees: 30 },
            { op: 'setImageProperties', target: { engine: image.target }, widthPx: 350 },
            {
              op: 'replaceImage',
              target: { engine: image.target },
              dataUrl: replacement,
            },
          ],
        })
        const stale = await client.callTool({
          name: 'apply_ops',
          arguments: {
            ops: [{ op: 'setShapeText', target: { engine: shape.target }, text: 'Stale' }],
          },
        })
        expect(stale.isError).toBe(true)
        expect(
          await page.evaluate(() => (window as unknown as MixedHost).editor.documents.save()),
        ).toBe(true)
        const saved = await page.evaluate(() =>
          Array.from(new Uint8Array((window as unknown as MixedHost).saved)),
        )
        const result = await parseDocx(Uint8Array.from(saved), { editableInlinePictures: true })
        const block = result.blocks[0]
        expect(block.textboxes?.[0].paras[0].runs.map((r) => r.text).join('')).toBe(
          'Verified label',
        )
        expect(block.textboxes?.[0].rotDeg).toBe(30)
        const pic = block.strayRuns?.find((r) => r.image)?.image
        expect(pic?.widthPx).toBeCloseTo(350)
        expect(pic?.dataUrl).toBe(replacement)
        expect(pic?.crop?.t).toBeCloseTo(0.175, 2)
        expect(
          await page.evaluate(() => (window as unknown as MixedHost).editor.documents.open()),
        ).toBe(true)
        await expect(
          page.locator('.doc-textbox-editor').filter({ hasText: 'Verified label' }).first(),
        ).toBeVisible()
        await expect(cropped).toHaveCount(1)
        await expect(picture).toHaveAttribute('src', replacement)
      })
    },
    false,
    png,
  )
})

const report = process.env.DOCS_MIXED_REPORT
const cmdKey = process.platform === 'darwin' ? 'Meta' : 'Control'

test.describe('mixed drawing report', () => {
  test.skip(!report, 'Set DOCS_MIXED_REPORT to the original report for acceptance')
  test('only the object under the pointer owns the editing handles', async () => {
    await withCommentEditor(await readFile(report!), async (page) => {
      const host = page.locator('.doc-page .doc-protected-drawing-group').first()
      const picture = host.locator('img.doc-inline-img').first()
      await picture.hover({ position: { x: 456, y: 88 } })
      const handles = host.locator('.box-resize-handle,.box-rotate-handle')
      const visible = () =>
        handles.evaluateAll(
          (h) =>
            h.filter(
              (e) =>
                getComputedStyle(e).opacity === '1' || getComputedStyle(e).pointerEvents === 'auto',
            ).length,
        )
      await expect.poll(visible).toBe(0)
      await host.locator('.doc-textbox-editor').filter({ hasText: '地表電極' }).first().hover()
      await expect.poll(visible).toBe(2)
      await picture.hover({ position: { x: 456, y: 88 } })
      await expect.poll(visible).toBe(0)
    })
  })

  test('group move grip addresses the native group; cutting it keeps the inline picture', async () => {
    await withCommentEditor(
      await readFile(report!),
      async (page) => {
        const host = page.locator('.doc-page .doc-protected[data-idx="13"]')
        const label = host.locator('.doc-textbox-editor').filter({ hasText: '地表電極' }).first()
        await label.hover()
        const grip = host.locator('.doc-move-handle[data-drawing-group]').first()
        await expect(grip).toHaveCSS('opacity', '1')
        await grip.click({ timeout: 3000 })
        await page.keyboard.press(cmdKey + '+x')
        await expect(host.locator('.doc-textbox')).toHaveCount(0, { timeout: 3500 })
        await expect(host.locator('img.doc-inline-img')).toHaveCount(1)
        const parsed = await saveBytes(page, 'whole-group')
        const b = parsed.blocks.find((b) => b.docxIndex === 13)!
        expect(b.textboxes?.length ?? 0).toBe(0)
        expect(b.originalXml).not.toContain('wpg:wgp')
        expect(b.originalXml).toContain('<pic:pic')
      },
      false,
      TINY_PNG_BASE64,
    )
  })

  for (const object of ['image', 'shape']) {
    test('cut and undo only the selected ' + object, async () => {
      await withCommentEditor(
        await readFile(report!),
        async (page) => {
          const host = page.locator('.doc-page .doc-protected[data-idx="13"]')
          const picture = host.locator('img.doc-inline-img')
          const boxes = host.locator('.doc-textbox')
          await expect(boxes).toHaveCount(8)
          if (object === 'image') await picture.click({ position: { x: 456, y: 88 } })
          else
            await host
              .locator('.doc-textbox-editor')
              .filter({ hasText: '地表電極' })
              .first()
              .click()
          await page.keyboard.press(cmdKey + '+x')
          await expect(picture).toHaveCount(object === 'image' ? 0 : 1, { timeout: 3000 })
          await expect(boxes).toHaveCount(object === 'image' ? 8 : 7, { timeout: 3000 })
          await page.keyboard.press(cmdKey + '+v')
          await expect(picture).toHaveCount(1, { timeout: 3000 })
          await expect(boxes).toHaveCount(8, { timeout: 3000 })
          await page.keyboard.press(cmdKey + '+z')
          await expect(picture).toHaveCount(object === 'image' ? 0 : 1)
          await expect(boxes).toHaveCount(object === 'image' ? 8 : 7)
          await page.keyboard.press(cmdKey + '+z')
          await expect(picture).toHaveCount(1)
          await expect(boxes).toHaveCount(8)
          await page.keyboard.press(cmdKey + '+Shift+z')
          await expect(picture).toHaveCount(object === 'image' ? 0 : 1, { timeout: 3000 })
          await expect(boxes).toHaveCount(object === 'image' ? 8 : 7, { timeout: 3000 })
          const parsed = await saveBytes(page, object)
          const para = parsed.blocks.find((b) => b.docxIndex === 13)!
          expect(para.textboxes).toHaveLength(object === 'image' ? 8 : 7)
          expect(para.strayRuns?.filter((r) => r.image).length ?? 0).toBe(
            object === 'image' ? 0 : 1,
          )
        },
        false,
        TINY_PNG_BASE64,
      )
    })
  }
  test('move the inline base picture across pages into an occupied table cell', async () => {
    await withCommentEditor(
      await readFile(report!),
      async (page) => {
        const host = page.locator('.doc-page .doc-protected[data-idx="13"]')
        await host.locator('img.doc-inline-img').click({ position: { x: 456, y: 88 } })
        await page.keyboard.press(cmdKey + '+x')
        await expect(host.locator('img.doc-inline-img')).toHaveCount(0)
        await expect(host.locator('.doc-textbox')).toHaveCount(8)
        const target = page
          .locator('.doc-cell-boxes .doc-textbox')
          .filter({ hasText: '高導電率污泥' })
          .first()
        for (let i = 0; i < 12 && !(await target.isVisible()); i++) {
          await page
            .locator('.doc-page')
            .last()
            .evaluate((e) => e.scrollIntoView({ block: 'end' }))
          await page.waitForTimeout(350)
        }
        const photo = target.locator('xpath=ancestor::td[1]').locator('img.doc-inline-img')
        await photo.evaluate((e) => e.scrollIntoView({ block: 'center' }))
        const rect = (await photo.boundingBox())!
        await photo.click({ position: { x: rect.width - 45, y: rect.height - 40 }, timeout: 5000 })
        const dest = target.locator('xpath=ancestor::td[1]')
        await page.keyboard.press(cmdKey + '+v')
        await expect(dest.locator('img.doc-inline-img')).toHaveCount(2, { timeout: 3000 })
        const saved = await saveBytes(page, 'moved-picture')
        const moved = saved.blocks.find((b) => b.docxIndex === 32)!.table!.rows[0][0]
        expect(moved.anchoredBoxes).toHaveLength(3)
        expect(moved.richParas?.flatMap((p) => p.runs.filter((r) => r.image))).toHaveLength(2)
        expect(saved.blocks.find((b) => b.docxIndex === 13)!.textboxes).toHaveLength(8)
        expect(
          await page.evaluate(() => (window as unknown as MixedHost).editor.documents.open()),
        ).toBe(true)
        await expect(
          page.locator('.doc-page .doc-protected[data-idx="13"] img.doc-inline-img'),
        ).toHaveCount(0)
      },
      false,
      TINY_PNG_BASE64,
    )
  })
  test('move a native drawing from page three into page seven, preserving the other objects', async () => {
    await withCommentEditor(
      await readFile(report!),
      async (page) => {
        const host = page.locator('.doc-page .doc-protected[data-idx="13"]')
        const label = host.locator('.doc-textbox-editor').filter({ hasText: '地表電極' }).first()
        const movedText = (await label.textContent())!.trim()
        expect(movedText).not.toBe('')
        await label.click()
        await page.keyboard.press(cmdKey + '+x')
        await expect(host.locator('.doc-textbox')).toHaveCount(7)
        const target = page
          .locator('.doc-cell-boxes .doc-textbox')
          .filter({ hasText: '高導電率污泥' })
          .first()
        for (let i = 0; i < 12 && !(await target.isVisible()); i++) {
          await page
            .locator('.doc-page')
            .last()
            .evaluate((e) => e.scrollIntoView({ block: 'end' }))
          await page.waitForTimeout(350)
        }
        const photo = target.locator('xpath=ancestor::td[1]').locator('img.doc-inline-img')
        await photo.evaluate((e) => e.scrollIntoView({ block: 'center' }))
        const rect = (await photo.boundingBox())!
        await photo.click({ position: { x: rect.width - 45, y: rect.height - 40 }, timeout: 5000 })
        await page.keyboard.press(cmdKey + '+v')
        const destination = target.locator('xpath=ancestor::td[1]')
        const third = destination.locator('.doc-textbox').filter({ hasText: movedText })
        await expect(third).toHaveCount(1, { timeout: 3200 })
        await third.click({ timeout: 4500 })
        await expect(destination.locator('.doc-cell-boxes .drawing-selected')).toHaveCount(1)
        const existingText = (await target.textContent())!.trim()
        expect(existingText).not.toBe('')
        await usingHost(page, async ({ query, tool }) => {
          const objects = await query('objects')
          const block = objects.find((o) =>
            o.format?.object?.text?.includes(existingText),
          )!.blockIndex
          const found = objects.find(
            (o) => o.blockIndex === block && o.format?.object?.text?.includes(movedText),
          )!
          expect(found.target.expectedType).toBe('docCellBoxes')
          await tool('apply_ops', {
            ops: [{ op: 'setShapeText', target: { engine: found.target }, text: 'Moved label 37' }],
          })
          const saved = await saveBytes(page, 'body-to-report-cell')
          const para = saved.blocks.find((b) => b.docxIndex === 13)!
          expect(para.textboxes).toHaveLength(7)
          expect(para.strayRuns?.filter((r) => r.image)).toHaveLength(1)
          const cell = saved.blocks.find((b) => b.docxIndex === 32)!.table!.rows[0][0]
          expect(cell.anchoredBoxes).toHaveLength(4)
          expect(
            cell.anchoredBoxes?.flatMap((b) =>
              b.paras.map((p) => p.runs.map((r) => r.text).join('')),
            ),
          ).toContain('Moved label 37')
          expect(cell.richParas?.[0].runs.filter((r) => r.image)).toHaveLength(1)
        })
        expect(
          await page.evaluate(() => (window as unknown as MixedHost).editor.documents.open()),
        ).toBe(true)
        await expect(
          page.locator('.doc-page .doc-protected[data-idx="13"] .doc-textbox'),
        ).toHaveCount(7)
      },
      false,
      TINY_PNG_BASE64,
    )
  })
  test('table shape has an object selection and editable story', async () => {
    await withCommentEditor(
      await readFile(report!),
      async (page) => {
        const label = page
          .locator('.doc-cell-boxes .doc-textbox')
          .filter({ hasText: '高導電率污泥' })
          .first()
        await page.waitForTimeout(1300)
        for (let i = 0; i < 12 && !(await label.isVisible()); i++) {
          await page
            .locator('.doc-page')
            .last()
            .evaluate((e) => e.scrollIntoView({ block: 'end' }))
          await page.waitForTimeout(400)
        }
        await label.evaluate((el) => el.scrollIntoView({ block: 'center' }))
        await page.waitForTimeout(480)
        await label.click({ timeout: 8000 })
        await expect(page.locator('.doc-cell-boxes.ProseMirror-selectednode')).toHaveCount(1, {
          timeout: 2500,
        })
        const cellIndex = await label.evaluate((el) =>
          Array.from(document.querySelectorAll('.doc-page td')).indexOf(el.closest('td')!),
        )
        const cellHost = page.locator('.doc-page td').nth(cellIndex)
        const cellPicture = cellHost.locator('img.doc-inline-img')
        await expect(cellPicture).toHaveCount(1)
        const labels = cellHost.locator('.doc-textbox')
        await expect(labels).toHaveCount(3)
        await page.keyboard.press(cmdKey + '+x')
        await expect(labels).toHaveCount(2)
        await expect(cellPicture).toHaveCount(1)
        await page.keyboard.press(cmdKey + '+v')
        await expect(labels).toHaveCount(3)
        await expect(label).toBeVisible()
        await cellPicture.evaluate((el) => el.scrollIntoView({ block: 'center' }))
        const photo = (await cellPicture.boundingBox())!
        await cellPicture.click({
          position: { x: photo.width - 45, y: photo.height - 40 },
          timeout: 5000,
        })
        await expect(cellHost.locator('.doc-inline-pic.ProseMirror-selectednode')).toHaveCount(1)
        await page.keyboard.press(cmdKey + '+x')
        await expect(cellPicture).toHaveCount(0)
        await expect(labels).toHaveCount(3)
        await page.keyboard.press(cmdKey + '+z')
        await expect(cellPicture).toHaveCount(1)
        await label.dblclick()
        await expect(label.locator('.doc-textbox-editor')).toBeFocused()
        await page.keyboard.press(cmdKey + '+a')
        await page.keyboard.insertText('Cell QA 17')
        await page.mouse.click(22, 269)
        const parsed = await saveBytes(page, 'edited-cell')
        const cell = parsed.blocks.find((b) => b.docxIndex === 32)!.table!.rows[0][0]
        expect(
          cell.anchoredBoxes?.flatMap((b) => b.paras.flatMap((p) => p.runs.map((r) => r.text))),
        ).toContain('Cell QA 17')
        expect(cell.richParas?.[0].runs.filter((r) => r.image)).toHaveLength(1)
      },
      false,
      TINY_PNG_BASE64,
    )
  })
})

async function usingHost(
  page: Page,
  run: (api: {
    client: Client
    tool: (name: string, args: Record<string, unknown>) => Promise<{ output: string }>
    query: (domain: 'images' | 'objects' | 'paragraphs') => Promise<DocsQueryResult['items']>
  }) => Promise<void>,
) {
  const documentId = await page.evaluate(() => {
    const w = window as unknown as MixedHost
    const scope = w.editor.runtime.capture({ selection: 'live' })
    w.editor.commands.bindScope('mix', scope)
    return scope.documentId
  })
  const mcp = await createDocsHttpMcpServer({
    version: 'test',
    bindingId: 'mix',
    documentId,
    releaseScope: (id) => {
      void page
        .evaluate(
          (scope) => (window as unknown as MixedHost).editor.commands.releaseScope(scope),
          id,
        )
        .catch(() => {})
    },
    readOnly: false,
    endpoint: {
      request: (msg) =>
        page.evaluate((req) => (window as unknown as MixedHost).editor.commands.handle(req), msg),
      closeCaller: (id) => {
        void page
          .evaluate(
            (caller) => (window as unknown as MixedHost).editor.commands.disconnect(caller),
            id,
          )
          .catch(() => {})
      },
    },
  })
  const client = new Client({ name: 'mixed', version: '1' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(mcp.connection.url), {
      requestInit: { headers: mcp.connection.headers },
    }),
  )
  try {
    const tool = async (name: string, args: Record<string, unknown>) => {
      const r = await client.callTool({ name, arguments: args })
      if (r.isError) throw Error(JSON.stringify(r.content).slice(0, 320))
      return r.structuredContent as { output: string }
    }
    const query = async (domain: 'images' | 'objects' | 'paragraphs') => {
      const items: DocsQueryResult['items'] = []
      let cursor: string | undefined
      do {
        const page = JSON.parse(
          (await tool('query_document', cursor ? { cursor } : { domain, limit: 50 })).output,
        ) as DocsQueryResult
        items.push(...page.items)
        cursor = page.page.nextCursor
      } while (cursor)
      return items
    }

    await run({ client, tool, query })
  } finally {
    await client.close()
    await mcp.close()
  }
}

async function saveBytes(page: Page, name: string) {
  const data = await page.evaluate(async () => {
    const w = window as unknown as MixedHost
    if (!(await w.editor.documents.save())) throw Error('Save did not complete')
    const reader = new FileReader()
    const result = new Promise<string>((resolve, reject) => {
      reader.onload = () => resolve(String(reader.result).split(',')[1])
      reader.onerror = () => reject(reader.error)
    })
    reader.readAsDataURL(new Blob([w.saved]))
    return result
  })
  const bytes = Buffer.from(data, 'base64')
  const path = process.env.DOCS_MIXED_OUTPUT
  if (path) await writeFile(path + '/' + name + '.docx', bytes)
  return parseDocx(bytes, { editableInlinePictures: true })
}

test('live report table and body targets through HTTP MCP', async () => {
  test.skip(!report, 'Set DOCS_MIXED_REPORT to the report')
  await withCommentEditor(
    await readFile(report!),
    async (page) => {
      await usingHost(page, async ({ query, tool, client }) => {
        const objects = await query('objects')
        const images = await query('images')
        const cell = objects.find((o) => o.format?.object?.text?.includes('高導電率污泥'))!
        const body = objects.find((o) => o.format?.object?.text?.includes('地表電極'))!
        expect(cell?.target.expectedType).toBe('docCellBoxes')
        expect(body?.target.expectedType).toBe('docDrawingParagraph')
        const picture = images.find(
          (i) => i.blockIndex === cell.blockIndex && i.supportedOperations.includes('replaceImage'),
        )!
        expect(picture).toBeDefined()
        const png = 'data:image/png;base64,' + TINY_PNG_BASE64
        const changes = [
          { op: 'setShapeText', target: { engine: cell.target }, text: 'Verified cell 7' },
          {
            op: 'setShapeFormat',
            target: { engine: cell.target },
            rotationDegrees: 16,
            widthPx: 129,
          },
          { op: 'replaceImage', target: { engine: picture.target }, dataUrl: png },
          { op: 'setShapeText', target: { engine: body.target }, text: 'Verified body 3' },
        ]
        await tool('apply_ops', { dryRun: true, ops: changes })
        expect(
          (await query('objects')).some((o) => o.format?.object?.text === 'Verified cell 7'),
        ).toBeFalsy()
        await tool('apply_ops', { ops: changes })
        const edited = await query('objects')
        expect(edited.some((o) => o.format?.object?.text === 'Verified cell 7')).toBeTruthy()
        const bodyCut = edited.find((o) => o.format?.object?.text === 'Verified body 3')!
        const removed = await client.callTool({
          name: 'apply_ops',
          arguments: { ops: [{ op: 'deleteDrawing', target: { engine: body.target } }] },
        })
        expect(removed.isError).toBe(true)
        await tool('apply_ops', {
          ops: [{ op: 'deleteDrawing', target: { engine: bodyCut.target } }],
        })
        const remaining = await query('objects')
        const siblings = remaining.filter(
          (o) =>
            o.blockIndex === cell.blockIndex && o.target.range?.from === cell.target.range?.from,
        )
        const deleted = siblings[0]
        const label = siblings.find((i) => i.format?.object?.text === 'Verified cell 7')!
        expect(label).toBeDefined()
        const duplicate = await client.callTool({
          name: 'apply_ops',
          arguments: {
            ops: [
              { op: 'deleteDrawing', target: { engine: deleted.target } },
              { op: 'deleteDrawing', target: { engine: deleted.target } },
            ],
          },
        })
        expect(duplicate.isError).toBe(true)
        await tool('apply_ops', {
          ops: [
            { op: 'deleteDrawing', target: { engine: deleted.target } },
            { op: 'setShapeText', target: { engine: label.target }, text: 'After one sibling cut' },
          ],
        })
        const rootPic = (await query('images')).find(
          (x) =>
            x.blockIndex === body.blockIndex && x.supportedOperations.includes('deleteDrawing'),
        )!
        expect(rootPic.structures?.[0].kind).toBe('image')
        const unconfirmed = await client.callTool({
          name: 'apply_ops',
          arguments: { ops: [{ op: 'deleteDrawing', target: { engine: rootPic.target } }] },
        })
        expect(unconfirmed.isError).toBe(true)
        await tool('apply_ops', {
          ops: [
            {
              op: 'deleteDrawing',
              target: { engine: rootPic.target },
              deleteStructures: rootPic.structures!.map((st) => st.id),
            },
          ],
        })
        const result = await saveBytes(page, 'mcp-table')
        const a = result.blocks.find((b) => b.docxIndex === 13)!
        expect(a.textboxes).toHaveLength(7)
        expect(a.strayRuns?.filter((r) => r.image).length ?? 0).toBe(0)
        const t = result.blocks.find((b) => b.docxIndex === 32)!.table!
        const c = t.rows[0][0]
        expect(c.anchoredBoxes).toHaveLength(2)
        expect(c.anchoredBoxes?.[1].paras[0].runs.map((r) => r.text).join('')).toBe(
          'After one sibling cut',
        )
        expect(c.anchoredBoxes?.[1].rotDeg).toBe(16)
        expect(c.richParas?.[0].runs.find((r) => r.image)?.image?.dataUrl).toBe(png)
        expect(t.rows[1][0].richParas?.[0].runs.find((r) => r.image)?.image?.dataUrl).not.toBe(png)
        await tool('get_document_context', {})
        const next = (await query('images')).find(
          (x) =>
            x.blockIndex === cell.blockIndex && x.supportedOperations.includes('deleteDrawing'),
        )!
        await tool('apply_ops', {
          ops: [
            {
              op: 'deleteDrawing',
              target: { engine: next.target },
              deleteStructures: next.structures!.map((st) => st.id),
            },
          ],
        })
        const savedTwice = await saveBytes(page, 'second-save')
        const after = savedTwice.blocks.find((b) => b.docxIndex === 32)!.table!.rows[0][0]
        expect(after.anchoredBoxes).toHaveLength(2)
        expect(after.richParas?.flatMap((p) => p.runs.filter((r) => r.image))).toHaveLength(0)
        expect(after.anchoredBoxes?.[1].paras[0].runs.map((r) => r.text).join('')).toBe(
          'After one sibling cut',
        )
      })
    },
    false,
    TINY_PNG_BASE64,
  )
})
