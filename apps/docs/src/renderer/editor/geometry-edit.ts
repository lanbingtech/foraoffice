import { pageFramesFromGaps, paperTopsOf } from './pagination-gaps'

/** A direct layout gesture needs its final paper geometry before the next paint. */
export const COMMIT_GEOMETRY = 'commitDocumentGeometry'

/** Pin this paper to the same client position across the committed layout. */
export interface GeometryPaperAnchor {
  index: number
  left: number
  top: number
}

/** The actual paper and margin origins for a visible object, in client pixels. */
export function dragPaperAt(pm: HTMLElement, top: number, zoom: number) {
  const wrap = pm.closest<HTMLElement>('.page-wrap')
  if (!wrap) return
  const origin = wrap.getBoundingClientRect()
  const frames = pageFramesFromGaps(wrap, zoom)
  const margins = paperTopsOf(pm, zoom)
  if (frames.length !== margins.length + 1) return
  const y = (top - origin.top) / zoom
  const index = frames.findIndex((frame) => y >= frame.top - 0.5 && y < frame.bottom)
  if (index < 0) return
  const frame = frames[index]
  const style = getComputedStyle(pm)
  const ml = index === 0 ? parseFloat(style.paddingLeft) || 0 : margins[index - 1].ml
  const mt = index === 0 ? parseFloat(style.paddingTop) || 0 : margins[index - 1].mt
  const left = origin.left + frame.left * zoom
  const paperTop = origin.top + frame.top * zoom
  return {
    index,
    left,
    top: paperTop,
    bottom: origin.top + frame.bottom * zoom,
    marginLeft: left + ml * zoom,
    marginTop: paperTop + mt * zoom,
  }
}
