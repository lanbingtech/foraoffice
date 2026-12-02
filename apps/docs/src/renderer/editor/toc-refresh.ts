import type { Node as PmNode } from '@tiptap/pm/model'
import type { Transaction } from '@tiptap/pm/state'
import type { Block } from '@genoffice/docx-engine'
import type { EditorView } from '@tiptap/pm/view'

import { measureTocLeader } from './decoration-extensions'
import { pageOfY } from '../pagination-slices'
import { collectHeadings, type HeadingRef, type HeadingStyles } from './headings'

/**
 * Backfill tocLine fieldDisplay pages from freshly measured heading pages.
 *
 * `displays` is aligned with `headings` (document order): one formatted page
 * string per heading, or undefined when the heading was not measured
 * (unmeasured entries keep their tocLine untouched instead of shifting later
 * pages up). The caller formats via the owning section's pgNumType, so
 * Roman/letter/dashed numbers survive the refresh. Duplicate titles keep
 * their own entries — the Nth tocLine with a title takes the Nth same-titled
 * heading's page (extras reuse the last one, matching a stale TOC with more
 * lines than headings).
 *
 * Returns true when `tr` gained at least one node update.
 */
export function applyTocPageDisplays(
  doc: PmNode,
  tr: Transaction,
  headings: HeadingRef[],
  displays: Array<string | undefined>,
): boolean {
  return visitTocPageDisplays(doc, headings, displays, (pos, right) => {
    const attrs = doc.nodeAt(pos)!.attrs
    if (attrs.fieldDisplay.right === right) return false
    tr.setNodeMarkup(pos, undefined, { ...attrs, fieldDisplay: { ...attrs.fieldDisplay, right } })
    return true
  })
}

function visitTocPageDisplays(
  doc: PmNode,
  headings: HeadingRef[],
  displays: Array<string | undefined>,
  update: (pos: number, right: string) => boolean,
): boolean {
  const pagesOfTitle = new Map<string, Array<string | undefined>>()
  headings.forEach((h, i) => {
    const key = h.text.trim()
    const list = pagesOfTitle.get(key)
    if (list) list.push(displays[i])
    else pagesOfTitle.set(key, [displays[i]])
  })
  if (pagesOfTitle.size === 0) return false
  let changed = false
  const seen = new Map<string, number>()
  doc.forEach((node, offset) => {
    if (node.type.name !== 'docProtected') return
    const field = node.attrs.fieldDisplay as {
      kind?: string
      left?: string
      right?: string
    } | null
    if (field?.kind !== 'tocLine') return
    const key = (field.left ?? '').trim()
    const list = pagesOfTitle.get(key)
    if (!list) return
    const nth = seen.get(key) ?? 0
    seen.set(key, nth + 1)
    const right = list[Math.min(nth, list.length - 1)]
    if (right !== undefined && update(offset, right)) changed = true
  })
  return changed
}

type TocBlock = Pick<Block, 'docxIndex' | 'bookmarks' | 'hiddenBookmarks'>
export interface TocGeometry {
  blocks: ReadonlyArray<{ top: number; docxIndex?: number; sourcePos?: number }>
  cuts: ReadonlyArray<{ start: number; display: string }>
}

function writePage(page: Element, right: string): boolean {
  if (page.textContent === right) return false
  page.textContent = right
  return true
}

export function backfillTocAnchors(
  lines: Iterable<HTMLElement>,
  source: readonly TocBlock[],
  { blocks, cuts }: TocGeometry,
  dirty: boolean,
  assign = writePage,
) {
  if (!cuts.length) return
  const anchors = new Map<string, number>()
  for (const b of source) {
    if (b.docxIndex == null) continue
    for (const name of b.bookmarks ?? []) anchors.set(name, b.docxIndex)
    for (const name of b.hiddenBookmarks ?? []) anchors.set(name, b.docxIndex)
  }
  const tops = new Map(blocks.map((b) => [b.docxIndex, b.top]))
  backfillTocPageDom(
    lines,
    (name) => {
      const idx = anchors.get(name)
      const top = idx === undefined ? undefined : tops.get(idx)
      return top === undefined ? undefined : cuts[pageOfY(cuts, top)]?.display
    },
    dirty,
    assign,
  )
}

/** Populate field results on the frozen output view without changing the editable document. */
export function refreshOutputToc(
  view: EditorView,
  geometry: TocGeometry,
  source: readonly TocBlock[],
  styles: HeadingStyles | undefined,
  dirty: boolean,
  checkReflow = false,
) {
  const changes = new Map<Element, string>()
  const assign = (page: Element, right: string) => {
    // A bookmark takes precedence over a title, including when the cached
    // number is already correct at the bookmark.
    if (page.textContent === right) return changes.delete(page)
    changes.set(page, right)
    return true
  }
  if (dirty) {
    const headings = collectHeadings(view.state.doc, styles)
    const tops = new Map(geometry.blocks.map((b) => [b.sourcePos, b.top]))
    const displays = headings.map(({ pos }) => {
      const top = tops.get(pos)
      return top === undefined ? undefined : geometry.cuts[pageOfY(geometry.cuts, top)]?.display
    })
    visitTocPageDisplays(view.state.doc, headings, displays, (pos, right) => {
      const node = view.nodeDOM(pos)
      const page = node instanceof Element && node.querySelector('.doc-toc-page')
      return !!page && assign(page, right)
    })
  }
  backfillTocAnchors(
    view.dom.querySelectorAll('.doc-toc-line[data-toc-anchor]'),
    source,
    geometry,
    dirty,
    assign,
  )
  const updated = []
  if (checkReflow) {
    for (const page of changes.keys()) {
      const line = page.closest<HTMLElement>('.doc-toc-line')
      if (line) updated.push({ line, height: line.getBoundingClientRect().height })
    }
  }
  for (const [page, right] of changes) writePage(page, right)
  // Resolve all tab widths before writing any. A wider page number can push
  // the tail onto another line, moving headings after the TOC to another page.
  const placements = updated.map(({ line }) => measureTocLeader(line))
  for (const placement of placements) {
    if (placement) placement.tail.style.setProperty('--doc-toc-gap', placement.gap)
  }
  return updated.some(({ line, height }) => line.getBoundingClientRect().height !== height)
}

/**
 * DOM-only TOC page refresh from the live layout. Until the document is edited
 * (`dirty`) a stored field result stays, as in Word; empty ones take the live page.
 */
export function backfillTocPageDom(
  tocLines: Iterable<HTMLElement>,
  pageTextOf: (anchor: string) => string | undefined,
  dirty: boolean,
  assign = writePage,
): number {
  let n = 0
  for (const el of tocLines) {
    const pageEl = el.querySelector('.doc-toc-page')
    if (!pageEl) continue
    const live = el.hasAttribute('data-toc-live')
    if (!dirty && !live && (pageEl.textContent ?? '').trim() !== '') continue
    const text = pageTextOf(el.getAttribute('data-toc-anchor') ?? '')
    if (text === undefined) continue
    // a page we filled ourselves keeps following the layout on later passes
    if (!dirty && !live) el.setAttribute('data-toc-live', '')
    if (assign(pageEl, text)) n++
  }
  return n
}
