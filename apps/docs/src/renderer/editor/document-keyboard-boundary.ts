import type { Node as ModelNode } from '@tiptap/pm/model'
import { Plugin, Selection as ModelSelection, TextSelection } from '@tiptap/pm/state'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'
import type { PageCut } from '../pagination-cuts'
import type { ModelFlowSource } from '../pagination-model'
import { effectiveBottomPx, effectiveTopPx } from '../pagination-sections'
import type { ModelPageSettings } from '../pagination-model-layout'
import type { BlockBox } from '../pagination-types'
import { makeGapEl } from './pagination-gaps'

type Edge = 'start' | 'end'
export type DocumentKeyboardBoundaries = Record<Edge, number | null>

/** Resolve Home/End in the mounted fragment using Chromium's editable caret rules.
 * The result is local to this view. The caller chooses a fragment that contains
 * the document boundary and maps the result back to its source range. Chromium
 * uses the document's live selection. Its direction and prior focus are restored
 * synchronously. Use a separate browsing context to precompute off the UI. */
export function readDocumentKeyboardBoundary(view: EditorView, edge: Edge): number | null {
  const document = view.dom.ownerDocument
  const selection = document.getSelection()
  if (!selection || typeof selection.modify !== 'function' || !view.dom.isConnected) return null
  const { doc } = view.state
  const forward = edge === 'end'
  const seed = ModelSelection.findFrom(
    doc.resolve(forward ? 0 : doc.content.size),
    forward ? 1 : -1,
    true,
  )
  if (!seed) return null
  const { node, offset } = view.domAtPos(seed.head)
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection
  const previousFocus = document.activeElement
  try {
    selection.collapse(node, offset)
    selection.modify('extend', forward ? 'forward' : 'backward', 'documentboundary')
    const target = selection.focusNode
    if (!target || !view.dom.contains(target)) return null
    const head = doc.resolve(view.posAtDOM(target, selection.focusOffset, 1))
    return TextSelection.between(seed.$head, head).head
  } finally {
    if (anchorNode && focusNode) {
      selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset)
    } else {
      selection.removeAllRanges()
    }
    if (previousFocus instanceof HTMLElement && previousFocus !== document.activeElement) {
      if (previousFocus === document.body || previousFocus === document.documentElement) {
        const current = document.activeElement
        if (current instanceof HTMLElement) current.blur()
      } else previousFocus.focus({ preventScroll: true })
    }
  }
}

/** Include the terminal textblock, the adjacent inward block and any immediately
 * following noneditable content. A long run of atoms needs the native editor. */
export function documentKeyboardBoundaryWindow(doc: ModelNode, edge: Edge) {
  const end = edge === 'end'
  const cursor = ModelSelection.findFrom(
    doc.resolve(end ? doc.content.size : 0),
    end ? -1 : 1,
    true,
  )
  if (!cursor) return null
  const block = cursor.$head.index(0)
  const first = end ? Math.max(0, block - 2, doc.childCount - 4) : 0
  const through = end ? doc.childCount : Math.min(doc.childCount, block + 3, 4)
  if (block < first || block >= through) return null
  let sourceFrom = cursor.$head.before(1)
  for (let i = first; i < block; i++) sourceFrom -= doc.child(i).nodeSize
  let sourceTo = sourceFrom
  for (let i = first; i < through; i++) sourceTo += doc.child(i).nodeSize
  return { first, through, sourceFrom, sourceTo }
}

export interface KeyboardBoundaryGap {
  sourcePos: number
  create(): HTMLElement
}

/** The supplied window is dedicated to background layout, with complete source
 * blocks and the document cascade. Only real page widgets in this window belong
 * in gaps. A model-only approximation can put the caret on the wrong side of an atom. */
export function measureDocumentKeyboardBoundary(
  view: EditorView,
  sourceFrom: number,
  edge: Edge,
  gaps: readonly KeyboardBoundaryGap[],
): number | null {
  const original = view.props
  const dom = view.dom
  const className = dom.className
  const inert = dom.inert
  const visibility = dom.style.visibility
  const doc = view.state.doc
  const widgets = gaps.map(({ sourcePos, create }) =>
    Decoration.widget(sourcePos - sourceFrom, create, { side: -1 }),
  )
  const decorations = DecorationSet.create(doc, widgets)
  const pageGaps = new Plugin({ props: { decorations: () => decorations } })
  try {
    view.setProps({ editable: () => true, plugins: [...(original.plugins ?? []), pageGaps] })
    dom.inert = false
    dom.classList.remove('measuring-natural', 'measuring-columns')
    dom.style.visibility = 'visible'
    if (!dom.isContentEditable || dom.closest('[inert]') || !dom.getClientRects().length)
      return null
    const local = readDocumentKeyboardBoundary(view, edge)
    return local === null ? null : sourceFrom + local
  } finally {
    view.update(original)
    dom.inert = inert
    dom.className = className
    dom.style.visibility = visibility
  }
}

/** Resolve only page turns which the isolated worker can reproduce in full.
 * In particular, headers/footers add descendants to a noneditable gap; the same
 * CSS box without these descendants can change Chromium's keyboard endpoint. */
export async function measureLayoutKeyboardBoundaries(
  source: ModelFlowSource,
  layout: { cuts: readonly PageCut[]; blocks: readonly BlockBox[] },
  settings: ModelPageSettings,
): Promise<DocumentKeyboardBoundaries> {
  const result: DocumentKeyboardBoundaries = { start: null, end: null }
  const { cuts, blocks } = layout
  const mayHaveGapStories =
    settings.sections.length > 1 ||
    settings.cuts.evenOddHf ||
    settings.sections.some(
      ({ headerRefs, footerRefs, titlePg }) =>
        titlePg ||
        Object.keys(headerRefs ?? {}).length > 0 ||
        Object.keys(footerRefs ?? {}).length > 0,
    ) ||
    settings.hfHeights.some((heights) => Object.values(heights).some((height) => height > 0))
  for (const edge of ['start', 'end'] as const) {
    const range = documentKeyboardBoundaryWindow(source.doc, edge)
    if (!range) continue
    const gaps: KeyboardBoundaryGap[] = []
    let reproducible = true
    for (let i = 1; i < cuts.length; i++) {
      const cut = cuts[i]
      const tail = cut.lead.kind === 'tail'
      const sourcePos = tail ? source.doc.content.size : blocks[cut.lead.block]?.sourcePos
      if (sourcePos !== undefined && (sourcePos < range.sourceFrom || sourcePos > range.sourceTo))
        continue
      const previous = cuts[i - 1]
      const before = settings.sections[previous.section]?.settings
      const after = settings.sections[cut.section]?.settings
      if (
        !before ||
        !after ||
        sourcePos === undefined ||
        mayHaveGapStories ||
        settings.endnotes.length ||
        (cut.blank && !tail) ||
        previous.blank ||
        cut.section !== previous.section ||
        (tail ? i !== cuts.length - 1 : cut.lead.kind !== 'block')
      ) {
        reproducible = false
        break
      }
      const metrics = {
        marginTop: effectiveTopPx(after, cut.hf.headerPx),
        marginBottom: effectiveBottomPx(before, previous.hf.footerPx) + previous.padPx,
        marginLeft: after.marginLeft / 15,
        marginRight: after.marginRight / 15,
      }
      gaps.push({ sourcePos, create: () => makeGapEl(metrics, tail ? 'inline' : 'block') })
    }
    if (!reproducible) continue
    const mounted = source.window.render(range.first, range.through)
    await source.prepare(mounted, source.rowFills)
    source.signal.throwIfAborted()
    result[edge] = measureDocumentKeyboardBoundary(mounted.view, mounted.sourceFrom, edge, gaps)
  }
  return result
}
