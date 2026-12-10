import type { SectionSettings } from '@genoffice/docx-engine'
import type { Decoration } from '@tiptap/pm/view'
import { pageMargins } from '../page-margins'
import { outerTableRows, rowSplitRulePage, rowSplitRuleStyle } from '../pagination-lines'
import type { ModelFlowSource, PreparedModelWindow } from '../pagination-model'
import type { ModelPageSettings, paginateModelDocument } from '../pagination-model-layout'
import type { BlockBox } from '../pagination-types'
import { isSkippedProtected } from '../pagination-plan'
import {
  effectiveBottomPx,
  effectiveTopPx,
  pageLeftPx,
  paperWidthPx,
  sectionPageBox,
  sectionVertical,
} from '../pagination-sections'
import {
  bodyWindowHeight,
  pinnedFloatPage,
  seamDecision,
  seamWindow,
  sliceStartsVisiblePage,
  tableRowTops,
} from '../pagination-slices'
import type { MountedModelWindow } from './model-measure-window'
import { locatePageLead } from './page-lead-anchor'
import { GAP_BAND } from './pagination-gaps'

type Publication = Awaited<ReturnType<typeof paginateModelDocument>>
interface Box {
  left: number
  top: number
  width: number
  height: number
}

/** A front/behind picture whose anchor paragraph occupies its own page paints
 * on that sheet even when its rectangle extends past the short body window. */
function isStandalonePicture(
  layout: Publication,
  pageIndex: number,
  f: Publication['floats'][number],
) {
  if (f.pinned || f.pageRelV) return false
  const cut = layout.cuts[pageIndex]
  const next = layout.cuts[pageIndex + 1]
  const block = layout.blocks[cut.lead.block]
  if (
    cut.lead.kind !== 'block' ||
    block?.sourcePos !== f.sourcePos ||
    cut.regions ||
    cut.repeatHeader
  )
    return false
  if (
    next
      ? next.lead.kind !== 'block' || next.lead.block !== cut.lead.block + 1
      : cut.lead.block + 1 !== layout.blocks.length
  )
    return false
  const node = layout.document.nodeAt(f.sourcePos)
  return (
    node?.type.name === 'docProtected' &&
    node.attrs.blockType === 'image' &&
    (node.attrs.imageWrap === 'front' || node.attrs.imageWrap === 'behind')
  )
}

export interface ModelViewportPage extends Box {
  cutIndex: number
  section: SectionSettings
}

/** Frames are in unscaled Docs canvas pixels, with paper centered on the widest section. */
export function modelViewportPages(
  layout: Publication,
  settings: ModelPageSettings,
  fallback: SectionSettings,
): ModelViewportPage[] {
  const width = paperWidthPx(settings.sections, fallback)
  const pages: ModelViewportPage[] = []
  let top = 0
  layout.cuts.forEach((cut, cutIndex) => {
    if (!sliceStartsVisiblePage(cut, layout.cuts[cutIndex - 1])) return
    const section = settings.sections[cut.section]?.settings ?? fallback
    const box = sectionPageBox(section)
    pages.push({
      cutIndex,
      section,
      left: pageLeftPx(section, width),
      top,
      width: box.width,
      height: box.height,
    })
    top += box.height + GAP_BAND
  })
  return pages
}

interface Span {
  from: number
  to: number
  through: number
  attrs: Record<string, string>
  inline: boolean
}
interface Placement {
  from: number
  to: number
  box: Box
  hidden?: boolean
  tocLeaders?: (number | null)[]
}
export interface ModelViewportBody {
  sourceStart: number
  sourceEnd: number
  clip: Box
  content: { canvas: Box; blocks: Placement[]; decorations: Span[] }
  /** A clipped presentation of the source header; this copy is not an editing target. */
  repeatedHeader?: {
    clip: Box
    content: ModelViewportBody['content']
    /** Page-specific body fragments do not change the source header's DOM. */
    copyFromBody?: true
  }
}

/** Resolve the preview's per-page cell-child rules to exact PM nodes in
 * the owning native table. Anonymous DOM in a custom NodeView has no such
 * position; the caller must retain its existing presentation. */
function tableSpans(
  window: MountedModelWindow,
  layout: Publication,
  page: number,
  block: BlockBox,
): Span[] | string {
  const table = window.view.nodeDOM(block.sourcePos! - window.sourceFrom)
  if (!(table instanceof HTMLTableElement)) return 'Split table has no native table view'
  const rows = outerTableRows(table)
  const styles = new Map<Element, string[]>()
  const add = (el: Element, style: string) => styles.set(el, [...(styles.get(el) ?? []), style])
  for (const split of layout.out.rowSplits ?? []) {
    if (Math.abs(split.blockTop - block.top) >= 0.5) continue
    for (const rule of split.rules) {
      if (rowSplitRulePage(layout.slices, rule.from) !== page) continue
      const children = rows[split.row]?.children[rule.cell]?.children
      // The preview hides all siblings after a clipped child. At the final
      // child that selector legitimately matches an empty range.
      if (children && rule.tail && rule.child === children.length) continue
      if (!children?.[rule.child]) return 'Split row has no matching cell child'
      for (let i = rule.child; i < (rule.tail ? children.length : rule.child + 1); i++)
        add(children[i], rowSplitRuleStyle(rule))
    }
  }
  // Preview keeps the collapsed border at the next row seam while hiding
  // the new row's ink from the page above it.
  const cut = layout.cuts[page]
  if (
    layout.cuts[page + 1] &&
    cut.end > block.top + 0.5 &&
    cut.end < block.top + block.height - 0.5
  ) {
    const boundary = seamDecision(tableRowTops(block), cut.end)
    if (boundary && boundary.row > 0)
      for (const child of rows[boundary.row]?.querySelectorAll(':scope > * > *') ?? [])
        add(child, 'visibility:hidden')
  }
  const spans: Span[] = []
  for (const [el, css] of styles) {
    const pos = window.view.posAtDOM(
      el.parentNode!,
      Array.prototype.indexOf.call(el.parentNode!.childNodes, el),
    )
    const node = window.view.state.doc.nodeAt(pos)
    if (!node || window.view.nodeDOM(pos) !== el) return 'Cell fragment belongs to a DOM-only child'
    const from = window.sourceFrom + pos
    const to = from + node.nodeSize
    spans.push({ from, to, through: to, inline: false, attrs: { style: css.join(';') } })
  }
  return spans
}

/** The pinned PM Decoration stores its resolved DOM attributes on its type. */
function paintSpans(window: MountedModelWindow, from: number, to: number): Span[] | string {
  const spans: Span[] = []
  let widget: string | undefined
  window.view.someProp('decorations', (provider) => {
    provider(window.view.state)?.forEachSet((set) => {
      for (const span of set.find(from, to)) {
        const local = span as Decoration & {
          inline: boolean
          type: { attrs?: Record<string, string> }
        }
        if (span.from === span.to) {
          const side = span.spec.side ?? 0
          if ((span.from > from || side >= 0) && (span.from < to || side < 0))
            widget = String(span.spec.key ?? 'unkeyed widget')
          continue
        }
        if (!local.type.attrs || span.from >= to || span.to <= from) continue
        const start = Math.max(span.from, from) + window.sourceFrom
        const end = Math.min(span.to, to) + window.sourceFrom
        spans.push({
          from: start,
          to: end,
          through: end,
          inline: local.inline,
          attrs: { ...local.type.attrs },
        })
      }
    })
  })
  if (widget) return `Page contains a widget requiring its own paint representation: ${widget}`
  spans.sort((a, b) => a.from - b.from)
  for (let i = 1; i < spans.length; i++)
    spans[i].through = Math.max(spans[i].through, spans[i - 1].through)
  return spans
}

/** At most one prepared native window for successive cuts through a table.
 * Neither the document nor a different layout publication may share it. */
export interface ModelViewportReadCache {
  window?: {
    layout: Publication
    first: number
    end: number
    mounted: MountedModelWindow
  }
}

/** Read one clipped foreground body from the prepared source revision. Full
 * source paragraphs are laid out at their measured width; clipping a page
 * through a line leaves its marks, inline atoms and surrounding context intact. */
export function readModelViewportPage(
  source: ModelFlowSource,
  layout: Publication,
  page: ModelViewportPage,
  mirrorMargins: boolean,
  cache?: ModelViewportReadCache,
): Promise<ModelViewportBody | { unavailable: string }> {
  const held = cache?.window
  const body = readViewportPageWindow(source, layout, page, mirrorMargins, cache)
  if (!cache || held?.layout !== layout) return body
  return body.then((result) => {
    if (!('unavailable' in result)) return result
    // Neighbor-sensitive browser layout can make a wider retained window
    // unusable. Retry the original, exact range before marking a page so.
    cache.window = undefined
    source.window.destroy()
    return readViewportPageWindow(source, layout, page, mirrorMargins, cache)
  })
}

/** Project a closed page while the solver still owns its natural measurement.
 * No read here may remount or destroy the borrowed view. */
export function readPreparedModelViewportPage(
  source: ModelFlowSource,
  layout: Publication,
  page: ModelViewportPage,
  mirrorMargins: boolean,
  prepared: PreparedModelWindow,
) {
  return readViewportPageWindow(source, layout, page, mirrorMargins, undefined, prepared)
}

async function readViewportPageWindow(
  source: ModelFlowSource,
  layout: Publication,
  page: ModelViewportPage,
  mirrorMargins: boolean,
  cache?: ModelViewportReadCache,
  prepared?: PreparedModelWindow,
): Promise<ModelViewportBody | { unavailable: string }> {
  source.signal.throwIfAborted()
  if (source.doc !== layout.document)
    return { unavailable: 'Layout belongs to another document revision' }
  const cut = layout.cuts[page.cutIndex]
  const next = layout.cuts[page.cutIndex + 1]
  if (!cut || cut.blank || cut.lead.kind === 'tail')
    return { unavailable: 'Page contains no editable body lead' }
  if (cut.regions || sectionVertical(page.section))
    return { unavailable: 'Page needs column-region or vertical placements' }
  if (cut.liftTop || cut.floats.length)
    return { unavailable: 'Page needs lifted or floating table paint' }
  const first = layout.blocks[cut.lead.block]
  const last = next && next.lead.kind !== 'tail' ? layout.blocks[next.lead.block] : undefined
  if (first?.sourcePos === undefined || (last && last.sourcePos === undefined))
    return { unavailable: 'Page begins or ends in a virtual note or float block' }

  const doc = source.doc
  const firstIndex = doc.resolve(first.sourcePos).index(0)
  const boundary = last ? doc.resolve(last.sourcePos!).index(0) : doc.childCount
  const endIndex = boundary + (last && next.lead.kind !== 'block' ? 1 : 0)
  if (endIndex <= firstIndex || endIndex - firstIndex > 64)
    return { unavailable: 'Page exceeds one bounded editing window' }
  const byPos = new Map(
    layout.blocks
      .slice(cut.lead.block, last ? next.lead.block + 1 : layout.blocks.length)
      .map((b) => [b.sourcePos, b]),
  )
  if (byPos.has(undefined))
    return { unavailable: 'Page needs virtual note or floating spill content' }
  let picture: Publication['floats'][number] | undefined
  for (const f of layout.floats) {
    const owner = pinnedFloatPage(layout.slices, f.anchorTop)
    if (isStandalonePicture(layout, owner, f)) {
      if (owner === page.cutIndex) {
        if (picture) return { unavailable: 'Picture page owns multiple floating objects' }
        picture = f
      }
    } else if (
      owner === page.cutIndex ||
      (!f.pinned && !f.pageRelV && f.top < cut.end && f.top + f.height > cut.start)
    )
      return { unavailable: 'Page needs positioned floating paint' }
  }
  const mTop = effectiveTopPx(page.section, cut.hf.headerPx)
  const contentH = page.height - mTop - effectiveBottomPx(page.section, cut.hf.footerPx)
  const spare = Math.max(0, contentH - (cut.end - cut.start))
  const offset =
    page.section.vAlign === 'center' ? spare / 2 : page.section.vAlign === 'bottom' ? spare : 0
  const bodyY = page.top + mTop + offset
  const sides = pageMargins(page.section, cut.pageNo, mirrorMargins)
  const left = page.left + sides.left / 15
  const seam = seamWindow(cut, next)
  const headerHeight = cut.repeatHeader?.height ?? 0
  const bodyLift = cut.repeatHeader ? 0 : seam.lift
  const openTop = page.cutIndex === 0 ? mTop : 0
  const paper = { left: page.left, top: page.top, width: page.width, height: page.height }
  const clip = picture
    ? paper
    : {
        left: page.left,
        width: page.width,
        top: bodyY + headerHeight - openTop - bodyLift,
        height:
          openTop +
          bodyLift +
          bodyWindowHeight(cut, contentH, {
            full: !next && offset <= 0.5,
            hasNotes: false,
            seamExtend: seam.extend,
          }),
      }
  let retain = false
  try {
    const mountFirst = Math.max(0, firstIndex - 1)
    const mountEnd = Math.min(doc.childCount, endIndex + 1)
    let measured = prepared
      ? {
          layout,
          ...prepared,
          end:
            prepared.first +
            (prepared.mounted.view.isDestroyed ? 0 : prepared.mounted.view.state.doc.childCount),
        }
      : cache?.window
    if (
      measured?.layout !== layout ||
      measured.first > mountFirst ||
      measured.end < mountEnd ||
      measured.mounted.view.isDestroyed
    ) {
      if (prepared) return { unavailable: 'Page needs a different measurement window' }
      const mounted = source.window.render(mountFirst, mountEnd)
      await source.prepare(mounted, layout.rowFills)
      measured = { layout, first: mountFirst, end: mountEnd, mounted }
    }
    const { mounted } = measured
    source.signal.throwIfAborted()
    const { view, sourceFrom } = mounted
    const root = view.dom.getBoundingClientRect()
    const cs = getComputedStyle(view.dom)
    const cm = (value: string) => parseFloat(value) || 0
    const naturalLeft = root.left + cm(cs.borderLeftWidth) + cm(cs.paddingLeft)
    const anchor = (lead: typeof cut.lead) => {
      const pos = layout.blocks[lead.block]?.sourcePos
      if (pos === undefined) return
      const el = view.nodeDOM(pos - sourceFrom)
      if (el instanceof HTMLElement)
        return locatePageLead(view, el, lead, 1, undefined, sourceFrom).pos
    }
    const sourceStart = anchor(cut.lead)
    const sourceEnd = next && next.lead.kind !== 'tail' ? anchor(next.lead) : doc.content.size
    if (sourceStart === undefined || sourceEnd === undefined)
      return { unavailable: 'Page cut has no mapped source anchor' }
    const blocks: Placement[] = []
    let unavailable: string | undefined
    view.state.doc.forEach((node, pos, i) => {
      if (i + measured.first < firstIndex || i + measured.first >= endIndex) return
      const from = sourceFrom + pos
      const el = view.nodeDOM(pos)
      if (!(el instanceof HTMLElement)) {
        unavailable = 'Missing mounted source block'
        return
      }
      const b = byPos.get(from)
      const rect = el.getBoundingClientRect()
      if (picture && from === picture.sourcePos) {
        const image = el.querySelector<HTMLElement>(':scope > .doc-img-wrap')
        const bounds = image?.getBoundingClientRect()
        const relativeTop = picture.top - picture.anchorTop
        // The native PM node retains the image's paint order, author size and
        // transform. Moving the body clip to the paper is sufficient when
        // the natural anchor already matches the preview's page placement.
        if (
          !image ||
          !bounds ||
          !el.matches('.doc-img-float-line') ||
          getComputedStyle(image).position !== 'absolute' ||
          Math.abs(bounds.top - rect.top - relativeTop) > 0.05 ||
          Math.abs(bounds.height - picture.height) > 0.05 ||
          bodyY - page.top + picture.top - cut.start < 0
        ) {
          unavailable = 'Picture requires a separate page-relative placement'
          return
        }
      }
      if (!b && rect.height === 0 && (!el.firstChild || isSkippedProtected(node))) {
        blocks.push({
          from,
          to: from + node.nodeSize,
          box: { left, top: bodyY, width: 0, height: 0 },
          hidden: true,
        })
        return
      }
      if (
        !b ||
        b.measureSpan ||
        b.floated ||
        b.floatTable ||
        b.floatBottom !== undefined ||
        b.pageRelVyPx !== undefined ||
        b.footnoteExtraPx ||
        b.oversizeLineH ||
        b.isEndnotes ||
        b.isFloatSpill
      ) {
        unavailable = 'Page needs a joined, floating, note or clipped block presentation'
        return
      }
      if (
        b.domHeight === undefined ||
        Math.abs(rect.height - b.domHeight) > 0.05 ||
        (b.widthPx ?? b.fixedWidthPx) === undefined ||
        Math.abs(rect.width - (b.widthPx ?? b.fixedWidthPx!)) > 0.05
      ) {
        unavailable = 'Mounted block dimensions differ from published pagination'
        return
      }
      const box = {
        left: left + (rect.left - naturalLeft),
        top: bodyY + headerHeight + b.top + (b.leadFoldPx ?? 0) - cut.start,
        width: rect.width,
        height: rect.height,
      }
      const leaders = Array.from(el.querySelectorAll<HTMLElement>('.doc-toc-tail'), (tail) => {
        const gap = parseFloat(tail.style.getPropertyValue('--doc-toc-gap'))
        return Number.isFinite(gap) ? gap : null
      })
      blocks.push({
        from,
        to: from + node.nodeSize,
        box,
        ...(leaders.some((gap) => gap !== null) ? { tocLeaders: leaders } : {}),
      })
    })
    if (unavailable || !blocks.length)
      return { unavailable: unavailable ?? 'Page contains no editable source blocks' }
    const decorations = paintSpans(
      mounted,
      blocks[0].from - sourceFrom,
      blocks[blocks.length - 1].to - sourceFrom,
    )
    if (typeof decorations === 'string') return { unavailable: decorations }
    const canvas = paper
    let repeatedHeader: ModelViewportBody['repeatedHeader']
    let sourceHeaderEnd: number | undefined
    if (cut.repeatHeader) {
      const table = blocks.find((b) => b.from === first.sourcePos)
      if (
        !table ||
        first.sourceKind !== 'table' ||
        Math.abs(first.top - cut.repeatHeader.top) > 0.5
      )
        return { unavailable: 'Repeated header belongs to another table' }
      const tableNode = doc.nodeAt(table.from)
      if (tableNode) {
        let row = 0
        let end = table.from + 1
        while (row < tableNode.childCount && first.tableRows?.[row]?.isHeader)
          end += tableNode.child(row++).nodeSize
        if (row > 0) sourceHeaderEnd = end
      }
      const top = bodyY + first.top + (first.leadFoldPx ?? 0) - cut.repeatHeader.top
      const headerLift = Math.max(0, seam.lift)
      repeatedHeader = {
        clip: {
          left: page.left,
          width: page.width,
          top: bodyY - headerLift,
          height: headerHeight + headerLift,
        },
        content: {
          canvas,
          blocks: [{ ...table, box: { ...table.box, top } }],
          decorations: decorations.filter((s) => s.from >= table.from && s.to <= table.to),
        },
      }
    }
    for (const block of blocks) {
      const record = byPos.get(block.from)
      if (record?.sourceKind !== 'table') continue
      const cellSpans = tableSpans(mounted, layout, page.cutIndex, record)
      if (typeof cellSpans === 'string') return { unavailable: cellSpans }
      const headerEnd = sourceHeaderEnd
      if (
        repeatedHeader &&
        block.from === first.sourcePos &&
        headerEnd !== undefined &&
        !cellSpans.some(({ from }) => from < headerEnd)
      )
        repeatedHeader.copyFromBody = true
      decorations.push(...cellSpans)
    }
    decorations.sort((a, b) => a.from - b.from)
    for (let i = 1; i < decorations.length; i++)
      decorations[i].through = Math.max(decorations[i].to, decorations[i - 1].through)
    // The next cut still needs the same table and its surrounding layout.
    // Keep the hidden, prepared view rather than mounting the entire table
    // again. Geometry and row continuations are still read for each page.
    if (cache && last?.sourceKind === 'table' && next && next.lead.kind !== 'block') {
      cache.window = measured
      retain = true
    }
    return {
      sourceStart,
      sourceEnd,
      clip,
      ...(repeatedHeader ? { repeatedHeader } : {}),
      content: {
        canvas,
        blocks,
        decorations,
      },
    }
  } finally {
    if (!retain && !prepared) {
      if (cache) cache.window = undefined
      source.window.destroy()
    }
  }
}
