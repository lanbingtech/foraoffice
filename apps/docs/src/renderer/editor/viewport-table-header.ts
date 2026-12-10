import type { LayoutBox } from './viewport-fragments'

/**
 * A repeated header is inert, so a plain native table needs no second
 * EditorView. Copy the already rendered table, keeping its grid and body
 * rows because they can determine the header's widths and borders.
 */
export function copyViewportTableHeader(
  view: HTMLElement,
  table: Element,
  canvas: LayoutBox,
  box: LayoutBox,
): HTMLElement | undefined {
  if (
    table.tagName !== 'TABLE' ||
    table.parentElement !== view ||
    (table as HTMLElement).style.position !== 'absolute' ||
    // Media, widgets and nested views can have behavior or a paint state
    // that cannot be reproduced by cloning their DOM.
    table.querySelector(
      'table, img, svg, canvas, video, audio, iframe, object, input, button, .ProseMirror-widget, [data-node-view-wrapper], [id]',
    )
  )
    return
  const paper = view.cloneNode(false) as HTMLElement
  paper.classList.remove('ProseMirror-focused')
  paper.setAttribute('contenteditable', 'false')
  paper.removeAttribute('tabindex')
  const replica = table.cloneNode(true) as HTMLTableElement
  replica.style.setProperty('top', `${box.top - canvas.top}px`, 'important')
  replica.style.setProperty('left', `${box.left - canvas.left}px`, 'important')
  paper.append(replica)
  // Match the positioning and painting context of the live viewport surface.
  const root = view.ownerDocument.createElement('div')
  root.style.cssText = 'position:relative;isolation:isolate;margin-inline:auto'
  root.style.width = `${canvas.width}px`
  root.append(paper)
  return root
}
