import { afterEach, expect, it } from 'vitest'
import { Editor } from '@tiptap/core'
import {
  applyImageWrap,
  buildAnchoredTextboxParagraphXml,
  inlinePictureDrawingXml,
  parseDocx,
  readSections,
  saveDocx,
  type ParsedDocFull,
  type SaveOptions,
  type StyleUpsert,
} from '@genoffice/docx-engine'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { buildDocx } from '../../../packages/docx-engine/tests/helpers/build-docx'
import { blocksToPmDoc, pmDocToSavePlan } from '../src/renderer/editor/convert'
import { createDocsRuntime } from '../src/renderer/runtime/docs-runtime'
import { createDocsCommandRouter } from '../src/renderer/runtime/command-router'
import { createDocsHttpMcpServer } from '../src/services/docs-http-mcp'
import type { DocsQueryResult } from '../src/shared/document-query'
import { isDocsOperationResult } from '../src/shared/operation-result'
import { createHeaderFooterAccess } from '../src/renderer/ai/header-footer-access'
import { hfSaveOptions, type HfSectionState } from '../src/renderer/hf-sections'
import {
  applyResolvedPageSetup,
  describeSection,
  type AiPageSetupAccess,
  type DocumentPageFormat,
} from '../src/renderer/ai/page-setup'
import { EMPTY_PENDING_NUMBERING } from '../src/renderer/doc-state'
import { formatListNumbering, type NumberingContext } from '../src/renderer/numbering-actions'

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
  let state = { sections: readSections(parsed), edits: {}, links: {}, parsed } as HfSectionState
  let upserts: StyleUpsert[] = []
  let authored: object = {}
  const numbering: NumberingContext = {
    editor,
    doc: { parsed, fileName: 'fixture.docx', filePath: null, hash: '' },
    pendingNumbering: EMPTY_PENDING_NUMBERING,
    setPendingNumbering: (update) => {
      numbering.pendingNumbering = update(numbering.pendingNumbering)
      authored = {}
    },
    numIdFloorRef: { current: 0 },
    setStatus: () => {},
  }
  const sectionXml = new Map<number, string>()
  let documentFormat: DocumentPageFormat = {
    mirrorMargins: parsed.mirrorMargins ?? false,
    pageColor: null,
    themeFonts: parsed.themeFonts,
    themeColors: parsed.themeColors,
  }
  const headerFooter = createHeaderFooterAccess({
    current: () => state,
    commit: (next) => {
      state = next
      authored = {}
    },
    locked: () => !editor.isEditable,
    evenOdd: () => false,
    enableFirst: () => null,
    enableEven: () => {},
  })
  const pageSetup: AiPageSetupAccess = {
    list: () =>
      state.sections.map((section, i) =>
        describeSection(section, i, section.firstBlockIndex, section.lastBlockIndex),
      ),
    current: (index) => state.sections[index],
    documentFormat: () => documentFormat,
    setDocumentFormat: (patch) => {
      documentFormat = { ...documentFormat, ...patch }
      authored = {}
      return null
    },
    set: (index, change) => {
      const current = state.sections[index]
      sectionXml.set(
        index,
        applyResolvedPageSetup(sectionXml.get(index) ?? current.sectPrXml, change),
      )
      state.sections[index] = {
        ...current,
        settings: change.settings,
        titlePg: change.titlePg ?? current.titlePg,
        pageNumberStart: change.pgNum ? change.pgNum.start : current.pageNumberStart,
        pageNumberFmt: change.pgNum ? change.pgNum.fmt : current.pageNumberFmt,
      }
      authored = {}
      return null
    },
    insertBreak: () => 'No section insertion in this fixture',
  }
  let saved: Awaited<ReturnType<typeof saveDocx>> | undefined
  const runtime = createDocsRuntime({
    current: () => ({
      editor,
      identity: editor,
      numIds: { bullet: null, ordered: null },
      stateVersion: authored,
      headerFooter,
      pageSetup,
      extras: {
        formatNumbering: (input) => formatListNumbering(numbering, input),
        styles: {
          list: () => [...parsed.styles.values()],
          upsert: (patch) => {
            upserts = [...upserts, patch]
            authored = {}
            return null
          },
        },
      },
    }),
    save: async ({ path }) => {
      const options: SaveOptions = {
        ...hfSaveOptions(state),
        styleUpserts: upserts,
        numbering: numbering.pendingNumbering,
        mirrorMargins: documentFormat.mirrorMargins,
        themeFonts: documentFormat.themeFonts ?? undefined,
        themeColors: documentFormat.themeColors ?? undefined,
        trailingSectPr: sectionXml.get(state.sections.length - 1),
      }
      const plan = pmDocToSavePlan(editor.getJSON(), parsed.blocks)
      const blocks = plan.saveBlocks.map((block) => {
        if (block.kind !== 'original') return block
        const index = state.sections.findIndex(
          (section) => section.lastBlockIndex === block.docxIndex,
        )
        const xml = sectionXml.get(index)
        const original = parsed.blocks.find(
          (source) => source.docxIndex === block.docxIndex,
        )?.originalXml
        return index >= 0 && index < state.sections.length - 1 && xml && original
          ? {
              kind: 'xml' as const,
              xml: original.replace(/<w:sectPr[\s\S]*?<\/w:sectPr>|<w:sectPr\s*\/>/, () => xml),
            }
          : block
      })
      saved = await saveDocx(parsed, blocks, options)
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

async function tool(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args })
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true)
  if (!isDocsOperationResult(result.structuredContent))
    throw new Error('Expected a Docs tool result')
  return result.structuredContent
}

it('keeps the layout grid and formats only the addressed physical cell and its second paragraph', async () => {
  const p = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`
  const doc = await open(
    await parseDocx(
      await buildDocx({
        bodyXml: `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="1600"/><w:gridCol w:w="1600"/><w:gridCol w:w="1600"/></w:tblGrid>
      <w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr>${p('First paragraph')}${p('Second paragraph')}</w:tc>
      <w:tc>${p('Neighbor')}</w:tc></w:tr></w:tbl>`,
      }),
    ),
  )
  const client = await doc.connect()
  const [table] = (await query(client)).items
  const [cell] = (await query(client, { domain: 'cells' })).items
  expect(cell.format?.cell).toMatchObject({ colspan: 2 })
  const [first, second, other] = (await query(client, { domain: 'paragraphs' })).items
  await tool(client, 'apply_ops', {
    ops: [
      {
        op: 'setTableRowFormat',
        target: { engine: table.target },
        row: 0,
        height: { rule: 'atLeast', twips: 360 },
        repeatHeader: true,
      },
      {
        op: 'setTableCellFormat',
        target: { engine: cell.target },
        fill: '#EFEFEF',
        margins: { top: 40 },
        vAlign: 'bottom',
      },
      {
        op: 'setParagraphFormat',
        target: { engine: second.target },
        align: 'right',
        spaceAfter: 60,
      },
      { op: 'setFont', target: { engine: second.target }, italic: true, spacingTwips: 20 },
    ],
  })
  await tool(client, 'save_document', { path: 'table-formats.docx' })
  const read = await (await open(await doc.reopened())).connect()
  const cells = (await query(read, { domain: 'cells' })).items
  expect(cells.map(({ format }) => format?.cell)).toMatchObject([
    { colspan: 2, fill: 'EFEFEF', vAlign: 'bottom', marginsTwips: { top: 40 } },
    { colspan: 1, fill: null, vAlign: 'top' },
  ])
  expect(cells[0].format?.row).toMatchObject({
    heightRule: 'atLeast',
    heightTwips: 360,
    repeatHeader: true,
  })
  const paras = (await query(read, { domain: 'paragraphs', endBlockIndex: 0 })).items
  expect(paras.map(({ html }) => html)).toEqual([first.html, second.html, other.html])
  expect(paras.map(({ format }) => format?.paragraph?.align.effective)).toEqual([
    'left',
    'right',
    'left',
  ])
  const runs = (await query(read, { domain: 'runs' })).items
  expect(runs.map(({ format }) => format?.character?.italic.effective)).toEqual([
    false,
    true,
    false,
  ])
})

it('formats only the addressed section and isolates a shared footer story through save and reopen', async () => {
  const doc = await open(
    await parseDocx(
      await buildDocx({
        bodyXml:
          '<w:p><w:pPr><w:sectPr><w:footerReference w:type="default" r:id="rIdF1"/></w:sectPr></w:pPr><w:r><w:t>First</w:t></w:r></w:p><w:p><w:r><w:t>Second</w:t></w:r></w:p>',
        footerXml:
          '<w:p><w:r><w:t>Shared title</w:t></w:r><w:fldSimple w:instr=" PAGE "><w:r><w:t>1</w:t></w:r></w:fldSimple></w:p>',
      }),
    ),
  )
  const client = await doc.connect()
  const initial = await query(client, { domain: 'sections' })
  expect(initial.items).toHaveLength(2)
  await tool(client, 'set_page_setup', {
    engineTarget: initial.items[1].target,
    orientation: 'landscape',
    margins: { header: 654 },
    columns: { count: 2 },
    pageNumberStart: 5,
  })
  const footers = (await query(client, { domain: 'footers' })).items.filter(
    ({ target }) => target.address?.view === 'default',
  )
  expect(footers).toHaveLength(2)
  const story = { domain: 'runs', storyTarget: footers[1].target }
  const [run] = (await query(client, story)).items
  expect(run.html).toContain('Shared title')
  const ops = [{ op: 'setFont', target: { engine: run.target }, bold: true, color: '#0066AA' }]
  expect(await tool(client, 'apply_ops', { ops, dryRun: true })).toMatchObject({
    committed: false,
    receipt: { outcome: 'preview' },
  })
  expect(await query(client, story)).toMatchObject({
    items: [{ format: { character: { bold: { effective: false } } } }],
  })
  expect(await tool(client, 'apply_ops', { ops })).toMatchObject({ committed: true })
  await tool(client, 'save_document', { path: 'section-formats.docx' })
  const reopened = await doc.reopened()
  const reader = await (await open(reopened)).connect()
  const sections = (await query(reader, { domain: 'sections' })).items
  expect(sections.map(({ format }) => format?.section)).toMatchObject([
    { orientation: 'portrait', columns: { count: 1 } },
    {
      orientation: 'landscape',
      columns: { count: 2 },
      margins: { header: 654 },
      pageNumberStart: 5,
    },
  ])
  const savedFooters = (await query(reader, { domain: 'footers' })).items.filter(
    ({ target }) => target.address?.view === 'default',
  )
  for (const [i, part] of savedFooters.entries()) {
    const [saved] = (await query(reader, { domain: 'runs', storyTarget: part.target })).items
    expect(saved.format?.character?.bold.effective).toBe(i === 1)
    expect(part.html).toContain('{PAGE}')
  }
})

it('publishes native document theme presets and persists the chosen fonts and colors', async () => {
  const doc = await open(
    await parseDocx(await buildDocx({ bodyXml: '<w:p><w:r><w:t>Theme</w:t></w:r></w:p>' })),
  )
  const client = await doc.connect()
  const [section] = (await query(client, { domain: 'sections' })).items
  expect(section.format?.section?.document).toMatchObject({
    themePresets: expect.arrayContaining(['Facet']),
    themeFontPresets: expect.arrayContaining(['Times']),
  })
  await tool(client, 'set_page_setup', {
    mirrorMargins: true,
    themePreset: 'Facet',
    themeFontPreset: 'Times',
  })
  await tool(client, 'save_document', { path: 'theme.docx' })
  const reader = await (await open(await doc.reopened())).connect()
  const [saved] = (await query(reader, { domain: 'sections' })).items
  expect(saved.format?.section?.document).toMatchObject({
    mirrorMargins: true,
    themeFonts: { minor: 'Times New Roman' },
    themeColors: { accent1: '90C226' },
  })
})

it('updates list definitions, restarts the selected suffix and queries the persisted counter', async () => {
  const item = (text: string) =>
    `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`
  const doc = await open(
    await parseDocx(
      await buildDocx({ bodyXml: item('One') + item('Two') + item('Three'), withNumbering: true }),
    ),
  )
  const client = await doc.connect()
  const read = () => query(client)
  expect((await read()).items.map(({ format }) => format?.list?.value)).toEqual([0, 1, 2])
  await tool(client, 'set_list_numbering', {
    engineTarget: (await read()).items[0].target,
    mode: 'editLevel',
    format: { numFmt: 'upperRoman', lvlText: '%1)', indentLeft: 480, start: 1 },
  })
  await tool(client, 'set_list_numbering', {
    engineTarget: (await read()).items[1].target,
    mode: 'restart',
    value: 7,
  })
  await tool(client, 'save_document', { path: 'list-formats.docx' })
  const reader = await (await open(await doc.reopened())).connect()
  const lists = (await query(reader)).items.map(({ format }) => format?.list)
  expect(lists.map((list) => list?.value)).toEqual([1, 7, 8])
  expect(lists.map((list) => list?.definition)).toMatchObject(
    Array.from({ length: 3 }, () => ({ numFmt: 'upperRoman', lvlText: '%1)', indentLeft: 480 })),
  )
})

it('updates a shared style definition, applies it to a distinct target and reads both results on reopen', async () => {
  const doc = await open(
    await parseDocx(
      await buildDocx({
        bodyXml:
          '<w:p><w:pPr><w:pStyle w:val="Indented"/></w:pPr><w:r><w:rPr><w:color w:val="AA0000"/></w:rPr><w:t>Direct color</w:t></w:r></w:p><w:p><w:r><w:t>Inherit style</w:t></w:r></w:p>',
        stylesXml: styles,
      }),
    ),
  )
  const client = await doc.connect()
  const style = await tool(client, 'list_styles', { styleId: 'Indented', details: true })
  expect(JSON.parse(String(style?.output)).items[0]).toMatchObject({
    styleId: 'Indented',
    direct: { indentChars: { firstLine: 200 } },
  })
  await tool(client, 'define_style', {
    styleId: 'Indented',
    basedOn: 'Normal',
    paragraph: { indentLeft: '12pt' },
    run: { color: '#003388', fontSize: 16 },
  })
  const [, target] = (await query(client)).items
  await tool(client, 'apply_ops', {
    ops: [{ op: 'applyStyle', target: { engine: target.target }, styleId: 'Indented' }],
  })
  await tool(client, 'save_document', { path: 'styles.docx' })
  const reader = await (await open(await doc.reopened())).connect()
  const result = await tool(reader, 'list_styles', { styleId: 'Indented', details: true })
  expect(JSON.parse(String(result?.output)).items[0]).toMatchObject({
    basedOn: 'Normal',
    direct: { color: '003388', sizeHalfPoints: 32, indentLeftTwips: 240 },
  })
  const runs = (await query(reader, { domain: 'runs' })).items
  expect(runs.map(({ format }) => format?.character?.color)).toEqual([
    { direct: 'AA0000', effective: 'AA0000', source: 'direct' },
    { direct: null, effective: '003388', source: 'paraStyle' },
  ])
})

it('exposes an object and its independent text story and saves both formatting changes', async () => {
  const object = (id: number, text: string) =>
    buildAnchoredTextboxParagraphXml({
      anchor: 'paragraph',
      wrap: 'none',
      xEmu: 91440,
      yEmu: 12700,
      widthEmu: 1828800,
      heightEmu: 914400,
      fillHex: 'DDDDDD',
      insetsEmu: { l: 91440, t: 45720, r: 91440, b: 45720 },
      zOrder: id,
      id,
      paragraphs: [{ runs: [{ text }] }],
    })
  const doc = await open(
    await parseDocx(await buildDocx({ bodyXml: object(10, 'Target') + object(11, 'Neighbor') })),
  )
  const client = await doc.connect()
  const objects = (await query(client, { domain: 'objects' })).items
  expect(objects).toHaveLength(2)
  const [run] = (await query(client, { domain: 'runs', storyTarget: objects[0].target })).items
  await tool(client, 'apply_ops', {
    ops: [{ op: 'setFont', target: { engine: run.target }, fontSize: 18, underline: true }],
  })
  const fresh = (await query(client, { domain: 'objects' })).items[0].target
  await tool(client, 'apply_ops', {
    ops: [
      { op: 'setShapeFormat', target: { engine: fresh }, rotationDegrees: 90, fill: '#99AABB' },
    ],
  })
  await tool(client, 'save_document', { path: 'shapes.docx' })
  const reader = await (await open(await doc.reopened())).connect()
  const saved = (await query(reader, { domain: 'objects' })).items
  expect(saved.map(({ format }) => format?.object)).toMatchObject([
    { rotationDegrees: 90, fill: '99AABB' },
    { rotationDegrees: 0, fill: 'DDDDDD' },
  ])
  const [formatted] = (await query(reader, { domain: 'runs', storyTarget: saved[0].target })).items
  expect(formatted.format?.character).toMatchObject({
    fontSize: { effective: 18 },
    underline: { effective: true },
  })
})

it('preserves the adjacent picture while a revision-bound inline picture is resized, turned and positioned', async () => {
  const picture = (id: number) =>
    inlinePictureDrawingXml({ rId: 'rId10', docPrId: id, widthPx: 40, heightPx: 35 })
  const doc = await open(
    await parseDocx(
      await buildDocx({
        withImage: true,
        bodyXml: `<w:p><w:r>${picture(1)}</w:r></w:p><w:p><w:r>${picture(2)}</w:r></w:p>`,
      }),
    ),
  )
  const client = await doc.connect()
  const [target] = (await query(client, { domain: 'images' })).items
  const engine = { engine: target.target }
  await tool(client, 'apply_ops', {
    ops: [
      {
        op: 'setImageProperties',
        target: engine,
        widthPx: 90,
        heightPx: 60,
        rotationDegrees: 90,
        flipHorizontal: true,
      },
      { op: 'setImageWrap', target: engine, wrap: 'topBottom' },
      { op: 'setImagePosition', target: engine, xPx: 20, yPx: 24, relativeTo: 'margin' },
    ],
  })
  await tool(client, 'save_document', { path: 'picture-formats.docx' })
  const reader = await (await open(await doc.reopened())).connect()
  const images = (await query(reader, { domain: 'images' })).items.map(
    ({ imageLayout }) => imageLayout,
  )
  expect(images).toMatchObject([
    {
      widthPx: 90,
      heightPx: 60,
      rotationDegrees: 90,
      flipHorizontal: true,
      wrap: 'topBottom',
      position: { horizontal: { offsetPx: 20 }, vertical: { offsetPx: 24 } },
    },
    { widthPx: 40, heightPx: 35, rotationDegrees: 0, wrap: null },
  ])
})

it('resizes and moves a floating header picture through its returned layout target', async () => {
  const drawing = inlinePictureDrawingXml({ rId: 'rId10', docPrId: 1, widthPx: 60, heightPx: 40 })
  const doc = await open(
    await parseDocx(
      await buildDocx({
        withImage: true,
        bodyXml: '<w:p><w:r><w:t>Body</w:t></w:r></w:p>',
        headerXml:
          '<w:p><w:r><w:t>Header label</w:t></w:r></w:p>' +
          applyImageWrap(`<w:p><w:r>${drawing}</w:r></w:p>`, 'topBottom', {
            x: 190500,
            y: 381000,
            relativeTo: 'page',
          }),
        extraParts: [
          {
            path: 'word/_rels/header1.xml.rels',
            contentType: 'application/vnd.openxmlformats-package.relationships+xml',
            xml: '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId10" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image1.png"/></Relationships>',
          },
        ],
      }),
    ),
  )
  const client = await doc.connect()
  const [picture] = (await query(client, { domain: 'headers', type: 'hfPicture' })).items
  expect(picture.imageLayout).toMatchObject({ widthPx: 60, heightPx: 40, positionBases: ['page'] })
  const target = { engine: picture.target }
  const ops = [
    { op: 'setImageProperties', target, widthPx: 90 },
    { op: 'setImagePosition', target, xPx: 32, yPx: 50, relativeTo: 'page' },
  ]
  expect(await tool(client, 'apply_ops', { ops, dryRun: true })).toMatchObject({ committed: false })
  await tool(client, 'apply_ops', { ops })
  await tool(client, 'save_document', { path: 'header-picture.docx' })
  const reader = await (await open(await doc.reopened())).connect()
  const [saved] = (await query(reader, { domain: 'headers', type: 'hfPicture' })).items
  expect(saved.imageLayout).toMatchObject({
    widthPx: 90,
    heightPx: 60,
    position: {
      horizontal: { offsetPx: 32, relativeTo: 'page' },
      vertical: { offsetPx: 50, relativeTo: 'page' },
    },
  })
  const label = (await query(reader, { domain: 'headers', containsText: 'Header label' })).items[0]
  expect(label.html).toContain('Header label')
})

it('edits the selected characters and their paragraph through revision-bound format targets', async () => {
  const doc = await open(
    await parseDocx(
      await buildDocx({
        bodyXml:
          '<w:p><w:pPr><w:pStyle w:val="Indented"/></w:pPr><w:r><w:t>repeat repeat</w:t></w:r></w:p>',
        stylesXml: styles,
      }),
    ),
  )
  doc.editor.commands.setTextSelection({ from: 8, to: 14 })
  const client = await doc.connect('captured')
  const selected = await query(client, { scope: 'selection' })
  const [item] = selected.items
  expect(item.format?.paragraph?.indentLeft).toEqual({
    direct: null,
    effective: 0,
    source: 'builtin',
  })
  const apply = await client.callTool({
    name: 'apply_ops',
    arguments: {
      ops: [
        { op: 'setFont', target: { engine: item.target }, color: '#00AA44', fontSize: 16 },
        {
          op: 'setParagraphFormat',
          target: { engine: item.target },
          lineHeight: { rule: 'exact', twips: 360 },
          keepNext: true,
          indentLeft: 120,
        },
      ],
    },
  })
  expect(apply.isError, JSON.stringify(apply.content)).not.toBe(true)
  const save = await client.callTool({ name: 'save_document', arguments: { path: 'format.docx' } })
  expect(save.isError, JSON.stringify(save.content)).not.toBe(true)
  const reopened = await open(await doc.reopened())
  const reader = await reopened.connect()
  const paragraph = (await query(reader)).items[0].format?.paragraph
  expect(paragraph).toMatchObject({
    lineHeight: { direct: { rule: 'exact', twips: 360 }, source: 'direct' },
    keepNext: { direct: true, effective: true, source: 'direct' },
    indentLeft: { direct: 120, effective: 120, source: 'direct' },
  })
  const runs = (await query(reader, { domain: 'runs' })).items
  expect(runs.map(({ format }) => format?.character?.fontSize)).toEqual([
    { direct: null, effective: 12, source: 'docDefaults' },
    { direct: 16, effective: 16, source: 'direct' },
  ])
})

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
    expect(applied.items.map((item) => item.format?.specialIndent?.effective)).toEqual(effective)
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
        (item) => item.format?.specialIndent?.effective,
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
