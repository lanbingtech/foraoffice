import { test, expect } from '@playwright/test'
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
            page.evaluate(
              (req) => (window as unknown as MixedHost).editor.commands.handle(req),
              msg,
            ),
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
        const query = async (domain: 'images' | 'objects') =>
          (JSON.parse((await tool('query_document', { domain })).output) as DocsQueryResult).items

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
      } finally {
        await client.close()
        await mcp.close()
      }
    },
    false,
    png,
  )
})
