type GuideKind = 'column' | 'row' | 'outline'

/** Viewport-only feedback. The guide is outside the editor and owns no model or
 * pagination state. All dimensions passed here are client pixels. */
export function createDragGuide(
  document: Document,
  kind: GuideKind,
  left: number,
  top: number,
  width: number,
  height: number,
) {
  const guide = document.createElement('div')
  guide.className = 'doc-drag-guide'
  guide.dataset.kind = kind
  guide.setAttribute('aria-hidden', 'true')

  return {
    show(dx = 0, dy = 0, nextWidth = width, nextHeight = height) {
      guide.style.transform = `translate3d(${left + dx}px, ${top + dy}px, 0)`
      guide.style.width = `${nextWidth}px`
      guide.style.height = `${nextHeight}px`
      if (!guide.isConnected) document.body.append(guide)
    },
    remove() {
      guide.remove()
    },
  }
}
