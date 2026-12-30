// Modified for ForaOffice: source-addressed DrawingML edits in parent coordinates.
import type { DrawingGroupTranslations, TextboxDisplay } from './types'
import {
  applyImageWrap,
  patchImageParagraphXml,
  patchShapeProperties,
  xmlSegments,
  type ShapeStylePatch,
} from './generate'
import { attrsOf, childrenOf, nameOf, xmlParser, type XNode } from './xml-utils'
import { vmlGroupScale, type VmlGroupScale } from './parse-vml'

const EMU_PER_PX = 9525
const numAttr = (xml: string, key: string) =>
  Number(new RegExp(`\\b${key}="(-?[\\d.]+)"`).exec(xml)?.[1] ?? 0)
const setAttr = (tag: string, key: string, value: string | number): string => {
  const re = new RegExp(`\\b${key}="[^"]*"`)
  return re.test(tag)
    ? tag.replace(re, `${key}="${value}"`)
    : tag.replace(/\s*\/?>$/, (end) => ` ${key}="${value}"${end}`)
}

/** Only changes to source-addressed boxes; untouched shapes keep their exact bytes. */
export function patchDrawingShapes(
  xml: string,
  before: readonly TextboxDisplay[],
  after: readonly TextboxDisplay[],
): string {
  const edits: Array<{ start: number; end: number; xml: string }> = []
  const drawings = editableDrawings(xml)
  after.forEach((box, i) => {
    const old = before[i]
    const source = old?.drawingSource
    if (!source) return
    const style: ShapeStylePatch = {}
    if (box.fill !== old.fill) style.fillHex = box.fill ?? null
    if (box.borderColor !== old.borderColor) style.borderHex = box.borderColor ?? null
    if ((box.rotDeg ?? 0) !== (old.rotDeg ?? 0)) style.rotDeg = box.rotDeg ?? null
    if (box.borderWidthPx !== old.borderWidthPx) style.borderWidthPx = box.borderWidthPx ?? null
    const width = box.widthPx !== old.widthPx && box.widthPx !== undefined ? box.widthPx : undefined
    const height =
      box.heightPx !== old.heightPx && box.heightPx !== undefined ? box.heightPx : undefined
    const dx = (box.offsetXEmu ?? 0) - (old.offsetXEmu ?? 0)
    const dy = (box.offsetYEmu ?? 0) - (old.offsetYEmu ?? 0)
    if (width === undefined && height === undefined && !dx && !dy && !Object.keys(style).length)
      return
    const { drawing, shape } = locateDrawingShape(xml, drawings, old)
    let next = xml.slice(shape.start, shape.end)
    const shapeProperties = old.picture
      ? /<pic:spPr(?:\s[^>]*)?>[\s\S]*?<\/pic:spPr>/
      : /<wps:spPr(?:\s[^>]*)?>[\s\S]*?<\/wps:spPr>/
    next = next.replace(shapeProperties, (spPr) =>
      spPr.replace(/<a:xfrm\b[^>]*>[\s\S]*?<\/a:xfrm>/, (xfrm) => {
        let out = xfrm
        if (width !== undefined || height !== undefined)
          out = out.replace(/<a:ext\b[^>]*>/, (tag) => {
            let value = tag
            if (width !== undefined)
              value = setAttr(
                value,
                'cx',
                Math.max(0, Math.round((width * EMU_PER_PX) / source.scaleX)),
              )
            if (height !== undefined)
              value = setAttr(
                value,
                'cy',
                Math.max(0, Math.round((height * EMU_PER_PX) / source.scaleY)),
              )
            return value
          })
        if (source.grouped && (dx || dy))
          out = out.replace(/<a:off\b[^>]*>/, (tag) =>
            setAttr(
              setAttr(tag, 'x', Math.round(numAttr(tag, 'x') + dx / source.scaleX)),
              'y',
              Math.round(numAttr(tag, 'y') + dy / source.scaleY),
            ),
          )
        return out
      }),
    )
    if (old.picture) {
      if (style.rotDeg !== undefined)
        next = patchImageParagraphXml(next, { rotDeg: style.rotDeg ?? 0 })
    } else next = patchShapeProperties(next, style)
    if (!old.picture && height !== undefined)
      next = next.replace(/<a:spAutoFit\s*\/>|<a:spAutoFit\s*>\s*<\/a:spAutoFit>/, '<a:noAutofit/>')
    edits.push({ ...shape, xml: next })
    // An ungrouped shape owns the outer drawing extent as well.
    if (
      source.scaleX === 1 &&
      source.scaleY === 1 &&
      !xml.slice(drawing.start, drawing.end).includes('<wpg:')
    ) {
      if ((dx || dy) && old.floating) {
        const bytes = xml.slice(drawing.start, drawing.end)
        const start = bytes.indexOf('<wp:extent')
        if (start < 0) throw Error('Floating shape has no drawing placement')
        const placement = bytes.slice(0, start)
        const anchor = patchImageParagraphXml(placement, {
          ...(dx && { posOffsetX: box.offsetXEmu }),
          ...(dy && { posOffsetY: box.offsetYEmu }),
        })
        if (anchor !== placement)
          edits.push({ start: drawing.start, end: drawing.start + start, xml: anchor })
      }
      const extent = /<wp:extent\b[^>]*>/.exec(xml.slice(drawing.start, drawing.end))
      if (extent && (width !== undefined || height !== undefined)) {
        let tag = extent[0]
        if (width !== undefined) tag = setAttr(tag, 'cx', Math.round(width * EMU_PER_PX))
        if (height !== undefined) tag = setAttr(tag, 'cy', Math.round(height * EMU_PER_PX))
        edits.push({
          start: drawing.start + extent.index,
          end: drawing.start + extent.index + extent[0].length,
          xml: tag,
        })
      }
    }
    const fallback = fallbackShape(xml, source.name, drawing)
    if (fallback)
      edits.push({
        start: fallback.start,
        end: fallback.end,
        xml: patchFallback(
          xml.slice(fallback.start, fallback.end),
          fallback.scale,
          width,
          height,
          dx,
          dy,
          style,
        ),
      })
  })
  for (const edit of edits.sort((a, b) => b.start - a.start))
    xml = xml.slice(0, edit.start) + edit.xml + xml.slice(edit.end)
  return xml
}

type XmlSpan = { start: number; end: number }

function editableDrawings(xml: string): XmlSpan[] {
  const fallbacks = xmlSegments(xml, 'mc:Fallback', 0, xml.length)
  return xmlSegments(xml, 'w:drawing', 0, xml.length).filter(
    (s) => !fallbacks.some((f) => s.start > f.start && s.end < f.end),
  )
}

// The parser and writer must agree on the source occurrence, even when the
// same image part is used by several drawings or by an overlay.
export function inlineDrawingPictures(xml: string) {
  return editableDrawings(xml).filter(({ start, end }) => {
    const drawing = xml.slice(start, end)
    return (
      /<wp:inline\b/.test(drawing) &&
      /<pic:pic\b/.test(drawing) &&
      !/<(?:wpg:wgp|wps:wsp|w:txbxContent)\b/.test(drawing)
    )
  })
}

/** Move the outer anchor. Its extent, group transform and all child XML stay in place. */
export function patchDrawingGroups(
  xml: string,
  boxes: readonly TextboxDisplay[],
  moves: DrawingGroupTranslations,
): string {
  const drawings = editableDrawings(xml)
  const edits = new Map<XmlSpan, string>()
  for (const [key, move] of Object.entries(moves)) {
    const index = Number(key)
    if (!move.dxEmu && !move.dyEmu) continue
    const drawing = drawings[index]
    const group = boxes.find(
      (b) => b.drawingSource?.group && b.drawingSource.drawingIndex === index,
    )?.drawingSource?.group
    if (!drawing || !group) throw new Error('Drawing group edit target is missing')

    const original = xml.slice(drawing.start, drawing.end)
    const graphic = original.search(/<a:graphic[\s>]/)
    if (graphic < 0) throw new Error('Drawing group graphic is missing')
    const placement = original.slice(0, graphic)
    const contents = original.slice(graphic)
    if (group.inline) {
      const ids = /<wp:inline\b[^>]*>/
        .exec(placement)?.[0]
        ?.match(/\s+wp14:(?:anchorId|editId)\s*=\s*(?:"[^"]*"|'[^']*')/g)
      const anchor = applyImageWrap(placement, 'topBottom', {
        x: move.dxEmu,
        y: move.dyEmu,
      }).replace(/<wp:anchor\b[^>]*>/, (tag) => tag.slice(0, -1) + (ids?.join('') ?? '') + '>')
      edits.set(
        drawing,
        anchor + contents.replace(/<\/wp:inline>(?=\s*<\/w:drawing>)/, '</wp:anchor>'),
      )
    } else {
      const offset = (axis: 'H' | 'V') => {
        const position = new RegExp(
          `<wp:position${axis}\\b[^>]*>([\\s\\S]*?)<\\/wp:position${axis}>`,
        ).exec(placement)
        const value = /<wp:posOffset>(-?\d+)<\/wp:posOffset>/.exec(position?.[1] ?? '')?.[1]
        return value === undefined ? undefined : Number(value)
      }
      const x = offset('H')
      const y = offset('V')
      const anchor = patchImageParagraphXml(placement, {
        ...(move.dxEmu
          ? {
              posOffsetX: (x ?? group.originXEmu) + move.dxEmu,
              ...(x === undefined ? { posRelH: 'column' } : {}),
            }
          : {}),
        ...(move.dyEmu
          ? {
              posOffsetY: (y ?? group.originYEmu) + move.dyEmu,
              ...(y === undefined ? { posRelV: 'paragraph' } : {}),
            }
          : {}),
      })
      edits.set(drawing, anchor + contents)
    }

    const fallback = drawingFallbackGroup(xml, drawing)
    if (fallback) {
      let legacy = patchFallback(
        xml.slice(fallback.start, fallback.end),
        null,
        undefined,
        undefined,
        move.dxEmu,
        move.dyEmu,
        {},
      )
      if (group.inline) {
        legacy = legacy
          .replace(/^<v:group\b[^>]*>/, (tag) => {
            const style = (/\bstyle="([^"]*)"/.exec(tag)?.[1] ?? '').replace(
              /(?:^|;)(?:position|mso-position-horizontal-relative|mso-position-vertical-relative):[^;]*/g,
              '',
            )
            return setAttr(
              tag,
              'style',
              style.replace(/^;/, '') +
                ';position:absolute;mso-position-horizontal-relative:text;mso-position-vertical-relative:text',
            )
          })
          .replace(
            /<\/v:group>$/,
            '<w10:wrap type="topAndBottom" xmlns:w10="urn:schemas-microsoft-com:office:word"/></v:group>',
          )
      }
      edits.set(fallback, legacy)
    }
  }
  for (const [span, replacement] of [...edits].sort(([a], [b]) => b.start - a.start))
    xml = xml.slice(0, span.start) + replacement + xml.slice(span.end)
  return xml
}

function drawingFallbackGroup(xml: string, drawing: XmlSpan): XmlSpan | undefined {
  const alternative = xmlSegments(xml, 'mc:AlternateContent', 0, xml.length).find(
    (span) => span.start < drawing.start && span.end > drawing.end,
  )
  if (!alternative) return
  const choice = xmlSegments(xml, 'mc:Choice', alternative.start, alternative.end).find(
    (span) => span.start < drawing.start && span.end > drawing.end,
  )
  const fallback = xmlSegments(xml, 'mc:Fallback', alternative.start, alternative.end)[0]
  if (!choice || !fallback) return
  const sources = xmlSegments(xml, 'w:drawing', choice.start, choice.end).filter((span) =>
    xml.slice(span.start, span.end).includes('<wpg:wgp'),
  )
  const groups = xmlSegments(xml, 'v:group', fallback.start, fallback.end)
  if (sources.length !== groups.length) return
  return groups[sources.findIndex((span) => span.start === drawing.start)]
}

function fallbackShape(
  xml: string,
  name: string | undefined,
  drawing: { start: number; end: number },
): { start: number; end: number; scale: VmlGroupScale | null } | null {
  if (!name || !xml.includes('<mc:Fallback')) return null
  const alternative = xmlSegments(xml, 'mc:AlternateContent', 0, xml.length).find(
    (s) => s.start < drawing.start && s.end > drawing.end,
  )
  if (!alternative) return null
  let scale: VmlGroupScale | null = null
  let found = false
  const walk = (nodes: XNode[], parent: VmlGroupScale | null) => {
    for (const node of nodes) {
      const kind = nameOf(node)
      const current = kind === 'v:group' ? vmlGroupScale(node, parent) : parent
      if (
        attrsOf(node)['id'] === name &&
        ['v:shape', 'v:line', 'v:rect', 'v:oval', 'v:roundrect'].includes(kind ?? '')
      ) {
        scale = current
        found = true
        return
      }
      walk(childrenOf(node), current)
      if (found) return
    }
  }
  for (const fallback of xmlSegments(xml, 'mc:Fallback', alternative.start, alternative.end)) {
    walk(xmlParser.parse(xml.slice(fallback.start, fallback.end)) as XNode[], null)
    if (!found) continue
    for (const kind of ['v:shape', 'v:line', 'v:rect', 'v:oval', 'v:roundrect']) {
      const seg = xmlSegments(xml, kind, fallback.start, fallback.end).find(
        (s) =>
          /\bid="([^"]+)"/.exec(xml.slice(s.start, xml.indexOf('>', s.start) + 1))?.[1] === name,
      )
      if (seg) return { ...seg, scale }
    }
  }
  return null
}

function patchFallback(
  xml: string,
  scale: VmlGroupScale | null,
  width: number | undefined,
  height: number | undefined,
  dx: number,
  dy: number,
  patch: ShapeStylePatch,
): string {
  return xml.replace(/^<v:[^>]+>/, (open) => {
    let tag = open
    const sx = scale?.sx ?? 96 / 72
    const sy = scale?.sy ?? 96 / 72
    const style = /\bstyle="([^"]*)"/.exec(tag)?.[1] ?? ''
    let next = style
    const prop = (key: string, value: number) => {
      const text = `${Math.round(value * 1000) / 1000}${scale ? '' : 'pt'}`
      const re = new RegExp(`(^|;)${key}:[^;]*`)
      next = re.test(next) ? next.replace(re, `$1${key}:${text}`) : `${next};${key}:${text}`
    }
    if (tag.startsWith('<v:line')) {
      const from = /\bfrom="(-?[\d.]+),(-?[\d.]+)"/.exec(tag)
      const to = /\bto="(-?[\d.]+),(-?[\d.]+)"/.exec(tag)
      if (from && to) {
        const x = Number(from[1]) + dx / EMU_PER_PX / sx
        const y = Number(from[2]) + dy / EMU_PER_PX / sy
        const ex =
          width === undefined
            ? Number(to[1]) - Number(from[1])
            : ((Number(to[1]) < Number(from[1]) ? -1 : 1) * width) / sx
        const ey =
          height === undefined
            ? Number(to[2]) - Number(from[2])
            : ((Number(to[2]) < Number(from[2]) ? -1 : 1) * height) / sy
        tag = setAttr(setAttr(tag, 'from', `${x},${y}`), 'to', `${x + ex},${y + ey}`)
      }
    } else {
      if (width !== undefined) prop('width', width / sx)
      if (height !== undefined) prop('height', height / sy)
      for (const [key, delta, unit] of [
        [scale ? 'left' : 'margin-left', dx, sx],
        [scale ? 'top' : 'margin-top', dy, sy],
      ] as const) {
        if (delta)
          prop(
            key,
            Number(new RegExp(`(?:^|;)${key}:(-?[\\d.]+)`).exec(style)?.[1] ?? 0) +
              delta / EMU_PER_PX / unit,
          )
      }
    }
    if (patch.rotDeg !== undefined) {
      next = next.replace(/(?:^|;)rotation:[^;]*/g, '')
      if (patch.rotDeg) next += `;rotation:${patch.rotDeg}`
    }
    if (next !== style) tag = setAttr(tag, 'style', next)
    if (patch.fillHex !== undefined)
      tag = setAttr(
        setAttr(tag, 'filled', patch.fillHex ? 't' : 'f'),
        'fillcolor',
        `#${patch.fillHex ?? 'FFFFFF'}`,
      )
    if (patch.borderHex !== undefined)
      tag = setAttr(
        setAttr(tag, 'stroked', patch.borderHex ? 't' : 'f'),
        'strokecolor',
        `#${patch.borderHex ?? '000000'}`,
      )
    if (patch.borderWidthPx !== undefined)
      tag = setAttr(tag, 'strokeweight', `${((patch.borderWidthPx ?? 1) * 72) / 96}pt`)
    return tag
  })
}

function locateDrawingShape(xml: string, drawings: XmlSpan[], old: TextboxDisplay) {
  const source = old.drawingSource
  if (!source) throw new Error('Missing drawing identity')
  const drawing = drawings[source.drawingIndex]
  if (!drawing) throw new Error('Drawing edit target is missing')
  const shapeTag = old.picture ? 'pic:pic' : 'wps:wsp'
  const shapes = xmlSegments(xml, shapeTag, drawing.start, drawing.end)
  const idPattern = old.picture
    ? /<pic:cNvPr\b[^>]*\bid="([^"]+)"/
    : /<wps:cNvPr\b[^>]*\bid="([^"]+)"/
  const shape = old.shapeId
    ? shapes.find((s) => idPattern.exec(xml.slice(s.start, s.end))?.[1] === old.shapeId)
    : shapes[source.shapeIndex]
  if (!shape) throw new Error('Drawing child edit target is missing')

  return { drawing, shape }
}

/** Remove the addressed DrawingML occurrences after all ordinal-based patches.
 * A group member owns only its shape. A detached anchor also owns its VML twin. */
export function removeDrawingShapes(
  xml: string,
  boxes: readonly TextboxDisplay[],
  removed: readonly number[],
) {
  if (!removed.length) return xml
  const drawings = editableDrawings(xml)
  const edits: XmlSpan[] = []
  const targets = new Set(removed)
  for (const index of targets) {
    const old = boxes[index]
    const source = old?.drawingSource
    if (!source) throw new Error('Missing drawing deletion source')
    const { drawing, shape } = locateDrawingShape(xml, drawings, old)
    const alternative = xmlSegments(xml, 'mc:AlternateContent', 0, xml.length).find(
      (a) => a.start < drawing.start && a.end > drawing.end,
    )
    const grouped = source.grouped
    const children = grouped
      ? [
          ...xmlSegments(xml, 'wps:wsp', drawing.start, drawing.end),
          ...xmlSegments(xml, 'pic:pic', drawing.start, drawing.end),
        ]
      : []
    const deletingWhole =
      !grouped ||
      (children.length ===
        boxes.filter(
          (b, i) => targets.has(i) && b.drawingSource?.drawingIndex === source.drawingIndex,
        ).length &&
        !/<(?:wpg:grpSp|wpc:wpc|a:graphicFrame)\b/.test(xml.slice(drawing.start, drawing.end)))
    if (deletingWhole) {
      if (
        alternative &&
        drawings.filter((d) => d.start > alternative.start && d.end < alternative.end).length !== 1
      )
        throw Error('Cannot split a multi-object AlternateContent branch safely')
      edits.push(alternative ?? drawing)
    } else {
      edits.push(shape)
      const twin = fallbackShape(xml, source.name, drawing)
      if (twin) edits.push(twin)
    }
  }
  const unique = new Map(edits.map((e) => [e.start, e]))
  for (const { start, end } of [...unique.values()].sort((a, b) => b.start - a.start))
    xml = xml.slice(0, start) + xml.slice(end)
  return xml
}

/** XML ordinals in a cell count its own paragraphs only. Textbox stories
 * and nested tables each have separate coordinates. */
export function patchCellDrawings(
  xml: string,
  patch: (paragraph: string, row: number, cell: number, para: number) => string,
) {
  const changes: (XmlSpan & { xml: string })[] = []
  xmlSegments(xml, 'w:tr', 0, xml.length).forEach((tr, row) => {
    xmlSegments(xml, 'w:tc', tr.start, tr.end).forEach((tc, cell) => {
      const nested = xmlSegments(xml, 'w:tbl', tc.start, tc.end)
      const paras = xmlSegments(xml, 'w:p', tc.start, tc.end).filter(
        (s) => !nested.some((t) => s.start > t.start && s.end < t.end),
      )
      paras.forEach((p, para) => {
        const before = xml.slice(p.start, p.end)
        const next = patch(before, row, cell, para)
        if (next !== before) changes.push({ ...p, xml: next })
      })
    })
  })
  for (const { start, end, xml: next } of changes.reverse())
    xml = xml.slice(0, start) + next + xml.slice(end)
  return xml
}

/** Keep native drawing children without duplicating the paragraph's text
 * or inline pictures when table geometry requires new row and cell wrappers. */
export function anchoredDrawingRuns(xml: string) {
  return xmlSegments(xml, 'w:r', 0, xml.length)
    .map(({ start, end }) => {
      const payload = xml.slice(start, end)
      if (!/<wp:anchor\b/.test(payload)) return ''
      const alternatives = xmlSegments(payload, 'mc:AlternateContent', 0, payload.length)
      const drawings = editableDrawings(payload).filter((d) =>
        /<wp:anchor\b/.test(payload.slice(d.start, d.end)),
      )
      const fragments = drawings.map(
        (d) => alternatives.find((a) => a.start < d.start && a.end > d.end) ?? d,
      )
      const slots = new Map(fragments.map((item) => [item.start, item]))
      if (!slots.size) return ''
      const props = /<w:rPr(?:\s[^>]*)?>[\s\S]*?<\/w:rPr>/.exec(payload)?.[0] ?? ''
      return (
        '<w:r>' +
        props +
        [...slots.values()].map((i) => payload.slice(i.start, i.end)).join('') +
        '</w:r>'
      )
    })
    .join('')
}

/** A moved occurrence retains just its own native payload. A clipboard move
 * within the same document part keeps the existing media relationships. */
export const MOVED_DRAWING_ID = 'genoffice-moved-drawing'
export function drawingRunAt(xml: string, ordinal: number, x: number, y: number) {
  const span = editableDrawings(xml)[ordinal]
  if (!span) throw Error('Missing transferred drawing')
  const branch = xmlSegments(xml, 'mc:AlternateContent', 0, xml.length).find(
    (a) => a.start < span.start && a.end > span.end,
  )
  if (branch && editableDrawings(xml.slice(branch.start, branch.end)).length !== 1)
    throw Error('Ambiguous drawing alternative')
  const run = xmlSegments(xml, 'w:r', 0, xml.length).find(
    (r) => r.start < span.start && r.end > span.end,
  )
  if (!run) throw Error('Missing native drawing run')
  const anchor = xml.slice(span.start, span.end)
  const placement = (axis: 'H' | 'V', relative: string, n: number) =>
    '<wp:position' +
    axis +
    ' relativeFrom="' +
    relative +
    '"><wp:posOffset>' +
    Math.round(n) +
    '</wp:posOffset></wp:position' +
    axis +
    '>'
  // wp:inline groups must acquire a paragraph anchor before moving into a cell.
  const floating = anchor.includes('<wp:inline')
    ? applyImageWrap(anchor, 'front', { x, y })
    : anchor
  const positioned = floating
    .replace(/<wp:docPr\b[^>]*>/, (tag) => setAttr(tag, 'id', MOVED_DRAWING_ID))
    .replace(/<wp:positionH\b[^>]*>[\s\S]*?<\/wp:positionH>/, placement('H', 'column', x))
    .replace(/<wp:positionV\b[^>]*>[\s\S]*?<\/wp:positionV>/, placement('V', 'paragraph', y))
    .replace(/<wp:anchor\b[^>]*>/, (tag) =>
      setAttr(tag, 'layoutInCell', 1).replace(/\s+wp14:(?:anchorId|editId)="[^"]*"/g, ''),
    )
  const occurrence = branch
    ? xml.slice(branch.start, span.start) + positioned + xml.slice(span.end, branch.end)
    : positioned
  const head = xml.slice(run.start, xml.indexOf('>', run.start) + 1)
  return head + occurrence + '</w:r>'
}

/** Anchor runs belong after the paragraph properties, outside any textbox stories. */
export function attachDrawingRuns(xml: string, runs: string) {
  if (!runs) return xml
  const para = xmlSegments(xml, 'w:p', 0, xml.length)[0]
  if (!para) throw Error('Missing target paragraph for native drawing')
  const content = xml.slice(para.start, para.end)
  const anchor = content.endsWith('/>')
    ? content.slice(0, -2) + '>' + runs + '</w:p>'
    : content.slice(0, -6) + runs + '</w:p>'
  return xml.slice(0, para.start) + anchor + xml.slice(para.end)
}
