import type { Editor } from '@tiptap/core'
import type { Selection } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'

/** Positions exposed by the visible editing surface are in the full document. */
export interface DocumentPresentation {
  readonly dom: HTMLElement
  readonly editorView: Partial<Omit<EditorView, 'state' | 'updateState' | 'dispatch'>>
  boundsAt?(position: number): ReturnType<EditorView['coordsAtPos']> | undefined
  hitTest?(point: { left: number; top: number }): ReturnType<EditorView['posAtCoords']>
  scrollTo?(from: number, to: number): void
  select?(selection: Selection, centerCaret: boolean): void
  revealSelection?(selection: Selection, focus: boolean): void
  focus(): void
}

const bodies = new WeakMap<Editor, DocumentPresentation>()
const languages = new WeakMap<Editor, string>()

export function mountedDocumentPresentation(editor: Editor) {
  return bodies.get(editor)
}

export function mountDocumentPresentation(editor: Editor, body: DocumentPresentation) {
  bodies.set(editor, body)
  if (languages.has(editor)) setBodyLanguage(editor, languages.get(editor))
  return () => {
    if (bodies.get(editor) === body) bodies.delete(editor)
  }
}

export function setBodyLanguage(editor: Editor, language?: string): void {
  languages.set(editor, language ?? '')
  const dom = bodies.get(editor)?.dom ?? ('dom' in editor.view ? editor.view.dom : undefined)
  if (language) dom?.setAttribute('lang', language)
  else dom?.removeAttribute('lang')
}
