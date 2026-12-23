import { afterEach, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import { parseDocx, readSections, saveDocx, type ParsedDocFull } from '@genoffice/docx-engine'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { buildDocx } from '../../../packages/docx-engine/tests/helpers/build-docx'
import { blocksToPmDoc, pmDocToSavePlan } from '../src/renderer/editor/convert'
import { createDocsRuntime } from '../src/renderer/runtime/docs-runtime'
import { createDocsCommandRouter } from '../src/renderer/runtime/command-router'
import { createDocsHttpMcpServer } from '../src/services/docs-http-mcp'
import type { DocsQueryResult } from '../src/shared/document-query'
import { isDocsOperationResult } from '../src/shared/operation-result'

const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
const styles = `<w:styles ${NS}>
  <w:docDefaults><w:rPrDefault><w:rPr><w:sz w:val="24"/></w:rPr></w:rPrDefault></w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
  <w:style w:type="paragraph" w:styleId="Indented"><w:name w:val="Indented"/>
    <w:pPr><w:ind w:firstLineChars="200"/></w:pPr>
  </w:style>
</w:styles>`
const body = [
  '<w:p><w:pPr><w:ind w:firstLine="480" w:firstLineChars="200" w:left="120" w:leftChars="100"/></w:pPr><w:r><w:t>Characters</w:t></w:r></w:p>',
  '<w:p><w:pPr><w:ind w:firstLine="640" w:right="100"/></w:pPr><w:r><w:rPr><w:sz w:val="32"/></w:rPr><w:t>Length</w:t></w:r></w:p>',
  '<w:p><w:pPr><w:pStyle w:val="Indented"/></w:pPr><w:r><w:t>Inherited</w:t></w:r></w:p>',
  '<w:p><w:pPr><w:pStyle w:val="Indented"/><w:ind w:firstLineChars="0"/></w:pPr><w:r><w:t>Explicitly cleared</w:t></w:r></w:p>',
].join('')

const cleanup: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

async function open(parsed: ParsedDocFull) {
  const { editorExtensions } = await import('../src/renderer/editor/extensions')
  const editor = new Editor({
    element: document.createElement('div'),
    extensions: editorExtensions,
  })
  cleanup.push(() => editor.destroy())
  Object.assign(editor.storage.listNumbering, {
    styles: parsed.styles,
    docDefaults: parsed.docDefaults,
    defs: parsed.numbering,
  })
  editor.commands.setContent(blocksToPmDoc(parsed.blocks, readSections(parsed)) as never)
  let saved: Awaited<ReturnType<typeof saveDocx>> | undefined
  const runtime = createDocsRuntime({
    current: () => ({ editor, identity: editor, numIds: { bullet: null, ordered: null } }),
    save: async ({ path }) => {
      saved = await saveDocx(parsed, pmDocToSavePlan(editor.getJSON(), parsed.blocks).saveBlocks)
      return { ok: true, path, committed: true, pending: false }
    },
  })
  cleanup.push(() => runtime.dispose())
  const router = createDocsCommandRouter(runtime)
  cleanup.push(() => router.dispose())

  async function connect(selection: 'live' | 'captured' = 'live', readOnly = false) {
    const name = `indent-${selection}${readOnly ? '-reader' : ''}`
    const scope = runtime.capture({ selection })
    router.bindScope(name, scope)
    const server = await createDocsHttpMcpServer({
      version: 'test',
      bindingId: name,
      documentId: scope.documentId,
      releaseScope: (id) => router.releaseScope(id),
      readOnly,
      endpoint: {
        request: (message, signal) => router.handle(message, signal),
        closeCaller: (id) => router.disconnect(id),
      },
    })
    cleanup.push(() => server.close())
    const client = new Client({ name, version: '1' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL(server.connection.url), {
        requestInit: { headers: server.connection.headers },
      }),
    )
    cleanup.push(() => client.close())
    return client
  }

  return { editor, connect, reopened: () => parseDocx(saved!) }
}

async function query(client: Client, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name: 'query_document', arguments: args })
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true)
  if (!isDocsOperationResult(result.structuredContent))
    throw new Error('Expected a Docs query result')
  return JSON.parse(result.structuredContent.output) as DocsQueryResult
}

it('reads authored and effective first-line indents through a captured selection MCP connection', async () => {
  const { editor, connect } = await open(
    await parseDocx(await buildDocx({ bodyXml: body, stylesXml: styles })),
  )
  const end = editor.state.doc.child(0).nodeSize + editor.state.doc.child(1).nodeSize + 2
  editor.commands.setTextSelection({ from: 2, to: end })
  const captured = await connect('captured')
  editor.commands.setTextSelection(editor.state.doc.content.size - 1)

  const selection = await query(captured, { scope: 'selection' })
  expect(selection.items).toHaveLength(3)
  expect(selection.items).toMatchObject([
    {
      blockIndex: 0,
      supportedOperations: expect.arrayContaining(['setParagraphFormat']),
      format: {
        specialIndent: {
          direct: { firstLineTwips: 480, firstLineChars: 2 },
          effective: {
            kind: 'firstLine',
            unit: 'characters',
            value: 2,
            twips: 480,
            source: 'direct',
          },
        },
      },
    },
    {
      blockIndex: 1,
      format: {
        specialIndent: {
          direct: { firstLineTwips: 640 },
          effective: { kind: 'firstLine', unit: 'twips', value: 640, twips: 640, source: 'direct' },
        },
      },
    },
    {
      blockIndex: 2,
      format: {
        specialIndent: {
          direct: null,
          effective: {
            kind: 'firstLine',
            unit: 'characters',
            value: 2,
            twips: 480,
            source: 'paraStyle',
          },
        },
      },
    },
  ])
  const live = await connect()
  const cleared = await query(live, { scope: 'selection' })
  expect(cleared.items).toHaveLength(1)
  expect(cleared.items[0]).toMatchObject({
    blockIndex: 3,
    format: {
      specialIndent: {
        direct: { firstLineChars: 0 },
        effective: { kind: 'none', twips: 0, source: 'direct' },
      },
    },
  })
})

it.each([
  {
    patch: { specialIndent: { kind: 'firstLine', unit: 'characters', value: 2 } },
    kind: 'firstLine',
    unit: 'characters',
    value: 2,
    twips: [480, 640, 480],
  },
  {
    patch: { indentFirstLine: 640 },
    kind: 'firstLine',
    unit: 'twips',
    value: 640,
    twips: [640, 640, 640],
  },
  {
    patch: { specialIndent: { kind: 'hanging', unit: 'twips', value: 420 } },
    kind: 'hanging',
    unit: 'twips',
    value: 420,
    twips: [-420, -420, -420],
  },
])(
  'unifies $kind indents in $unit and verifies the unit after save and reopen',
  async ({ patch, kind, unit, value, twips }) => {
    const baseline = await parseDocx(await buildDocx({ bodyXml: body, stylesXml: styles }))
    const document = await open(baseline)
    const client = await document.connect()
    const read = () => query(client, { endBlockIndex: 2 })
    const initial = await read()
    const opsFor = (result: DocsQueryResult) =>
      result.items.map(({ target }) => ({
        op: 'setParagraphFormat',
        target: { engine: target },
        ...patch,
      }))
    const call = (ops: ReturnType<typeof opsFor>, dryRun = false) =>
      client.callTool({
        name: 'apply_ops',
        arguments: { ops, dryRun },
      })

    expect(await call(opsFor(initial), true)).toMatchObject({
      structuredContent: {
        committed: false,
        revision: initial.revision,
        receipt: { outcome: 'preview' },
      },
    })
    expect(await read()).toEqual(initial)
    expect(await call(opsFor(initial))).toMatchObject({
      structuredContent: {
        committed: true,
        receipt: { outcome: 'applied', persistence: 'pending' },
      },
    })
    expect(await call(opsFor(initial))).toMatchObject({
      isError: true,
      structuredContent: { errorCode: 'stale_target' },
    })
    const applied = await read()
    const effective = twips.map((length) => ({
      kind,
      unit,
      value,
      twips: length,
      source: 'direct',
    }))
    expect(applied.items.map((item) => item.format?.specialIndent.effective)).toEqual(effective)
    expect(await call(opsFor(applied))).toMatchObject({
      structuredContent: {
        committed: false,
        receipt: { outcome: 'no-op' },
      },
    })

    const save = await client.callTool({
      name: 'save_document',
      arguments: { path: 'indents.docx' },
    })
    expect(save.structuredContent).toMatchObject({
      committed: true,
      receipt: { persistence: 'completed' },
    })
    const reparsed = await document.reopened()
    expect(reparsed.blocks.slice(0, 3).map((block) => block.format?.indentFirstLine)).toEqual(twips)
    expect(reparsed.blocks[0].rawPPr).toContain('w:left="120"')
    expect(reparsed.blocks[0].rawPPr).toContain('w:leftChars="100"')
    expect(reparsed.blocks[1].rawPPr).toContain('w:right="100"')
    expect(reparsed.blocks[3].originalXml).toBe(baseline.blocks[3].originalXml)
    if (unit === 'characters') expect(reparsed.blocks[1].rawPPr).toContain('w:firstLineChars="200"')
    else expect(reparsed.blocks[2].rawPPr).toContain('w:firstLineChars="0"')

    const reopened = await (await open(reparsed)).connect()
    expect(
      (await query(reopened, { endBlockIndex: 2 })).items.map(
        (item) => item.format?.specialIndent.effective,
      ),
    ).toEqual(effective)
  },
)

it('distinguishes explicit zero from restoring inheritance through the captured selection', async () => {
  const document = await open(
    await parseDocx(await buildDocx({ bodyXml: body, stylesXml: styles })),
  )
  const { editor } = document
  const beforeThird = editor.state.doc.child(0).nodeSize + editor.state.doc.child(1).nodeSize
  editor.commands.setTextSelection({ from: beforeThird + 1, to: beforeThird + 4 })
  const captured = await document.connect('captured')
  const reader = await document.connect('live', true)
  editor.commands.setTextSelection(1)

  const initial = await query(reader, { startBlockIndex: 2, limit: 1 })
  expect(initial.items[0].supportedOperations).not.toContain('setParagraphFormat')
  expect(
    (
      await reader.callTool({
        name: 'apply_ops',
        arguments: {
          ops: [
            {
              op: 'setParagraphFormat',
              target: { engine: initial.items[0].target },
              specialIndent: { kind: 'none' },
            },
          ],
        },
      })
    ).isError,
  ).toBe(true)

  const initialSelection = await query(captured, { scope: 'selection' })
  expect(initialSelection.items.map(({ blockIndex }) => blockIndex)).toEqual([2])
  const clear = await captured.callTool({
    name: 'apply_ops',
    arguments: {
      ops: [
        {
          op: 'setParagraphFormat',
          target: { scope: 'selection' },
          specialIndent: { kind: 'none' },
        },
      ],
    },
  })
  expect(clear.structuredContent).toMatchObject({ committed: true })
  const explicit = {
    direct: { firstLineTwips: 0, firstLineChars: 0 },
    effective: { kind: 'none', twips: 0, source: 'direct' },
  }
  expect((await query(captured, { scope: 'selection' })).items[0].format?.specialIndent).toEqual(
    explicit,
  )
  expect(
    (await captured.callTool({ name: 'save_document', arguments: { path: 'cleared.docx' } }))
      .structuredContent,
  ).toMatchObject({ committed: true })

  const cleared = await open(await document.reopened())
  const client = await cleared.connect()
  const before = await query(client, { startBlockIndex: 2, limit: 1 })
  expect(before.items[0].format?.specialIndent).toEqual(explicit)
  const restore = await client.callTool({
    name: 'apply_ops',
    arguments: {
      ops: [
        {
          op: 'setParagraphFormat',
          target: { engine: before.items[0].target },
          specialIndent: { kind: 'inherit' },
        },
      ],
    },
  })
  expect(restore.structuredContent).toMatchObject({ committed: true })
  const inherited = {
    direct: null,
    effective: { kind: 'firstLine', unit: 'characters', value: 2, twips: 480, source: 'paraStyle' },
  }
  expect(
    (await query(client, { startBlockIndex: 2, limit: 1 })).items[0].format?.specialIndent,
  ).toEqual(inherited)
  expect(
    (await client.callTool({ name: 'save_document', arguments: { path: 'inherited.docx' } }))
      .structuredContent,
  ).toMatchObject({ committed: true })
  const reparsed = await cleared.reopened()
  expect(reparsed.blocks[2].rawPPr).not.toContain('<w:ind')
  expect(reparsed.blocks[0].format?.charIndents?.firstLine).toBe(200)
  const reopened = await (await open(reparsed)).connect()
  expect(
    (await query(reopened, { startBlockIndex: 2, limit: 1 })).items[0].format?.specialIndent,
  ).toEqual(inherited)
})
