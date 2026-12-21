import { Editor } from '@tiptap/core'
import { NodeSelection } from '@tiptap/pm/state'
import { parseDocx, saveDocx } from '@genoffice/docx-engine'
import { expect, test } from 'vitest'
import { buildDocx } from '../../../packages/docx-engine/tests/helpers/build-docx'
import { blocksToPmDoc, pmDocToSavePlan } from '../src/renderer/editor/convert'
import { editorExtensions } from '../src/renderer/editor/extensions'
import { documentBookmarks } from '../src/renderer/editor/link-actions'
import { defaultTocSettings, editToc, insertToc } from '../src/renderer/editor/toc-fields'

const field = (kind: string) => '<w:r><w:fldChar w:fldCharType="' + kind + '"/></w:r>'
const text = (value: string) => '<w:r><w:t>' + value + '</w:t></w:r>'
const instruction = (value: string) =>
  '<w:r><w:instrText xml:space="preserve">' + value + '</w:instrText></w:r>'
const heading = (title: string, name: string, id: number) =>
  '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr>' +
  '<w:bookmarkStart w:id="' +
  id +
  '" w:name="' +
  name +
  '"/>' +
  text(title) +
  '<w:bookmarkEnd w:id="' +
  id +
  '"/></w:p>'
const toc = (command: string, title: string, anchor: string) =>
  '<w:p><w:pPr><w:pStyle w:val="TOC1"/></w:pPr>' +
  field('begin') +
  instruction(command) +
  field('separate') +
  '<w:hyperlink w:anchor="' +
  anchor +
  '">' +
  text(title) +
  '<w:r><w:tab/></w:r>' +
  field('begin') +
  instruction(' PAGEREF ' + anchor + ' \\h ') +
  field('separate') +
  text('19') +
  field('end') +
  '</w:hyperlink>' +
  field('end') +
  '</w:p>'

async function withDoc(
  bodyXml: string,
  run: (editor: Editor, parsed: Awaited<ReturnType<typeof parseDocx>>) => Promise<void> | void,
) {
  const parsed = await parseDocx(await buildDocx({ bodyXml }))
  const editor = new Editor({ extensions: editorExtensions, content: blocksToPmDoc(parsed.blocks) })
  try {
    await run(editor, parsed)
  } finally {
    editor.destroy()
  }
}

test('inserts persistent links for duplicate titles and writes custom page labels to DOCX', async () => {
  await withDoc(
    heading('Repeated', 'A', 1) + heading('Repeated', 'B', 2),
    async (editor, parsed) => {
      const tr = editor.state.tr
      expect(
        insertToc(tr, 0, { label: 'Contents', pages: () => ['iv', '2'] }, defaultTocSettings),
      ).toBe(2)
      const saved = await saveDocx(
        parsed,
        pmDocToSavePlan(tr.doc.toJSON(), parsed.blocks).saveBlocks,
      )
      const reopened = await parseDocx(saved)
      const fields = reopened.blocks.flatMap((block) =>
        block.fieldDisplay?.kind === 'tocLine' ? [block.fieldDisplay] : [],
      )
      expect(fields.map((value) => value.right)).toEqual(['iv', '2'])
      const anchors = fields.map((value) => value.anchor)
      expect(new Set(anchors).size).toBe(2)
      const bookmarks = reopened.blocks.flatMap((block) => block.hiddenBookmarks ?? [])
      expect(anchors.every((name) => name && bookmarks.includes(name))).toBe(true)
    },
  )
})

test('updates only the selected directory and keeps its range, field and content-control shell', async () => {
  const first = toc(' TOC \\o "1-1" \\b A \\h ', 'Old A', 'A')
  const second = toc(' TOC \\o "1-1" \\b B \\h ', 'Old B', 'B')
  const control =
    '<w:sdt><w:sdtPr><w:id w:val="17"/><w:alias w:val="Second directory"/></w:sdtPr><w:sdtContent>'
  await withDoc(
    first +
      control +
      second +
      '</w:sdtContent></w:sdt>' +
      heading('New A', 'A', 1) +
      heading('New B', 'B', 2),
    async (editor, parsed) => {
      const select = NodeSelection.create(editor.state.doc, editor.state.doc.firstChild!.nodeSize)
      editor.view.dispatch(editor.state.tr.setSelection(select))
      const config = {
        label: 'Contents',
        originals: parsed.blocks,
        pages: (positions: readonly number[]) => positions.map(() => 'iv'),
      }
      const pages = editor.state.tr
      expect(editToc(pages, config, 'pages')).toBe(true)
      expect(pages.doc.child(0).attrs.fieldDisplay.right).toBe('19')
      expect(pages.doc.child(1).attrs.fieldDisplay).toMatchObject({
        left: 'Old B',
        right: 'iv',
        anchor: 'B',
      })
      const rebuilt = editor.state.tr
      expect(editToc(rebuilt, config, 'rebuild')).toBe(true)
      expect(rebuilt.doc.child(0).attrs.fieldDisplay.left).toBe('Old A')
      expect(rebuilt.doc.child(1).attrs.fieldDisplay.left).toBe('New B')
      expect(rebuilt.doc.child(1).attrs.genXml).toContain('\\b B')
      const saved = await saveDocx(
        parsed,
        pmDocToSavePlan(rebuilt.doc.toJSON(), parsed.blocks).saveBlocks,
      )
      const reopened = await parseDocx(saved)
      expect(reopened.internal.documentXml).toContain('w:alias w:val="Second directory"')
      expect(reopened.internal.documentXml).toContain(
        '<w:bookmarkStart w:id="2" w:name="B"/>' + text('New B') + '<w:bookmarkEnd w:id="2"/>',
      )
      const remove = editor.state.tr
      expect(editToc(remove, config, 'remove')).toBe(true)
      expect(remove.doc.child(0).attrs.fieldDisplay.left).toBe('Old A')
      expect(documentBookmarks(remove.doc).has('B')).toBe(true)
    },
  )
})

test('uses hidden TC entries without making their paragraphs read-only', async () => {
  await withDoc(
    '<w:p>' +
      text('Caption text') +
      field('begin') +
      instruction(' TC "Supplied entry" \\f X \\l 2 ') +
      field('end') +
      '</w:p>',
    async (editor, parsed) => {
      expect(editor.state.doc.firstChild?.type.name).toBe('docParagraph')
      expect(editor.state.doc.firstChild?.lastChild?.attrs.tcInstruction).toContain(
        'Supplied entry',
      )
      const tr = editor.state.tr
      expect(
        insertToc(
          tr,
          0,
          { originals: parsed.blocks, label: 'Contents', pages: () => ['ix'] },
          {
            ...defaultTocSettings,
            useEntryFields: true,
            entryId: 'X',
          },
        ),
      ).toBe(1)
      expect(tr.doc.firstChild?.attrs.fieldDisplay).toMatchObject({
        left: 'Supplied entry',
        level: 2,
        right: 'ix',
      })
      const saved = await saveDocx(
        parsed,
        pmDocToSavePlan(tr.doc.toJSON(), parsed.blocks).saveBlocks,
      )
      const reopened = await parseDocx(saved)
      expect(
        reopened.blocks[1].runs?.some((run) => run.tcInstruction?.includes('Supplied entry')),
      ).toBe(true)
    },
  )
})
