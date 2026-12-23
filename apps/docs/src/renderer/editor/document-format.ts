import {
  generateParagraphXml,
  mergeRPrModel,
  resolveParagraphPropsXml,
  resolveRunPropsXml,
  type EffectivePPr,
  type PropSource,
  type ResolveCtx,
  type TableCond,
  type TableLook,
} from '@genoffice/docx-engine'
import type { Node } from '@tiptap/pm/model'
import { TableMap } from '@tiptap/pm/tables'
import type { DocsFormatValue } from '../../shared/document-query'
import { PARAGRAPH_FLAGS } from '../../shared/op-contracts'
import { inlineToRuns, pmNodeToGeneratedBlock } from './convert'
import { paragraphIndentCharUnits } from './text-style-resolve'
import { effectiveBidi } from './direction'

export const PARAGRAPH_TYPES = new Set(['docParagraph', 'docHeading', 'docListItem'])

export function paragraphContextAt(doc: Node, pos: number, context: ResolveCtx): ResolveCtx {
  const position = doc.resolve(pos)
  let cellDepth = 0
  for (let depth = position.depth; depth > 0; depth--) {
    const node = position.node(depth)
    if (node.type.name === 'docTableCell' || node.type.name === 'docTableHeader') cellDepth = depth
    if (cellDepth && (node.type.name === 'docTable' || node.type.name === 'docNestedTable')) {
      const map = TableMap.get(node)
      const rect = map.findCell(position.before(cellDepth) - position.start(depth))
      const look = node.attrs.tblLook as TableLook | null
      const cond: TableCond[] = []
      if ((look?.firstColumn ?? true) && rect.left === 0) cond.push('firstCol')
      if (look?.lastColumn && rect.right === map.width) cond.push('lastCol')
      if ((look?.firstRow ?? true) && rect.top === 0) cond.push('firstRow')
      if (look?.lastRow && rect.bottom === map.height) cond.push('lastRow')
      return { ...context, table: { styleId: node.attrs.tblStyleId ?? undefined, cond } }
    }
  }
  return context
}

const value = <T>(
  direct: T | null | undefined,
  effective: T | null | undefined,
  source: PropSource = 'builtin',
): DocsFormatValue<T> => ({
  direct: direct ?? null,
  effective: effective ?? null,
  source,
})

export function liveParagraphProperties(node: Node, context: ResolveCtx) {
  const block = pmNodeToGeneratedBlock({ type: node.type.name, attrs: node.attrs })
  const xml = generateParagraphXml(block, {
    headingStyleIds: new Map(
      [...context.styles.values()].flatMap(({ headingLevel, styleId }) =>
        headingLevel ? [[headingLevel, styleId]] : [],
      ),
    ),
    allocateHyperlinkRel: () => '',
  })
  return resolveParagraphPropsXml(xml, context, {
    charUnits: paragraphIndentCharUnits(
      node,
      context.styles,
      context.docDefaults,
      node.attrs.specialIndentOrigin?.gridTwips,
    ),
  })
}

export function paragraphFormatOf(
  node: Node,
  effective: EffectivePPr,
): Record<string, DocsFormatValue> {
  const a = node.attrs
  const format = pmNodeToGeneratedBlock({ type: node.type.name, attrs: a }).format
  const raw = effective.spacing.line
  const lineHeight =
    raw?.rule === 'auto'
      ? { rule: raw.rule, multiple: raw.raw / 240 }
      : raw
        ? { rule: raw.rule, twips: raw.raw }
        : { rule: 'auto', multiple: 1 }
  const field = (direct: unknown, current: unknown, key: string) =>
    value(direct, current, effective.source[key])

  return {
    styleId: value(a.styleId, effective.styleId, a.styleId ? 'direct' : 'builtin'),
    align: field(a.align, effective.align ?? (effective.bidi ? 'right' : 'left'), 'align'),
    indentLeft: field(a.indentLeft, effective.indent.left, 'indentLeft'),
    indentRight: field(a.indentRight, effective.indent.right, 'indentRight'),
    lineHeight: field(effective.source.line === 'direct' ? lineHeight : null, lineHeight, 'line'),
    spaceBefore: field(a.spaceBefore, effective.spacing.before, 'spaceBefore'),
    spaceAfter: field(a.spaceAfter, effective.spacing.after, 'spaceAfter'),
    ...Object.fromEntries(
      PARAGRAPH_FLAGS.map((key) => [
        key,
        field(
          key === 'pageBreakBefore' ? format?.pageBreakBefore : a[key],
          key === 'spaceBeforeAuto'
            ? effective.spacing.beforeAuto
            : key === 'spaceAfterAuto'
              ? effective.spacing.afterAuto
              : effective[key],
          key,
        ),
      ]),
    ),
    shadingFill: field(a.shadingFill, effective.shading, 'shading'),
    borders: field(a.borders, effective.borders, 'borders'),
    tabs: field(
      format?.tabStops?.filter((stop) => !stop.inherited && !stop.rel) ?? null,
      effective.tabStops,
      'tabStops',
    ),
    outlineLevel: value(
      a.outlineOnly ? a.level : null,
      a.level ?? 0,
      a.outlineOnly ? 'direct' : a.level ? 'paraStyle' : 'builtin',
    ),
    direction: field(
      format?.bidi === undefined ? null : format.bidi ? 'rtl' : 'ltr',
      effectiveBidi(a) ? 'rtl' : 'ltr',
      'bidi',
    ),
    dropCap: value(
      format?.dropCap?.type,
      format?.dropCap?.type,
      format?.dropCap ? 'direct' : 'builtin',
    ),
  }
}

export function characterFormatOf(
  node: Node,
  paragraph: EffectivePPr,
  context: ResolveCtx,
): Record<string, DocsFormatValue> {
  const [run] = inlineToRuns([node.toJSON()])
  if (!run) return {}
  const effective = resolveRunPropsXml(
    mergeRPrModel(run.rawRPr ?? '', run, !!run.link),
    paragraph,
    context,
  )
  const field = (direct: unknown, current: unknown, key: string) =>
    value(direct, current, effective.source[key])
  const direct = <T>(own: T | undefined, fallback: T | null = null) =>
    value(own, own ?? fallback, own == null ? 'builtin' : 'direct')
  return {
    styleId: direct(run.styleId),
    fontLatin: field(run.fontAscii, effective.fonts.ascii, 'ascii'),
    fontEastAsia: field(run.eastAsiaFont, effective.fonts.eastAsia, 'eastAsia'),
    fontSize: field(
      run.sizeHalfPoints ? run.sizeHalfPoints / 2 : null,
      effective.sizeHalfPoints / 2,
      'sizeHalfPoints',
    ),
    color: field(run.color, effective.color, 'color'),
    bold: field(run.bold, effective.bold, 'bold'),
    italic: field(run.italic, effective.italic, 'italic'),
    underline: field(run.underline, effective.underline, 'underline'),
    strike: field(run.strike, effective.strike, 'strike'),
    doubleStrike: direct(run.dstrike, false),
    caps: field(run.caps, effective.caps, 'caps'),
    hidden: field(run.vanishOwn, effective.vanish, 'vanish'),
    baseline: field(run.vertAlign, effective.vertAlign ?? 'none', 'vertAlign'),
    highlight: direct(run.highlight),
    scalePercent: direct(run.charScalePct, 100),
    spacingTwips: field(run.charSpacingTwips, effective.charSpacingTwips, 'charSpacingTwips'),
    positionHalfPoints: direct(run.positionHalfPoints, 0),
    kerningHalfPoints: field(run.kernHalfPoints, effective.kernHalfPoints, 'kernHalfPoints'),
    link: direct(run.link?.href),
  }
}
