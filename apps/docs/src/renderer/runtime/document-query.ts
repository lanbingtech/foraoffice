import type { Editor } from '@tiptap/core'
import {
  computeListValues,
  type ChartDisplay,
  type ListItemRef,
  type TextboxDisplay,
} from '@genoffice/docx-engine'
import type { DocsEngineTarget, DocsQueryItem, DocsQueryResult } from '../../shared/document-query'
import { documentImageEntriesOf, serializeRangeToHtml } from '../ai/protocol'
import { bindDocumentImageHtml } from './document-media'
import { TableMap } from '@tiptap/pm/tables'
import type { RuntimeDocument } from './docs-runtime'
import { inventoryStructures } from '../ai/structure-inventory'
import { hasDeletionRevision, liveText } from '../ai/doc-utils'
import { canFormatTableCell, columnWidthsPx, ordinaryCellTextState } from '../ai/table-ops'
import {
  canEditBodyPicture,
  describePictureLayout,
  standaloneFloatOf,
} from '../editor/picture-layout'
import { IMAGE_POSITION_BASES } from '../../shared/op-contracts'
import { imageOccurrenceId } from './image-occurrence'
import { measureImagePageRect } from './image-page-layout'
import { paragraphFormatContext, specialIndentForParagraph } from '../editor/special-indent-format'
import {
  characterFormatOf,
  liveParagraphProperties,
  paragraphContextAt,
  paragraphFormatOf,
  PARAGRAPH_TYPES,
} from '../editor/document-format'
import { REDACT_MARK } from '../ai/redact'
import type { SelectionScope } from '../ai/protocol'
import { shapeWrapOf } from '../editor/floating-z-order'
import { EMU_PER_PX } from '../editor/anchor-geometry'
import {
  editableBoxText,
  isDrawingCarrier,
  drawingGroupTranslations,
} from '../editor/drawing-group'
import { THEME_PRESETS, THEME_FONT_PRESETS, THEME_COLOR_PRESETS } from '../theme-presets'
import { formattingStory, storyDocument, storyParagraphFields } from '../editor/story-format'

/** Serializer coordinates remain source-grid coordinates when deleted rows are omitted. */
function cellHtml(table: HTMLTableElement | null, row: number, col: number): string | undefined {
  return [...(table?.querySelectorAll('td[data-row],th[data-row]') ?? [])].find(
    (cell) =>
      cell.closest('table') === table &&
      cell.getAttribute('data-row') === String(row) &&
      cell.getAttribute('data-col') === String(col),
  )?.outerHTML
}

export interface QueryWindow {
  scope?: 'document' | 'selection'
  /** Internal range fixed when issuing a selection query and its continuations. */
  selectedBlocks?: SelectionScope
  /** Internal continuation window; initial public requests start at zero. */
  structureOffset?: number
  /** A structure continuation stays on its original physical cell. */
  structureCell?: { row: number; col: number }
  domain?:
    | 'body'
    | 'paragraphs'
    | 'runs'
    | 'cells'
    | 'images'
    | 'objects'
    | 'sections'
    | 'headers'
    | 'footers'
  startBlockIndex?: number
  endBlockIndex?: number
  type?: string
  storyTarget?: DocsEngineTarget
  containsText?: string
  limit?: number
  maxItemChars?: number
  cursor?: string
}

export interface QueryContinuation {
  documentId: string
  revision: number
  offset: number
  query: QueryWindow
}

export function projectedTargetHtml(editor: Editor, target: DocsEngineTarget): string | undefined {
  if (target.kind === 'paragraph' || target.kind === 'run') {
    const range = target.range
    const node = range && editor.state.doc.nodeAt(range.from)
    if (!node || !PARAGRAPH_TYPES.has(node.type.name) || range.to !== range.from + node.nodeSize)
      return
    const output = document.createElement('p')
    const text = target.textRange
    output.textContent = text
      ? liveText(node.cut(text.from - range.from - 1, text.to - range.from - 1))
      : liveText(node)
    return output.outerHTML
  }
  let result: string | undefined
  editor.state.doc.forEach((node, pos, index) => {
    if (pos !== target.range?.from || pos + node.nodeSize !== target.range?.to) return
    const html = bindDocumentImageHtml(
      serializeRangeToHtml(editor, index, index),
      target.documentId,
      target.revision,
    )
    if (!target.cell) {
      result = html
      return
    }
    if (node.type.name !== 'docTable') return
    const map = TableMap.get(node)
    const table = new DOMParser().parseFromString(html, 'text/html').querySelector('table')
    node.forEach((row, rowOffset) => {
      if (hasDeletionRevision(row)) return
      row.forEach((cell, cellOffset) => {
        if (hasDeletionRevision(cell)) return
        const rect = map.findCell(rowOffset + 1 + cellOffset)
        if (
          target.cell &&
          target.cell.row >= rect.top &&
          target.cell.row < rect.bottom &&
          target.cell.col >= rect.left &&
          target.cell.col < rect.right
        )
          result = cellHtml(table, rect.top, rect.left)
      })
    })
  })
  return result
}

/** Only the existing current-content projection participates in filtering or output. */
export function queryDocument(
  editor: Editor,
  documentId: string,
  revision: number,
  input: QueryWindow,
  sides?: RuntimeDocument,
  continuations = new Map<string, QueryContinuation>(),
): DocsQueryResult {
  let query = input
  let offset = 0
  if (input.cursor) {
    if (Object.keys(input).some((key) => key !== 'cursor'))
      throw new Error('A continuation cannot change query filters or budgets')
    const cursor = continuations.get(input.cursor)
    if (!cursor || cursor.documentId !== documentId || cursor.revision !== revision)
      throw new Error('Stale continuation; restart query_document at the current revision.')
    if (
      !Number.isSafeInteger(cursor.offset) ||
      cursor.offset < 0 ||
      !cursor.query ||
      cursor.query.cursor
    )
      throw new Error('Invalid query continuation')
    query = cursor.query
    offset = cursor.offset
  }
  if (query.scope === 'selection') {
    if (
      query.storyTarget ||
      !query.selectedBlocks ||
      (query.domain && !['body', 'paragraphs', 'runs'].includes(query.domain))
    )
      throw new Error('Selection scope requires a current body selection')
    query = {
      ...query,
      startBlockIndex: Math.max(query.startBlockIndex ?? 0, query.selectedBlocks.startIndex),
      endBlockIndex: Math.min(query.endBlockIndex ?? Infinity, query.selectedBlocks.endIndex),
    }
  }
  const pageFormat = sides?.pageSetup?.documentFormat?.()
  const paragraphContext = paragraphFormatContext(editor, pageFormat)
  let listValues: Map<number, number> | undefined
  const listFormat = (node: Editor['state']['doc'], pos: number) => {
    const { numId, ilvl, kind } = node.attrs
    const def = paragraphContext.numbering.get(String(numId))
    if (!listValues) {
      const positions: number[] = []
      const refs: ListItemRef[] = []
      editor.state.doc.descendants((item, at) => {
        if (hasDeletionRevision(item)) return false
        if (item.type.name !== 'docListItem') return true
        positions.push(at)
        refs.push({ numId: item.attrs.numId ?? null, ilvl: Number(item.attrs.ilvl) || 0 })
        return false
      })
      const values = computeListValues(refs, paragraphContext.numbering)
      listValues = new Map(positions.map((at, index) => [at, values[index]!]))
    }
    const { picBulletSrc: _pic, ...definition } = def?.levels[ilvl] ?? {}
    return {
      kind: kind === 'ordered' ? 'number' : 'bullet',
      numId,
      abstractNumId: def?.abstractNumId,
      level: ilvl,
      value: listValues.get(pos) ?? null,
      restartAt: def?.startOverrides?.[ilvl] ?? null,
      definition,
    }
  }
  const limit = query.limit ?? 20
  const maxChars = query.maxItemChars ?? 2000
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 50 ||
    !Number.isSafeInteger(maxChars) ||
    maxChars < 1 ||
    maxChars > 4000
  )
    throw new Error('Invalid query window budget')
  const items: DocsQueryItem[] = []
  const continuation = (window: QueryWindow, offset: number): string => {
    const cursor = `query:${crypto.randomUUID()}`
    continuations.set(cursor, { documentId, revision, query: { ...window }, offset })
    if (continuations.size > 128) continuations.delete(continuations.keys().next().value!)
    return cursor
  }
  let outputChars = 0
  let matched = 0
  let more = false
  const add = (item: DocsQueryItem) => {
    if (more) return
    if (
      item.blockIndex < (query.startBlockIndex ?? 0) ||
      item.blockIndex > (query.endBlockIndex ?? Infinity)
    )
      return
    const parsed = new DOMParser().parseFromString(item.html, 'text/html')
    if (query.type && item.type !== query.type) return
    if (query.containsText && !parsed.body.textContent?.includes(query.containsText)) return
    if (matched++ < offset) return
    if (items.length >= limit) {
      more = true
      return
    }
    const projected = {
      ...item,
      html: item.html.slice(0, maxChars),
      complete: item.html.length <= maxChars,
      supportedOperations: editor.isEditable
        ? item.supportedOperations
        : item.supportedOperations.filter((name) => name === 'read_document_media'),
      ...(!editor.isEditable &&
      item.supportedOperations.some((name) => name !== 'read_document_media')
        ? {
            limitations: [
              ...(item.limitations ?? []),
              ...item.supportedOperations
                .filter((name) => name !== 'read_document_media')
                .map((operation) => ({
                  operation,
                  code: 'not_editable' as const,
                  reason: 'The current document is not editable.',
                })),
            ],
          }
        : {}),
    }
    const size = JSON.stringify(projected).length
    if (outputChars + size > 18000 && items.length) {
      more = true
      return
    }
    if (projected.structuresPage && !projected.structuresPage.complete)
      projected.structuresPage.nextCursor = continuation(
        {
          ...query,
          startBlockIndex: item.blockIndex,
          endBlockIndex: item.blockIndex,
          limit: 1,
          structureOffset: projected.structuresPage.offset + (projected.structures?.length ?? 0),
          ...(item.target.cell ? { structureCell: item.target.cell } : {}),
        },
        0,
      )
    outputChars += size
    items.push(projected)
  }
  const escaped = (text: string) => {
    const element = document.createElement('p')
    element.textContent = text
    return element.outerHTML
  }
  if (query.domain === 'sections') {
    for (const section of sides?.pageSetup?.list() ?? []) {
      const settings = sides?.pageSetup?.current(section.index)?.settings
      add({
        target: {
          kind: 'section',
          documentId,
          revision,
          range: { from: 0, to: 0 },
          expectedType: 'section',
          address: { section: section.index },
        },
        type: 'section',
        blockIndex: section.firstBlock,
        html: escaped(
          JSON.stringify({
            index: section.index,
            firstBlock: section.firstBlock,
            lastBlock: section.lastBlock,
            paper: section.paper,
            width: section.width,
            height: section.height,
            orientation: section.orientation,
            margins: {
              top: section.margins.top,
              right: section.margins.right,
              bottom: section.margins.bottom,
              left: section.margins.left,
              header: section.margins.header,
              footer: section.margins.footer,
              gutter: section.margins.gutter,
            },
            columns: { count: section.columns.count, spacing: section.columns.spacing },
            titlePg: section.titlePg,
            startType: section.startType,
            pageNumberStart: section.pageNumberStart,
            pageNumberFormat: section.pageNumberFormat,
          }),
        ),
        complete: true,
        format: {
          section: {
            ...section,
            unit: 'twips',
            columns: { ...section.columns, widths: settings?.colWidths ?? null },
            pageBorder: settings?.pageBorder ?? false,
            pageBorderProperties: settings?.pageBorderProps ?? null,
            pageNumberStart: section.pageNumberStart ?? null,
            pageNumberFormat: section.pageNumberFormat ?? null,
            document: pageFormat && {
              ...pageFormat,
              ...(sides?.pageSetup?.setDocumentFormat && {
                themePresets: THEME_PRESETS.map(({ colors }) => colors.name),
                themeFontPresets: THEME_FONT_PRESETS.map(({ nameKey }) =>
                  nameKey.replace('ribbonThemeFont', ''),
                ),
                themeColorPresets: THEME_COLOR_PRESETS.map(({ colors }) => colors.name),
              }),
            },
          },
        },
        supportedOperations: ['set_page_setup'],
      })
    }
  }
  if (query.domain === 'headers' || query.domain === 'footers') {
    const state = sides?.headerFooter?.read()
    if (state) {
      const kind = query.domain === 'headers' ? 'header' : 'footer'
      const sections = state.sections ?? [
        {
          index: 0,
          titlePg: state.titlePg,
          strips: [
            {
              kind,
              view: 'default' as const,
              text: state[kind],
              textEditable: true,
              textboxes: [],
            },
          ],
        },
      ]
      for (const section of sections)
        for (const strip of section.strips) {
          if (strip.kind !== kind) continue
          const target: DocsEngineTarget = {
            kind,
            documentId,
            revision,
            range: { from: 0, to: 0 },
            expectedType: kind,
            address: { section: section.index, kind, view: strip.view },
          }
          add({
            target,
            type: kind,
            blockIndex:
              sides?.pageSetup?.list().find((s) => s.index === section.index)?.firstBlock ?? 0,
            html: escaped(strip.text),
            complete: true,
            supportedOperations: strip.textEditable === false ? [] : ['set_header_footer'],
            format: {
              story: {
                owner: 'owner' in strip ? strip.owner : undefined,
                inherited: 'inherited' in strip ? strip.inherited : undefined,
                sharedTargets: 'sharedTargets' in strip ? strip.sharedTargets : undefined,
              },
            },
          })
          for (const picture of sides?.headerFooter?.pictures?.(section.index, kind, strip.view) ??
            []) {
            add({
              target: {
                ...target,
                kind: 'image',
                expectedType: 'hfPicture',
                objectIndex: picture.drawing,
              },
              type: 'hfPicture',
              blockIndex:
                sides?.pageSetup?.list().find((s) => s.index === section.index)?.firstBlock ?? 0,
              html: '<img>',
              complete: true,
              supportedOperations: picture.editable
                ? ['setImageProperties', 'setImagePosition']
                : [],
              imageLayout: {
                widthPx: picture.widthPx ?? null,
                heightPx: picture.heightPx ?? null,
                unit: 'px',
                mode: 'floating',
                wrap: picture.wrap ?? null,
                rotationDegrees: picture.rotationDeg ?? 0,
                align: picture.align ?? null,
                position: {
                  horizontal: {
                    alignment: picture.posH ?? null,
                    offsetPx: picture.posXPx ?? null,
                    relativeTo: picture.posHRel ?? 'page',
                  },
                  vertical: {
                    alignment: picture.posV ?? null,
                    offsetPx: picture.posYPx ?? null,
                    relativeTo: picture.posVRel ?? 'page',
                  },
                },
                ...(picture.editable && { positionBases: ['page'] }),
              },
            })
          }
          for (const box of strip.textboxes ?? [])
            add({
              target: {
                ...target,
                kind: 'textbox',
                expectedType: 'textbox',
                address: {
                  section: section.index,
                  kind,
                  view: strip.view,
                  textboxIndex: box.index,
                },
              },
              type: 'textbox',
              blockIndex:
                sides?.pageSetup?.list().find((s) => s.index === section.index)?.firstBlock ?? 0,
              html: escaped(box.text),
              complete: true,
              supportedOperations: box.editable ? ['set_header_footer'] : [],
            })
        }
    }
  }
  if (query.storyTarget) {
    const target = query.storyTarget
    if (target.documentId !== documentId || target.revision !== revision)
      throw new Error('Stale story target; query_document again.')
    if (
      !['shape', 'header', 'footer', 'textbox'].includes(target.kind ?? '') ||
      (query.domain !== 'paragraphs' && query.domain !== 'runs')
    )
      throw new Error('Use a header, footer or textbox target with the paragraphs or runs domain.')
    const source = sides && formattingStory(sides, target)
    if (!source) throw new Error('This text story is unavailable.')
    const story = storyDocument(source)
    const blockIndex = target.address
      ? (sides.pageSetup?.list().find((section) => section.index === target.address?.section)
          ?.firstBlock ?? 0)
      : editor.state.doc.resolve(target.range.from).index(0)
    story.descendants((node, pos, parent) => {
      if (more || hasDeletionRevision(node)) return false
      if (node.type.name !== 'docParagraph') return true
      const effective = liveParagraphProperties(node, paragraphContext)
      const resolved: DocsEngineTarget = {
        kind: query.domain === 'paragraphs' ? 'storyParagraph' : 'storyRun',
        documentId,
        revision,
        expectedType: node.type.name,
        range: { from: pos, to: pos + node.nodeSize },
        ...(target.address
          ? { address: target.address }
          : { storyCarrier: target.range, objectIndex: target.objectIndex }),
      }
      if (query.domain === 'paragraphs') {
        const fields = new Set(
          storyParagraphFields(node, parent).map((key) =>
            key === 'lineSpacing' ? 'lineHeight' : key,
          ),
        )
        add({
          target: resolved,
          type: node.type.name,
          blockIndex,
          html: escaped(liveText(node)),
          complete: true,
          supportedOperations: source.editable
            ? ['setParagraphFormat', 'setFont', 'clearFormatting']
            : [],
          format: {
            paragraph: Object.fromEntries(
              Object.entries(paragraphFormatOf(node, effective)).filter(
                ([name]) => fields.has(name) || name === 'styleId',
              ),
            ),
          },
        })
      } else
        node.forEach((run, offset) => {
          if (
            more ||
            !run.isText ||
            run.marks.some(({ type }) => type.name === 'del' || type.name === REDACT_MARK)
          )
            return
          const from = pos + 1 + offset
          add({
            target: { ...resolved, textRange: { from, to: from + run.nodeSize } },
            type: 'text',
            blockIndex,
            html: escaped(run.text!),
            complete: true,
            supportedOperations: source.editable ? ['setFont', 'clearFormatting'] : [],
            format: { character: characterFormatOf(run, effective, paragraphContext) },
          })
        })
      return false
    })
  }
  editor.state.doc.forEach((node, pos, index) => {
    if (query.storyTarget || more) return
    if (index < (query.startBlockIndex ?? 0) || index > (query.endBlockIndex ?? Infinity)) return
    const selection = query.selectedBlocks
    const paragraphRange = (from: number, to: number) => {
      if (selection?.isRange) {
        from = Math.max(from, selection.from)
        to = Math.min(to, selection.to)
      }
      return from < to ? { from, to } : undefined
    }
    const paragraphTarget = (
      paragraph: typeof node,
      from: number,
      kind: NonNullable<DocsEngineTarget['kind']>,
    ): DocsEngineTarget => ({
      kind,
      documentId,
      revision,
      range: { from, to: from + paragraph.nodeSize },
      expectedType: paragraph.type.name,
    })
    if (query.domain === 'objects') {
      const objectsAt = (host: typeof node, offset: number) => {
        const node = host
        const pos = offset
        if (!isDrawingCarrier(node.type.name) || hasDeletionRevision(node)) return
        const chart = node.attrs.chartDisplay as ChartDisplay | null
        if (chart) {
          const editable = chart.layoutEditable || Boolean(node.attrs.genChart)
          add({
            target: { ...paragraphTarget(node, pos, 'shape'), objectIndex: 0 },
            blockIndex: index,
            type: 'chart',
            html: escaped(chart.title ?? node.attrs.label ?? ''),
            supportedOperations: editable ? ['setShapeFormat'] : [],
            complete: true,
            format: {
              object: {
                widthPx: chart.widthPx ?? null,
                heightPx: chart.heightPx ?? null,
                wrap: node.attrs.imageWrap,
                xPx:
                  node.attrs.imageOffsetXEmu == null
                    ? null
                    : Number(node.attrs.imageOffsetXEmu) / EMU_PER_PX,
                yPx:
                  node.attrs.imageOffsetYEmu == null
                    ? null
                    : Number(node.attrs.imageOffsetYEmu) / EMU_PER_PX,
                editableFields: editable ? ['widthPx', 'heightPx', 'xPx', 'yPx'] : [],
              },
            },
          })
          return
        }
        const boxes = node.attrs.textboxes as TextboxDisplay[] | null
        boxes?.forEach((box, objectIndex) => {
          const labelText = editableBoxText(box)
          const source = box.drawingSource
          const group = source?.group
          const move = source && drawingGroupTranslations(node.attrs)[source.drawingIndex]
          add({
            target: { ...paragraphTarget(node, pos, 'shape'), objectIndex },
            blockIndex: index,
            type: box.picture ? 'pictureBox' : box.txbxIndex !== undefined ? 'textbox' : 'shape',
            html: escaped(box.drawingSource?.name ?? node.attrs.label ?? ''),
            supportedOperations: [
              'setShapeFormat',
              ...(labelText === undefined ? [] : ['setShapeText']),
              ...(source ? ['deleteDrawing', 'moveDrawing'] : []),
            ],
            complete: true,
            format: {
              object: {
                widthPx: box.widthPx ?? null,
                heightPx: box.heightPx ?? null,
                rotationDegrees: box.rotDeg ?? 0,
                fill: box.fill ?? null,
                outlineColor: box.borderColor ?? null,
                outlineWidthPx: box.borderWidthPx ?? null,
                wrap: shapeWrapOf(box),
                zOrder: box.z ?? 0,
                xPx: group
                  ? (group.originXEmu + (move?.dxEmu ?? 0)) / EMU_PER_PX
                  : box.offsetXEmu == null
                    ? null
                    : box.offsetXEmu / EMU_PER_PX,
                yPx: group
                  ? (group.originYEmu + (move?.dyEmu ?? 0)) / EMU_PER_PX
                  : box.offsetYEmu == null
                    ? null
                    : box.offsetYEmu / EMU_PER_PX,
                positionScope: group ? 'group' : 'object',
                grouped: box.drawingSource?.grouped ?? false,
                ...(labelText !== undefined && { text: labelText }),
                editableFields: [
                  ...(labelText !== undefined ? ['text'] : []),
                  'wrap',
                  'zOrder',
                  'widthPx',
                  'heightPx',
                  'rotationDegrees',
                  ...(!box.picture ? ['fill', 'outlineColor', 'outlineWidthPx'] : []),
                  ...(group ||
                  (source && !source.grouped && box.floating) ||
                  (boxes.length === 1 && shapeWrapOf(box))
                    ? ['xPx', 'yPx']
                    : []),
                ],
              },
            },
          })
        })
      }
      if (hasDeletionRevision(node)) return
      if (node.type.name === 'docTable') {
        node.descendants((child, at) => {
          if (hasDeletionRevision(child)) return false
          if (child.type.name === 'docCellBoxes') {
            objectsAt(child, pos + 1 + at)
            return false
          }
          return child.type.name !== 'docNestedTable'
        })
      } else objectsAt(node, pos)
      return
    }
    if (query.domain === 'paragraphs' || query.domain === 'runs') {
      const project = (paragraph: typeof node, from: number) => {
        const end = from + paragraph.nodeSize
        if (
          selection &&
          (selection.isRange
            ? selection.from >= end || selection.to <= from
            : selection.from <= from || selection.from >= end)
        )
          return
        const context = paragraphContextAt(editor.state.doc, from, paragraphContext)
        const effective = liveParagraphProperties(paragraph, context)
        if (query.domain === 'paragraphs') {
          const target = paragraphTarget(paragraph, from, 'paragraph')
          if (selection?.isRange) target.textRange = paragraphRange(from + 1, end - 1)
          add({
            target,
            type: paragraph.type.name,
            blockIndex: index,
            html: escaped(liveText(paragraph)),
            complete: true,
            supportedOperations: [
              'setParagraphFormat',
              'setFont',
              'clearFormatting',
              ...(sides?.extras?.styles ? ['applyStyle'] : []),
              ...(paragraph.type.name === 'docListItem' ? ['setListLevel'] : []),
              ...(paragraph === node &&
              (paragraph.type.name === 'docParagraph' || paragraph.attrs.outlineOnly)
                ? ['setOutlineLevel']
                : []),
            ],
            format: {
              paragraph: paragraphFormatOf(paragraph, effective),
              specialIndent: specialIndentForParagraph(paragraph, context),
              ...(paragraph.type.name === 'docListItem' && { list: listFormat(paragraph, from) }),
            },
          })
          return
        }
        paragraph.forEach((run, offset) => {
          if (
            !run.isText ||
            run.marks.some((mark) => mark.type.name === 'del' || mark.type.name === REDACT_MARK)
          )
            return
          const runFrom = from + 1 + offset
          const textRange = paragraphRange(runFrom, runFrom + run.nodeSize)
          if (!textRange) return
          add({
            target: { ...paragraphTarget(paragraph, from, 'run'), textRange },
            type: 'text',
            blockIndex: index,
            html: escaped(run.text!.slice(textRange.from - runFrom, textRange.to - runFrom)),
            complete: true,
            supportedOperations: ['setFont', 'clearFormatting'],
            format: { character: characterFormatOf(run, effective, context) },
          })
        })
      }
      if (hasDeletionRevision(node)) return
      if (PARAGRAPH_TYPES.has(node.type.name)) project(node, pos)
      else if (node.type.name === 'docTable')
        node.descendants((child, offset) => {
          if (hasDeletionRevision(child) || child.type.name === 'docProtected') return false
          if (!PARAGRAPH_TYPES.has(child.type.name)) return !more
          project(child, pos + offset + 1)
          return false
        })
      return
    }
    const html = bindDocumentImageHtml(
      serializeRangeToHtml(editor, index, index),
      documentId,
      revision,
    )
    if (!html) return
    const parsed = new DOMParser().parseFromString(html, 'text/html')
    if (query.domain === 'cells') {
      if (node.type.name !== 'docTable') return
      const map = TableMap.get(node)
      const table = parsed.querySelector('table')
      node.forEach((row, rowOffset) => {
        if (hasDeletionRevision(row)) return
        row.forEach((cell, cellOffset) => {
          if (hasDeletionRevision(cell)) return
          const rect = map.findCell(rowOffset + 1 + cellOffset)
          if (
            query.structureCell &&
            (query.structureCell.row !== rect.top || query.structureCell.col !== rect.left)
          )
            return
          if (cell.attrs.gridGap || cell.attrs.mergeGap) return
          const state = ordinaryCellTextState(node, row, cell)
          const from = pos + rowOffset + cellOffset + 2
          const structures = inventoryStructures(editor.state.doc, from, from + cell.nodeSize)
          add({
            target: {
              kind: 'cell',
              documentId,
              revision,
              range: { from: pos, to: pos + node.nodeSize },
              expectedType: 'docTable',
              cell: { row: rect.top, col: rect.left },
            },
            type: 'docTableCell',
            blockIndex: index,
            html: cellHtml(table, rect.top, rect.left) ?? '',
            complete: true,
            supportedOperations: [
              ...(state.editable ? ['setTableCellText'] : []),
              ...(canFormatTableCell(node, row, cell) ? ['setTableCellFormat'] : []),
            ],
            format: {
              cell: {
                rowspan: rect.bottom - rect.top,
                colspan: rect.right - rect.left,
                columnWidthsPx: columnWidthsPx(node, map)?.slice(rect.left, rect.right) ?? null,
                fill: cell.attrs.fill,
                borders: cell.attrs.borders,
                vAlign: cell.attrs.vAlign ?? 'top',
                marginsTwips: cell.attrs.cellMar,
                effectiveMarginsTwips: {
                  top: 0,
                  right: 108,
                  bottom: 0,
                  left: 108,
                  ...node.attrs.cellMar,
                  ...cell.attrs.cellMar,
                },
                textDirection: cell.attrs.textDirection,
                wrapText: cell.attrs.noWrap !== true,
              },
              row: {
                index: rect.top,
                heightTwips: row.attrs.heightTwips,
                heightRule: row.attrs.heightRule,
                allowBreak: !row.attrs.cantSplit,
                repeatHeader: row.attrs.repeatHeader,
              },
            },
            ...(state.editable
              ? {}
              : {
                  limitations: [
                    {
                      operation: 'setTableCellText',
                      code: 'protected_content' as const,
                      reason: state.reason!,
                    },
                  ],
                }),
            projection: { lossless: false, contentKinds: state.contentKinds },
            structures: structures
              .slice(query.structureOffset ?? 0, (query.structureOffset ?? 0) + 32)
              .map((item) => ({ ...item, id: `structure:${documentId}:${revision}:${item.id}` })),
            structuresComplete: !query.structureOffset && structures.length <= 32,
            structuresPage: {
              offset: query.structureOffset ?? 0,
              complete: (query.structureOffset ?? 0) + 32 >= structures.length,
            },
          })
        })
      })
      return
    }
    if (query.domain === 'images') {
      documentImageEntriesOf(node).forEach(({ node: image, from }, ordinal) => {
        const src = `media:${documentId}:${revision}:${index}.${ordinal}`
        const imageLayout = {
          ...describePictureLayout(image),
          pageRect: measureImagePageRect(editor, pos + from),
        }
        const imagePos = pos + from
        const parent = editor.state.doc.resolve(imagePos)
        const editable =
          canEditBodyPicture(image, parent.depth) &&
          Array.from({ length: parent.depth }, (_, i) => parent.node(i + 1)).every(
            (n) => !hasDeletionRevision(n),
          )
        const mixed = image.attrs.drawingIndex != null
        const imageRange = { from: imagePos, to: imagePos + image.nodeSize }
        const canPreset = editable && !mixed && (!from || Boolean(standaloneFloatOf(node)))
        if (editable && from && node.attrs.align) imageLayout.align = node.attrs.align
        add({
          target: {
            kind: 'image',
            documentId,
            revision,
            range: imageRange,
            expectedType: image.type.name,
          },
          ...(editable &&
            mixed && {
              structures: inventoryStructures(editor.state.doc, imageRange.from, imageRange.to)
                .filter((st) => st.kind === 'image')
                .map((st) => ({
                  ...st,
                  id: 'structure:' + documentId + ':' + revision + ':' + st.id,
                })),
              structuresComplete: true,
            }),
          type: 'image',
          blockIndex: index,
          html: `<img src="${src}">`,
          complete: true,
          mediaRef: src,
          imageId: imageOccurrenceId(editor, documentId, pos + from),
          imageLayout:
            editable && !mixed
              ? { ...imageLayout, positionBases: IMAGE_POSITION_BASES }
              : imageLayout,
          carrierTarget: {
            kind: 'block',
            documentId,
            revision,
            range: { from: pos, to: pos + node.nodeSize },
            expectedType: node.type.name,
          },
          supportedOperations: [
            'read_document_media',
            ...(editable
              ? [
                  'setImageProperties',
                  ...(mixed ? ['replaceImage', 'deleteDrawing', 'moveDrawing'] : ['setImageWrap']),
                ]
              : []),
            ...(editable && !mixed && (imageLayout.mode === 'floating' || canPreset)
              ? ['setImagePosition']
              : []),
          ],
        })
      })
      return
    }
    if (query.domain && query.domain !== 'body') return
    const structures = inventoryStructures(editor.state.doc, pos, pos + node.nodeSize)
    const paragraph = PARAGRAPH_TYPES.has(node.type.name) && !hasDeletionRevision(node)
    const isTable = node.type.name === 'docTable' && !hasDeletionRevision(node)
    const format = paragraph
      ? {
          specialIndent: specialIndentForParagraph(node, paragraphContext),
          paragraph: paragraphFormatOf(node, liveParagraphProperties(node, paragraphContext)),
          ...(node.type.name === 'docListItem' && { list: listFormat(node, pos) }),
        }
      : isTable
        ? {
            table: {
              styleId: node.attrs.tblStyleId,
              look: node.attrs.tblLook,
              columnWidthsPx: columnWidthsPx(node, TableMap.get(node)),
              widthPx: node.attrs.widthPx,
              widthPercent: node.attrs.widthPct,
              align: node.attrs.tblAlign ?? 'left',
              fill: node.attrs.tblFill,
              borders: node.attrs.borders,
              marginsTwips: node.attrs.cellMar,
              wrap: node.attrs.tblFloatSource ?? node.attrs.tblFloat ?? 'none',
              floatXTwips: node.attrs.tblFloatXTwips,
              floatYTwips: node.attrs.tblFloatYTwips,
              distanceTwips: node.attrs.tblFloatDistance,
              autoFit: node.attrs.tblAutoFit,
              bidi: node.attrs.bidiVisual,
            },
          }
        : undefined
    add({
      target: {
        kind: 'block',
        documentId,
        revision,
        range: { from: pos, to: pos + node.nodeSize },
        expectedType: node.type.name,
        ...(paragraph &&
          selection?.isRange && {
            textRange: paragraphRange(pos + 1, pos + node.nodeSize - 1),
          }),
      },
      type: node.type.name,
      blockIndex: index,
      html,
      complete: html.length <= maxChars,
      ...(format && { format }),
      supportedOperations: isDrawingCarrier(node.type.name)
        ? ['deleteBlocks']
        : [
            'setFont',
            ...(paragraph ? ['clearFormatting'] : []),
            'findReplace',
            'deleteBlocks',
            ...(paragraph ? ['setParagraphFormat'] : []),
            ...(paragraph && (node.type.name === 'docParagraph' || node.attrs.outlineOnly)
              ? ['setOutlineLevel']
              : []),
            ...(paragraph && sides?.extras?.styles ? ['applyStyle'] : []),
            ...(node.type.name === 'docParagraph' || node.type.name === 'docListItem'
              ? ['setList']
              : []),
            ...(node.type.name === 'docListItem' ? ['clearList', 'setListLevel'] : []),
            ...(['docListItem', 'docParagraph'].includes(node.type.name) &&
            sides?.extras?.formatNumbering
              ? ['set_list_numbering']
              : []),
            ...(isTable
              ? ['setTableFormat', 'setTableStyle', 'setTableRowFormat', 'setTableCellFormat']
              : []),
          ],
      structures: structures
        .slice(query.structureOffset ?? 0, (query.structureOffset ?? 0) + 32)
        .map((item) => ({ ...item, id: `structure:${documentId}:${revision}:${item.id}` })),
      structuresComplete: !query.structureOffset && structures.length <= 32,
      structuresPage: {
        offset: query.structureOffset ?? 0,
        complete: (query.structureOffset ?? 0) + 32 >= structures.length,
      },
    })
  })
  let nextCursor: string | undefined
  if (more) {
    nextCursor = continuation(query, offset + items.length)
  }
  return {
    documentId,
    revision,
    page: { complete: !more, ...(nextCursor ? { nextCursor } : {}) },
    items,
  }
}
