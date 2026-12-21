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
  const baseWidth = Math.max(1, width)
  const baseHeight = Math.max(1, height)
  guide.style.width = `${baseWidth}px`
  guide.style.height = `${baseHeight}px`
  guide.style.transformOrigin = 'top left'

  return {
    show(dx = 0, dy = 0, nextWidth = width, nextHeight = height) {
      guide.style.transform = `translate3d(${left + dx}px, ${top + dy}px, 0) scale(${nextWidth / baseWidth}, ${nextHeight / baseHeight})`
      if (!guide.isConnected) document.body.append(guide)
    },
    remove() {
      guide.remove()
    },
  }
}

/** Transform the existing drawing without changing its layout or the model. */
export function createDrawingResizePreview(
  drawing: HTMLElement,
  paperWidth: number,
  paperHeight: number,
  zoom: number,
) {
  const win = drawing.ownerDocument.defaultView ?? window
  const rect = drawing.getBoundingClientRect()
  const outline = createDragGuide(
    drawing.ownerDocument,
    'outline',
    rect.left,
    rect.top,
    rect.width,
    rect.height,
  )
  const originalScale = drawing.style.scale
  const originalOrigin = drawing.style.transformOrigin
  let frame = 0
  let width = paperWidth
  let height = paperHeight
  const paint = () => {
    win.cancelAnimationFrame(frame)
    frame = 0
    if (!drawing.isConnected) {
      outline.remove()
      return
    }
    drawing.style.transformOrigin = 'top left'
    drawing.style.scale = `${width / Math.max(1, paperWidth)} ${height / Math.max(1, paperHeight)}`
    outline.show(0, 0, Math.max(8, width) * zoom, Math.max(8, height) * zoom)
  }
  return {
    update(w: number, h: number) {
      width = w
      height = h
      if (!frame) frame = win.requestAnimationFrame(paint)
    },
    paint,
    release() {
      win.cancelAnimationFrame(frame)
      frame = 0
      drawing.style.scale = originalScale
      drawing.style.transformOrigin = originalOrigin
      outline.remove()
    },
  }
}
