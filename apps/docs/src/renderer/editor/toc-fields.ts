import type { Node as PmNode, Schema } from '@tiptap/pm/model'
import type { EditorState, Transaction } from '@tiptap/pm/state'
import {
  decodeEntities,
  fieldInstructions,
  generateTocFieldXml,
  type Block,
  type FieldDisplay,
  type StyleInfo,
  type TocEntry,
  type TocFieldOptions,
} from '@genoffice/docx-engine'
import { collectHeadings } from './headings'
import { documentBookmarks } from './link-actions'

export type TocPages = (positions: readonly number[]) => Array<string | undefined> | null
export type TocAction = 'pages' | 'rebuild' | 'remove'

interface TocBlock {
  node: PmNode
  pos: number
  original?: Block
  xml: string
}

interface TocField {
  from: number
  to: number
  instruction: string
  blocks: TocBlock[]
}

export interface TocSettings {
  firstLevel: number
  lastLevel: number
  styles: string
  scope: string
  entryId: string
  useEntryFields: boolean
  useOutline: boolean
  hyperlinks: boolean
  pageNumbers: boolean
  alignPage: boolean
  leader: NonNullable<TocFieldOptions['leader']>
}

export const defaultTocSettings: TocSettings = {
  firstLevel: 1,
  lastLevel: 3,
  styles: '',
  scope: '',
  entryId: '',
  useEntryFields: false,
  useOutline: true,
  hyperlinks: true,
  pageNumbers: true,
  alignPage: true,
  leader: 'dot',
}

export function smartTocHeadings(doc: PmNode) {
  const headings: Array<{ pos: number; level: number; text: string }> = []
  doc.forEach((node, pos) => {
    if (node.type.name !== 'docParagraph') return
    const text = node.textContent.trim()
    if (!text || text.length > 100 || /[。！？!?]$/.test(text)) return
    const decimal = /^(\d+(?:\.\d+)*)[.、)\s]+\D/.exec(text)
    const chapter =
      /^(?:chapter\s+[\divxlcdm]+\b|第[一二三四五六七八九十百零0-9]+[章节篇部卷])/i.test(text)
    const section =
      /^(?:abstract|introduction|contents|summary|conclusion|references|appendix(?:\s+[a-z0-9]+)?|摘要|引言|绪论|结论|参考文献|附录)$/i.test(
        text,
      )
    if (decimal || chapter || section)
      headings.push({ pos, level: Math.min(decimal?.[1].split('.').length ?? 1, 9), text })
  })
  return headings
}

export function applySmartTocHeadings(
  tr: Transaction,
  headings: ReturnType<typeof smartTocHeadings>,
) {
  const type = tr.doc.type.schema.nodes.docHeading
  for (const { pos, text, level } of headings) {
    const node = tr.doc.nodeAt(pos)
    if (node?.type.name === 'docParagraph' && node.textContent.trim() === text)
      tr.setNodeMarkup(pos, type, { ...node.attrs, level, outlineOnly: true })
  }
}

function switchArgument(value: string) {
  return '"' + value.replace(/"/g, '') + '"'
}

export function tocInstruction(settings: TocSettings): string {
  return (
    ' ' +
    [
      'TOC',
      '\\o ' + switchArgument(settings.firstLevel + '-' + settings.lastLevel),
      settings.styles && '\\t ' + switchArgument(settings.styles),
      settings.scope && '\\b ' + switchArgument(settings.scope),
      settings.useEntryFields &&
        '\\f' + (settings.entryId ? ' ' + switchArgument(settings.entryId) : ''),
      settings.useOutline && '\\u',
      settings.hyperlinks && '\\h',
      !settings.pageNumbers && '\\n',
      '\\z',
    ]
      .filter(Boolean)
      .join(' ') +
    ' '
  )
}

function switchesOf(instruction: string): Map<string, string> {
  return new Map(
    Array.from(
      instruction.matchAll(/\\([a-z])(?=\s|$)(?:\s+(?:"([^"]*)"|([^\s\\]+)))?/gi),
      ([, name, quoted, bare]) => [name.toLowerCase(), quoted ?? bare ?? ''],
    ),
  )
}

function documentBlocks(doc: PmNode, originals: readonly Block[]): TocBlock[] {
  const byIndex = new Map(originals.map((block) => [block.docxIndex, block]))
  const blocks: TocBlock[] = []
  doc.forEach((node, pos) => {
    const original = node.attrs.docxIndex == null ? undefined : byIndex.get(node.attrs.docxIndex)
    blocks.push({ node, pos, original, xml: node.attrs.genXml ?? original?.originalXml ?? '' })
  })
  return blocks
}

function tocFields(blocks: TocBlock[]): TocField[] {
  const fields: TocField[] = []
  const stack: Array<{ start: number; instruction: string; result: boolean }> = []
  for (const [index, block] of blocks.entries()) {
    const to = block.pos + block.node.nodeSize
    const record = (start: number, instruction: string) => {
      if (/^\s*TOC(?:\s|$)/i.test(instruction)) {
        fields.push({
          from: blocks[start].pos,
          to,
          instruction,
          blocks: blocks.slice(start, index + 1),
        })
      }
    }
    for (const [token, content] of block.xml.matchAll(
      /<w:instrText\b[^>]*>([\s\S]*?)<\/w:instrText>|<w:(?:fldChar|fldSimple)\b[^>]*>/g,
    )) {
      const frame = stack.at(-1)
      if (content !== undefined) {
        if (frame && !frame.result) frame.instruction += decodeEntities(content)
      } else if (token.startsWith('<w:fldSimple')) {
        const value = attribute(token, 'instr')
        if (value && !frame) record(index, value)
      } else {
        const kind = attribute(token, 'fldCharType')
        if (kind === 'begin') stack.push({ start: index, instruction: '', result: false })
        else if (kind === 'separate' && frame) frame.result = true
        else if (kind === 'end' && frame) {
          stack.pop()
          if (frame.result && !stack.length) record(frame.start, frame.instruction)
        }
      }
    }
  }
  return fields
}

function tocFieldForEdit(blocks: TocBlock[], selection: number, at?: number) {
  const fields = tocFields(blocks)
  const position = at ?? selection
  const selected = fields.find(({ from, to }) => position >= from && position < to)
  return selected ?? (at === undefined && fields.length === 1 ? fields[0] : undefined)
}

export function tocUpdatePosition(state: EditorState, originals: readonly Block[], at?: number) {
  return tocFieldForEdit(documentBlocks(state.doc, originals), state.selection.from, at)?.from
}

function attribute(tag: string, name: string) {
  const match = new RegExp('\\bw:' + name + '\\s*=\\s*(?:"([^"]*)"|\x27([^\x27]*)\x27)').exec(tag)
  return match ? decodeEntities(match[1] ?? match[2]) : undefined
}

function levelIn(level: number, range: string) {
  if (!range) return true
  const [from, to = from] = range.split('-').map(Number)
  return level >= from && level <= to
}

function bookmarkScope(blocks: TocBlock[], doc: PmNode, name: string) {
  const from = documentBookmarks(doc).get(name)
  if (from === undefined) return undefined
  let id: string | undefined
  for (const block of blocks) {
    if (block.pos + block.node.nodeSize <= from) continue
    if (id === undefined) {
      for (const [tag] of block.xml.matchAll(/<w:bookmarkStart\b[^>]*>/g))
        if (attribute(tag, 'name') === name) id = attribute(tag, 'id')
      if (id === undefined) return { from, to: block.pos + block.node.nodeSize }
    }
    for (const [tag] of block.xml.matchAll(/<w:bookmarkEnd\b[^>]*>/g))
      if (attribute(tag, 'id') === id) return { from, to: block.pos + block.node.nodeSize }
  }
  return { from, to: doc.content.size }
}

interface Configuration {
  originals?: readonly Block[]
  styles?: Map<string, StyleInfo>
  pages?: TocPages
  label: string
}

function tocSources(
  doc: PmNode,
  blocks: TocBlock[],
  switches: ReadonlyMap<string, string>,
  styles: Configuration['styles'],
) {
  const scopeName = switches.get('b')
  const scope = scopeName
    ? bookmarkScope(blocks, doc, scopeName)
    : { from: 0, to: doc.content.size }
  if (!scope) return []
  const sources: Array<{ pos: number; level: number; text: string; chapter?: string }> = []
  const headings = new Map(collectHeadings(doc, styles).map((heading) => [heading.pos, heading]))
  const mappedStyles = new Map<string, number>()
  const styleTokens = (switches.get('t') ?? '').split(/[,;]/)
  for (let i = 0; i + 1 < styleTokens.length; i += 2) {
    const level = Number(styleTokens[i + 1])
    if (level >= 1 && level <= 9) mappedStyles.set(styleTokens[i].trim().toLowerCase(), level)
  }
  const captions = switches.get('c') ?? switches.get('a')
  const usesHeadings = !['o', 'u', 't', 'f', 'l', 'c', 'a'].some((flag) => switches.has(flag))
  const sequence = switches.get('s')
  let chapter: string | undefined
  for (const block of blocks) {
    const { node, pos, xml } = block
    const instructions = /\b(?:TC|SEQ)\s/i.test(xml)
      ? fieldInstructions(xml).filter((value) => !node.isTextblock || !/^\s*TC\s/i.test(value))
      : []
    node.descendants((child) => {
      if (child.type.name === 'docXeMark' && child.attrs.tcInstruction)
        instructions.push(child.attrs.tcInstruction)
    })
    if (sequence && instructions.some((instruction) => sequenceName(instruction) === sequence))
      chapter = node.textContent.match(/\d+/)?.[0] ?? chapter
    if (pos + node.nodeSize <= scope.from || pos >= scope.to) continue
    if (captions) {
      if (
        instructions.some(
          (instruction) => sequenceName(instruction)?.toLowerCase() === captions.toLowerCase(),
        )
      ) {
        const text = switches.has('a')
          ? node.textContent.replace(/^.*?\d+\s*/, '')
          : node.textContent
        if (text.trim()) sources.push({ pos, level: 1, text, chapter })
      }
      continue
    }
    const heading = headings.get(pos)
    const style = styles?.get(node.attrs.styleId)
    const level =
      mappedStyles.get(String(style?.name ?? '').toLowerCase()) ??
      mappedStyles.get(String(node.attrs.styleId ?? '').toLowerCase())
    if (level && node.textContent.trim())
      sources.push({ pos, level, text: node.textContent, chapter })
    else if (
      heading &&
      (usesHeadings ||
        (switches.has('o') && levelIn(heading.level, switches.get('o') ?? '')) ||
        (switches.has('u') &&
          node.attrs.outlineOnly &&
          levelIn(heading.level, switches.get('o') ?? '')))
    ) {
      sources.push({ ...heading, chapter })
    }
    for (const instruction of instructions) {
      const match = /^\s*TC\s+(?:"([^"]+)"|(\S+))/i.exec(instruction)
      if (!match || !(switches.has('f') || switches.has('l'))) continue
      const tc = switchesOf(instruction)
      if (switches.get('f') && switches.get('f') !== tc.get('f')) continue
      const level = Number(tc.get('l')) || 1
      if (levelIn(level, switches.get('l') ?? ''))
        sources.push({ pos, level, text: match[1] ?? match[2], chapter })
    }
  }
  return sources
}

function sequenceName(instruction: string) {
  const match = /^\s*SEQ\s+(?:"([^"]+)"|([^\s\\]+))/i.exec(instruction)
  return match?.[1] ?? match?.[2]
}

function allocateTocBookmarks(tr: Transaction, positions: readonly number[]): Map<number, string> {
  const anchors = new Map<number, string>()
  const bookmarks = documentBookmarks(tr.doc)
  const names = new Set(bookmarks.keys())
  let serial = 1
  for (const pos of positions) {
    if (anchors.has(pos)) continue
    const node = tr.doc.nodeAt(pos)
    if (!node?.type.spec.attrs?.hiddenBookmarks) continue
    const existing: string[] = node.attrs.hiddenBookmarks ?? []
    let name = existing.find(
      (bookmark) => /^_Toc/i.test(bookmark) && bookmarks.get(bookmark) === pos,
    )
    if (!name) {
      do name = '_TocFora' + serial++
      while (names.has(name))
      names.add(name)
      tr.setNodeAttribute(pos, 'hiddenBookmarks', [...existing, name])
    }
    anchors.set(pos, name)
  }
  return anchors
}

function tocNode(schema: Schema, attrs: Record<string, unknown>) {
  return schema.nodes.docProtected.create({ blockType: 'passthrough', ...attrs })
}

function recalculateToc(
  tr: Transaction,
  blocks: TocBlock[],
  config: Configuration,
  instruction: string,
  settings: Partial<TocSettings>,
  field?: TocField,
) {
  const switches = switchesOf(instruction)
  const sources = tocSources(tr.doc, blocks, switches, config.styles)
  if (!sources.length && !field) return []
  const positions = sources.map((source) => source.pos)
  const labels = config.pages?.(positions)
  const anchors = allocateTocBookmarks(tr, positions)
  const byLevel = new Map<number, { display: FieldDisplay; pPr?: string }>()
  for (const block of field?.blocks ?? []) {
    const display = block.node.attrs.fieldDisplay as FieldDisplay | undefined
    if (display?.kind === 'tocLine' && display.level !== undefined && !byLevel.has(display.level))
      byLevel.set(display.level, {
        display,
        pPr: /<w:pPr\b[^>]*>[\s\S]*?<\/w:pPr>/.exec(block.xml)?.[0],
      })
  }
  const entries: TocEntry[] = sources.map((source, i) => ({
    text: source.text,
    level: source.level,
    anchor: anchors.get(source.pos),
    pageNo:
      labels?.[i] && source.chapter
        ? source.chapter + (switches.get('d') ?? '-') + labels[i]
        : labels?.[i],
    suppressPage: switches.has('n') && levelIn(source.level, switches.get('n') ?? ''),
    paragraphProperties: settings.leader === undefined ? byLevel.get(source.level)?.pPr : undefined,
  }))
  if (!entries.length) entries.push({ text: config.label, level: 1, suppressPage: true })
  const xml = generateTocFieldXml(entries, {
    instruction,
    hyperlinks: switches.has('h'),
    separator: switches.get('p'),
    preserveTabs: switches.has('w'),
    preserveBreaks: switches.has('x'),
    alignPage: settings.alignPage,
    leader: settings.leader,
  })
  const lastOld = field?.blocks.at(-1)
  const firstOld = field?.blocks[0]
  const firstShell = firstOld?.original?.sdtShell
  if (firstShell && firstShell.group === undefined) {
    xml[0] = firstShell.openXml + xml[0]
    xml[xml.length - 1] += firstShell.closeXml
  }
  const pageBreak = lastOld?.xml.match(/<w:br\b[^>]*\bw:type=["']page["'][^>]*\/>/)?.[0]
  if (pageBreak)
    xml[xml.length - 1] = xml.at(-1)!.replace('</w:p>', '<w:r>' + pageBreak + '</w:r></w:p>')
  return xml.map((genXml, i) => {
    const entry = entries[i]
    const decor = byLevel.get(entry.level)?.display
    const fieldDisplay: FieldDisplay = {
      ...decor,
      kind: 'tocLine',
      left: entry.text,
      right: entry.suppressPage ? '' : String(entry.pageNo ?? ''),
      level: entry.level,
      anchor: switches.has('h') ? entry.anchor : undefined,
      pageRef: entry.suppressPage ? undefined : entry.anchor,
      pageRefHyperlink: !entry.suppressPage && !!entry.anchor && !switches.has('h'),
      suppressPage: entry.suppressPage,
      pageSeparator:
        switches.get('p') ?? (settings.alignPage === false ? ' ' : decor?.pageSeparator),
      leader: settings.leader ?? decor?.leader,
      runs: undefined,
      num: undefined,
      numRuns: undefined,
      deleted: undefined,
      markDeleted: undefined,
      layoutPageLabels: undefined,
    }
    const former =
      i === 0 ? firstOld : i === xml.length - 1 && lastOld !== firstOld ? lastOld : undefined
    const docxIndex = former?.node.attrs.docxIndex ?? null
    return tocNode(tr.doc.type.schema, { docxIndex, genXml, fieldDisplay, label: config.label })
  })
}

export function insertToc(
  tr: Transaction,
  at: number,
  config: Configuration,
  settings?: TocSettings,
): number {
  const explicit = settings ?? {
    ...defaultTocSettings,
    lastLevel: collectHeadings(tr.doc, config.styles).reduce(
      (greatest, { level }) => Math.max(greatest, level),
      3,
    ),
  }
  const nodes = recalculateToc(
    tr,
    documentBlocks(tr.doc, config.originals ?? []),
    config,
    tocInstruction(explicit),
    explicit,
  )
  if (nodes.length) tr.insert(at, nodes)
  return nodes.length
}

export function editToc(
  tr: Transaction,
  config: Configuration,
  action: TocAction,
  at?: number,
): boolean {
  const blocks = documentBlocks(tr.doc, config.originals ?? [])
  const field = tocFieldForEdit(blocks, tr.selection.from, at)
  if (!field) return false
  if (action === 'remove') {
    tr.delete(field.from, field.to)
  } else if (action === 'rebuild') {
    const nodes = recalculateToc(tr, blocks, config, field.instruction, {}, field)
    tr.replaceWith(field.from, field.to, nodes)
  } else {
    const bookmarks = documentBookmarks(tr.doc)
    const items = field.blocks.flatMap(({ node, pos }) => {
      const display = node.attrs.fieldDisplay as FieldDisplay | undefined
      if (display?.kind !== 'tocLine' || display.suppressPage) return []
      const anchor = display.pageRef ?? display.anchor
      const bookmark = anchor ? bookmarks.get(anchor) : undefined
      if (bookmark === undefined) return []
      const resolved = tr.doc.resolve(bookmark)
      return [{ pos, display, target: resolved.depth ? resolved.before(1) : bookmark }]
    })
    const labels = config.pages?.(items.map(({ target }) => target))
    for (const [i, { pos, display }] of items.entries()) {
      const right = labels?.[i]
      if (right !== undefined && display.right !== right)
        tr.setNodeAttribute(pos, 'fieldDisplay', { ...display, right })
    }
  }
  return true
}
