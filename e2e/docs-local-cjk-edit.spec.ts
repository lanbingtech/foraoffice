import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import { resolve } from 'node:path'

test('single-paragraph CJK edits preserve unrelated decorations without reading their geometry', async ({
  page,
}) => {
  const bundle = await build({
    stdin: {
      resolveDir: resolve(__dirname, '..'),
      loader: 'ts',
      contents: `
        import { Editor, Node } from '@tiptap/core';
        import { CjkPunctShrinkExtension, cjkPunctShrinkPluginKey, DOC_CSS_COMMITTED_EVENT }
          from './apps/docs/src/renderer/editor/cjk-punct-shrink';
        const Doc = Node.create({ name: 'doc', topNode: true, content: 'block+' });
        const Text = Node.create({ name: 'text', group: 'inline' });
        const Paragraph = Node.create({
          name: 'paragraph', group: 'block', content: 'inline*',
          parseHTML: () => [{ tag: 'p' }], renderHTML: () => ['p', 0],
        });
        window.measureLocalCjkEdit = (text, { coupled, joined, replaceUnchanged, editPunctuation }) => {
          const root = document.createElement('article');
          root.style.width = '169px';
          document.body.append(root);
          const paragraph = { type: 'docParagraph', content: [{ type: 'text', text }] };
          const editor = new Editor({
            element: root,
            extensions: [Doc, Text, Paragraph.extend({ name: 'docParagraph' }), CjkPunctShrinkExtension],
            content: { type: 'doc', content: [
              { type: 'docParagraph', content: [{ type: 'text', text: editPunctuation ? text : 'ABC 中文' }] },
              paragraph,
              paragraph,
            ] },
          });
          try {
            editor.storage.cjkPunctShrink.enabled = true;
            editor.storage.cjkPunctShrink.legacyLayout = true;
            const untouched = root.querySelector('p:nth-child(2)');
            if (joined) editor.view.dom.firstElementChild.classList.add('doc-para-join-head');
            if (coupled) untouched.classList.add('has-drop-cap');
            document.dispatchEvent(new Event(DOC_CSS_COMMITTED_EVENT));
            const decorations = () => {
              const leading = editor.state.doc.firstChild.nodeSize;
              return cjkPunctShrinkPluginKey.getState(editor.state).find(leading + 1)
                .map(({ from, to, spec, type }) => [from - leading, to - leading, type.attrs.style, spec.hang]);
            };
            const previous = decorations();
            const leadingDecorations = (set, doc) => set.find(1, doc.firstChild.nodeSize - 1)
              .map(({ from, to, spec, type }) => [from, to, type.attrs.style, spec.hang]);
            let mappedBefore;
            let untouchedReads = 0;
            const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
            Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { ...width, get() {
              if (this.parentElement === editor.view.dom && this !== editor.view.dom.firstElementChild)
                untouchedReads++;
              return width.get.call(this);
            } });
            try {
              const revision = editor.state.tr.insertText('試', 3);
              if (replaceUnchanged) {
                const start = revision.doc.firstChild.nodeSize + 1;
                revision.insertText(text, start, start + text.length);
              }
              const mapped = cjkPunctShrinkPluginKey.getState(editor.state).map(revision.mapping, revision.doc);
              mappedBefore = leadingDecorations(mapped, revision.doc);
              editor.view.dispatch(revision);
            } finally {
              Object.defineProperty(HTMLElement.prototype, 'offsetWidth', width);
            }
            const origin = editor.view.dom.firstElementChild.getBoundingClientRect();
            const caret = editor.view.coordsAtPos(editPunctuation ? 24 : 4);
            return {
              untouchedReads, previous, offscreen: decorations(), mappedBefore,
              leadingAfter: leadingDecorations(cjkPunctShrinkPluginKey.getState(editor.state), editor.state.doc),
              text: editor.state.doc.firstChild.textContent, caret: [caret.left - origin.left, caret.top - origin.top],
            };
          } finally {
            editor.destroy();
            root.remove();
          }
        };
      `,
    },
    bundle: true,
    write: false,
    format: 'esm',
  })
  await page.setContent(`<style>
    article { font: 16px/19px "Noto Sans CJK SC", SimSun, sans-serif; font-kerning: none; }
    p { margin: 0; text-align: justify; }
    .doc-inline-img--wrap-square-left { float: left; width: 46px; height: 38px; }
    .page-gap-inline { display: inline-block; width: 100%; height: 31px; }
  </style>`)
  await page.addScriptTag({ type: 'module', content: bundle.outputFiles[0].text })
  await page.waitForFunction(() => 'measureLocalCjkEdit' in window)
  const text = '文字標點，留意「文章」如何換行。（正文，標點。文字看下一行。'.repeat(3)
  const edits = await page.evaluate((input) => {
    const { measureLocalCjkEdit } = window as unknown as {
      measureLocalCjkEdit: (
        text: string,
        options: {
          coupled?: boolean
          joined?: boolean
          replaceUnchanged?: boolean
          editPunctuation?: boolean
        },
      ) => {
        untouchedReads: number
        previous: unknown[]
        offscreen: unknown[]
        mappedBefore: unknown[]
        leadingAfter: unknown[]
        text: string
        caret: number[]
      }
    }
    return [
      measureLocalCjkEdit(input, {}),
      measureLocalCjkEdit(input, { coupled: true }),
      measureLocalCjkEdit(input, { replaceUnchanged: true }),
      measureLocalCjkEdit(input, { editPunctuation: true }),
      measureLocalCjkEdit(input, { editPunctuation: true, coupled: true }),
      measureLocalCjkEdit(input, { joined: true }),
    ]
  }, text)
  expect(edits[5]!.untouchedReads).toBeGreaterThan(0)
  expect(edits[0]!.previous.length).toBeGreaterThan(0)
  expect(edits[0]!.untouchedReads).toBe(0)
  expect(edits[0]!.offscreen).toEqual(edits[0]!.previous)
  expect(edits[0]!.text).toBe('AB試C 中文')
  expect(edits[1]!.untouchedReads).toBeGreaterThan(0)
  expect(edits[2]!.untouchedReads).toBeGreaterThan(0)
  expect(edits[2]!.offscreen).toEqual(edits[2]!.previous)
  expect(edits[3]!.untouchedReads).toBe(0)
  expect(edits[3]!.leadingAfter).not.toEqual(edits[3]!.mappedBefore)
  expect(edits[3]!.leadingAfter).toEqual(edits[4]!.leadingAfter)
  expect(edits[3]!.caret).toEqual(edits[4]!.caret)
})
