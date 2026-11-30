/** A paper can commit its natural width synchronously before a compositor frame.
 * ResizeObserver delivers subsequent width changes to the same typography views. */
const papers = new WeakMap<HTMLElement, Set<() => void>>()

export function observeTypographyWidth(paper: HTMLElement, measure: () => void) {
  let last = -1
  const update = () => {
    const width = paper.offsetWidth
    if (width === last) return
    last = width
    measure()
  }
  const views = papers.get(paper) ?? new Set<() => void>()
  papers.set(paper, views)
  views.add(update)
  const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(update)
  observer?.observe(paper)
  return () => {
    observer?.disconnect()
    if (views.delete(update) && !views.size) papers.delete(paper)
  }
}

export function commitTypographyWidth(paper: HTMLElement) {
  for (const update of papers.get(paper) ?? []) update()
}
