import { isDrawingCarrier } from './drawing-group'
import { Editor, getSchema, type Extensions } from '@tiptap/core'
import type { Node, Schema } from '@tiptap/pm/model'
import type { TextboxDisplay } from '@genoffice/docx-engine'
import type { DocsEngineTarget } from '../../shared/document-query'
import type { RuntimeDocument } from '../runtime/docs-runtime'
import { executeOps, type ExecuteOutcome, type Op } from '../ai/ops'
import { hasDeletionRevision, liveText } from '../ai/doc-utils'
import { textboxDocJson, textboxParasFromJson, textboxSubExtensions } from './extensions'
import type { PmNode } from './convert'

export interface StoryFormatSource {
  extensions: Extensions
  json: PmNode
  editable: boolean
  commit(json: PmNode, initial: PmNode, scope: 'section' | 'shared'): string | null
}

const schemas = new WeakMap<Extensions, Schema>()
export function storyDocument(source: StoryFormatSource): Node {
  let schema = schemas.get(source.extensions)
  if (!schema) {
    schema = getSchema(source.extensions)
    schemas.set(source.extensions, schema)
  }
  return schema.nodeFromJSON(source.json)
}

export function formattingStory(
  doc: RuntimeDocument,
  target: DocsEngineTarget,
): StoryFormatSource | undefined {
  if (target.address) return doc.headerFooter?.formattingStory?.(target.address)
  const carrier = target.storyCarrier ?? target.range
  const index = target.objectIndex
  const body = doc.editor.state.doc
  if (
    index === undefined ||
    !Number.isSafeInteger(index) ||
    index < 0 ||
    !Number.isSafeInteger(carrier?.from) ||
    !Number.isSafeInteger(carrier?.to) ||
    carrier.from < 0 ||
    carrier.to > body.content.size ||
    carrier.from >= carrier.to ||
    body.resolve(carrier.from).depth !== 0
  )
    return
  const node = body.nodeAt(carrier.from)
  if (
    !node ||
    !isDrawingCarrier(node.type.name) ||
    carrier.to !== carrier.from + node.nodeSize ||
    hasDeletionRevision(node)
  )
    return
  const boxes = node.attrs.textboxes as TextboxDisplay[] | null
  const box = boxes?.[index]
  if (!boxes || !box || box.picture || box.readOnly || box.paras.some((para) => para.cells)) return
  return {
    extensions: textboxSubExtensions,
    json: textboxDocJson(box),
    editable: doc.editor.isEditable,
    commit(json) {
      if (!doc.editor.isEditable || doc.editor.state.doc.nodeAt(carrier.from) !== node)
        return 'The textbox is no longer an editable target.'
      const next = boxes.map((other, idx) =>
        idx === index ? { ...other, paras: textboxParasFromJson(json) } : other,
      )
      doc.editor.view.dispatch(
        doc.editor.state.tr.setNodeMarkup(carrier.from, undefined, {
          ...node.attrs,
          textboxes: next,
        }),
      )
      return null
    },
  }
}

export function isStoryFormatTarget(target: DocsEngineTarget | undefined): boolean {
  return target?.kind === 'storyParagraph' || target?.kind === 'storyRun'
}

const storyIdentity = (target: DocsEngineTarget) =>
  JSON.stringify([
    target.address?.section,
    target.address?.kind,
    target.address?.view,
    target.address?.textboxIndex,
    target.storyCarrier?.from,
    target.storyCarrier?.to,
    target.objectIndex,
    target.storyScope ?? 'section',
  ])

const paragraphFields = new Set([
  'align',
  'lineSpacing',
  'lineHeight',
  'indentLeft',
  'indentRight',
  'indentFirstLine',
  'spaceBefore',
  'spaceAfter',
  'spaceBeforeAuto',
  'spaceAfterAuto',
  'shadingFill',
  'borders',
  'tabs',
])
const hfCellFields = new Set([
  'align',
  'lineSpacing',
  'lineHeight',
  'indentLeft',
  'indentFirstLine',
  'spaceBefore',
  'spaceAfter',
  'tabs',
])

export function storyParagraphFields(node: Node, parent: Node | null): string[] {
  return [...(parent?.type.name === 'hfCell' ? hfCellFields : paragraphFields)].filter(
    (field) => field !== 'tabs' || 'tabStops' in node.attrs,
  )
}

export function executeStoryFormatting(
  doc: RuntimeDocument,
  ops: Op[],
  epoch: { documentId: string; revision: number },
  dryRun: boolean,
): ExecuteOutcome {
  const fail = (error: string): ExecuteOutcome => ({ ok: false, error, results: [], summary: '' })
  const target = ops[0]?.target?.engine
  if (!target || !isStoryFormatTarget(target)) return fail('Use a story formatting target.')
  const source = formattingStory(doc, target)
  if (!source?.editable) return fail('The text story is unavailable or read-only.')
  if (target.storyScope === 'shared' && !target.address)
    return fail('Only a shared header or footer part has shared scope.')
  const scratch = new Editor({
    element: document.createElement('div'),
    extensions: source.extensions,
    content: source.json,
  })
  try {
    const initial = scratch.getJSON() as PmNode
    const body = scratch.state.doc
    const normalized: Op[] = []
    for (const op of ops) {
      const engine = op.target?.engine
      if (
        !engine ||
        !isStoryFormatTarget(engine) ||
        storyIdentity(engine) !== storyIdentity(target) ||
        Object.keys(op.target!).length !== 1 ||
        op.deleteStructures !== undefined
      )
        return fail('A format batch must address one text story with a consistent sharing scope.')
      if (
        op.op !== 'setFont' &&
        !(op.op === 'clearFormatting' && op.mode === 'character') &&
        (op.op !== 'setParagraphFormat' || engine.kind !== 'storyParagraph')
      )
        return fail('Use setFont on story text or setParagraphFormat on a story paragraph.')
      const { range, textRange } = engine
      if (
        !range ||
        !Number.isSafeInteger(range.from) ||
        !Number.isSafeInteger(range.to) ||
        range.from < 0 ||
        range.to > body.content.size ||
        range.from >= range.to
      )
        return fail('Invalid story paragraph range.')
      const node = body.nodeAt(range.from)
      if (
        !node ||
        node.type.name !== 'docParagraph' ||
        engine.expectedType !== node.type.name ||
        range.to !== range.from + node.nodeSize ||
        hasDeletionRevision(node)
      )
        return fail('The range no longer addresses a live paragraph in the story.')
      if (op.op === 'setParagraphFormat') {
        const allowed = storyParagraphFields(node, body.resolve(range.from).parent)
        if (
          Object.keys(op).some((key) => key !== 'op' && key !== 'target' && !allowed.includes(key))
        )
          return fail('One or more paragraph fields are unavailable in this text story.')
      }
      if (
        (engine.kind === 'storyRun' && !textRange) ||
        (textRange &&
          (!Number.isSafeInteger(textRange.from) ||
            !Number.isSafeInteger(textRange.to) ||
            textRange.from <= range.from ||
            textRange.to >= range.to ||
            textRange.from >= textRange.to))
      )
        return fail('The character range must be inside the story paragraph.')
      if (engine.expectedHtml !== undefined) {
        const html = document.createElement('p')
        html.textContent = textRange
          ? node.textBetween(textRange.from - range.from - 1, textRange.to - range.from - 1)
          : liveText(node)
        if (html.outerHTML !== engine.expectedHtml)
          return fail('Story target content precondition failed.')
      }
      normalized.push({
        ...op,
        target: {
          engine: {
            ...epoch,
            kind: engine.kind === 'storyRun' ? 'run' : 'paragraph',
            expectedType: node.type.name,
            range,
            ...(textRange && { textRange }),
          },
        },
      })
    }
    const result = executeOps(scratch, normalized, {
      engineEpoch: epoch,
      styles: doc.extras?.styles,
      markAi: false,
    })
    if (!result.ok || !result.results.some(({ changed }) => changed)) return result
    if (dryRun) return { ...result, wouldChange: true, previewResults: result.results }
    const error = source.commit(
      scratch.getJSON() as PmNode,
      initial,
      target.storyScope ?? 'section',
    )
    return error ? fail(error) : result
  } finally {
    scratch.destroy()
  }
}
