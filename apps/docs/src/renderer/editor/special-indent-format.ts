import type { Editor } from '@tiptap/core'
import type { Node } from '@tiptap/pm/model'
import {
  resolveCtxOf,
  resolveSpecialIndent,
  type DirectSpecialIndent,
  type ResolveCtx,
} from '@genoffice/docx-engine'
import type { DocsSpecialIndent } from '../../shared/document-query'
import type { SpecialIndentSpec } from '../../shared/op-contracts'
import { paragraphIndentCharUnits } from './text-style-resolve'
import { specialIndentAttrs } from '../components/paragraph-special-indent'

interface SpecialIndentOrigin {
  twips: number | null
  chars: number | null
  direct: DirectSpecialIndent
  gridTwips: number
  hadCharacters: boolean
}

export function paragraphFormatContext(
  editor: Editor,
  theme?: Pick<ResolveCtx, 'themeFonts' | 'themeColors'>,
): ResolveCtx {
  const numbering = editor.storage.listNumbering
  return resolveCtxOf({
    styles: numbering?.styles ?? new Map(),
    docDefaults: numbering?.docDefaults,
    numbering: numbering?.defs ?? new Map(),
    ...(theme && { themeFonts: theme.themeFonts, themeColors: theme.themeColors }),
  })
}

function directSpecialIndent(node: Node): DirectSpecialIndent {
  if (node.attrs.specialIndentMode === 'inherit') return {}
  const origin = node.attrs.specialIndentOrigin as SpecialIndentOrigin | null
  const { indentFirstLine, indentFirstLineChars } = node.attrs
  if (
    !node.attrs.specialIndentMode &&
    origin &&
    origin.twips === indentFirstLine &&
    origin.chars === indentFirstLineChars
  )
    return origin.direct
  return {
    twips: indentFirstLine ?? undefined,
    firstLineChars: indentFirstLineChars ?? undefined,
  }
}

function resolveIndent(node: Node, context: ResolveCtx, direct: DirectSpecialIndent) {
  return resolveSpecialIndent(
    direct,
    context,
    node.attrs.styleId ?? undefined,
    node.attrs.numId == null
      ? undefined
      : { numId: String(node.attrs.numId), ilvl: Number(node.attrs.ilvl) || 0 },
    paragraphIndentCharUnits(
      node,
      context.styles,
      context.docDefaults,
      node.attrs.specialIndentOrigin?.gridTwips,
    ),
  )
}

export function specialIndentForParagraph(node: Node, context: ResolveCtx): DocsSpecialIndent {
  const direct = directSpecialIndent(node)
  const { indent, source } = resolveIndent(node, context, direct)
  const authored = {
    ...(direct.twips !== undefined && { firstLineTwips: direct.twips }),
    ...(direct.firstLineChars !== undefined && { firstLineChars: direct.firstLineChars / 100 }),
    ...(direct.hangingChars !== undefined && { hangingChars: direct.hangingChars / 100 }),
  }
  const chars = indent.chars?.hanging ?? indent.chars?.firstLine
  const twips = indent.firstLine
  const effectiveSource =
    chars || (twips === 0 && source.indentSpecialChars === 'direct')
      ? source.indentSpecialChars
      : source.indentFirstLine
  return {
    direct: Object.keys(authored).length ? authored : null,
    effective:
      twips !== 0 || chars
        ? {
            kind: chars
              ? indent.chars?.hanging
                ? 'hanging'
                : 'firstLine'
              : twips < 0
                ? 'hanging'
                : 'firstLine',
            unit: chars ? 'characters' : 'twips',
            value: chars ? chars / 100 : Math.abs(twips),
            twips,
            source: effectiveSource,
          }
        : { kind: 'none', twips, source: effectiveSource },
  }
}

export function paragraphSpecialIndentPatch(
  node: Node,
  context: ResolveCtx,
  input: SpecialIndentSpec | number | null,
): Record<string, unknown> {
  const current = directSpecialIndent(node)
  const spec = typeof input === 'object' ? input : null
  if (spec?.kind === 'firstLine' && spec.unit === 'characters') {
    const chars = Math.round(spec.value * 100)
    if (current.firstLineChars === chars && !current.hangingChars) return {}
    const units = paragraphIndentCharUnits(
      node,
      context.styles,
      context.docDefaults,
      node.attrs.specialIndentOrigin?.gridTwips,
    )
    return {
      ...specialIndentAttrs({ special: 'firstLine', by: chars, unit: 'chars' }, units.run),
      specialIndentMode: 'direct',
    }
  }

  const inherited = resolveIndent(node, context, {}).indent
  const inheritedChars = inherited.chars?.hanging || inherited.chars?.firstLine
  const cancelsCharacters = !!(inheritedChars || node.attrs.specialIndentOrigin?.hadCharacters)
  if (spec?.kind === 'inherit' || (input === null && !cancelsCharacters)) {
    if (Object.values(current).every((value) => value === undefined)) return {}
    return {
      specialIndentMode: 'inherit',
      indentFirstLine: inherited.firstLine || null,
      indentFirstLineChars: inherited.chars?.firstLine ?? null,
    }
  }

  const twips =
    typeof input === 'number'
      ? Math.round(input)
      : spec?.kind === 'hanging'
        ? -spec.value
        : spec?.kind === 'firstLine'
          ? spec.value
          : input === null
            ? null
            : 0
  if (
    (current.twips ?? null) === twips &&
    !current.firstLineChars &&
    !current.hangingChars &&
    (!cancelsCharacters || current.firstLineChars === 0 || current.hangingChars === 0)
  )
    return {}
  return {
    indentFirstLine: twips,
    indentFirstLineChars: cancelsCharacters ? 0 : null,
    specialIndentMode: 'direct',
  }
}
