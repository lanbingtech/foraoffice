import { expect, it } from 'vitest'
import { copyViewportTableHeader } from '../src/renderer/editor/viewport-table-header'

const canvas = { left: 50, top: 100, width: 680, height: 900 }
const box = { left: 90, top: 135, width: 460, height: 600 }

it('copies an inert header from the rendered body without changing column or cell geometry', () => {
  const root = document.createElement('div')
  root.className = 'tiptap doc-page ProseMirror ProseMirror-focused'
  root.contentEditable = 'true'
  root.tabIndex = 0
  root.innerHTML =
    '<p>Other content</p><table style="position:absolute!important;width:460px!important;height:600px!important;top:-270px!important"><colgroup><col style="width:30%"><col style="width:70%"></colgroup><tbody><tr><td colspan="2"><p>A</p></td></tr><tr><td><p>B</p></td><td><p>C</p></td></tr></tbody></table>'
  const original = root.querySelector('table')!
  const layer = copyViewportTableHeader(root, original, canvas, box)!
  expect(layer.style.width).toBe('680px')
  const copy = layer.firstElementChild!
  expect(copy.classList.contains('ProseMirror-focused')).toBe(false)
  expect(copy.getAttribute('contenteditable')).toBe('false')
  expect(copy.getAttribute('tabindex')).toBeNull()
  expect(copy.childElementCount).toBe(1)
  const table = copy.querySelector('table')!
  expect(table.tBodies[0].outerHTML).toBe(original.tBodies[0].outerHTML)
  expect(table.querySelector('colgroup')!.outerHTML).toBe(
    original.querySelector('colgroup')!.outerHTML,
  )
  expect(table.style.top).toBe('35px')
  expect(table.style.left).toBe('40px')
  expect(table.style.height).toBe('600px')
  expect(original.style.top).toBe('-270px')
})

it.each([
  '<img src="symbol.png">',
  '<canvas></canvas>',
  '<span class="ProseMirror-widget"></span>',
])('keeps the live-header fallback for a custom element that cannot be copied (%s)', (markup) => {
  const view = document.createElement('div')
  view.innerHTML = `<table style="position:absolute"><tbody><tr><td>${markup}</td></tr></tbody></table>`
  expect(copyViewportTableHeader(view, view.querySelector('table')!, canvas, box)).toBeUndefined()
})
