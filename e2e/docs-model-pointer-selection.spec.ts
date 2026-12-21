import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Editor } from '@tiptap/core'
import { expect, test } from '@playwright/test'
import { PNG } from 'pngjs'
import { buildDocx } from '../packages/docx-engine/tests/helpers/build-docx'
import { closeAndSaveVideo, launchShell, waitForPageWithUrl } from './helpers'

test('dragging entirely in blank columns selects the intervening lines', async () => {
  const file = test.info().outputPath('vertical-selection.docx')
  const lines = ['00 Reference', '11 Alpha', '22 Bravo', '33 Charlie', '44 Delta', '55 Echo']
  await writeFile(
    file,
    await buildDocx({
      bodyXml: lines
        .map(
          (line, i) =>
            `<w:p><w:pPr><w:spacing w:after="${i === 1 ? 900 : 280}"/>${i ? '<w:ind w:left="1440"/>' : ''}</w:pPr><w:r><w:t>${line}</w:t></w:r></w:p>`,
        )
        .join(''),
    }),
  )
  const launched = await launchShell({
    openFile: file,
    onboardingSeen: true,
    recordVideo: false,
    videoDir: 'docs-blank-column-selection',
  })
  try {
    const page = await waitForPageWithUrl(launched.app, '://docs/index')
    const surface = page.locator('[data-model-viewport][aria-busy=false]')
    await expect(surface.getByText(lines[5], { exact: true })).toBeInViewport()
    await page.evaluate(() => document.fonts.ready.then(() => null))
    const point = (line: string) =>
      surface.getByText(line, { exact: true }).evaluate((el) => {
        const range = new Range()
        range.selectNodeContents(el)
        const text = range.getBoundingClientRect()
        const paper = el.closest('[data-doc-page]')!.getBoundingClientRect()
        return {
          left: text.left - 24,
          right: paper.right - 20,
          gutter: paper.right + 10,
          y: text.y + text.height / 2,
        }
      })
    const selection = () =>
      page.evaluate(() => {
        const { doc, selection } = (window as unknown as { __aidocs: { editor: Editor } }).__aidocs
          .editor.state
        return {
          forward: selection.anchor < selection.head,
          origin: selection.$anchor.parent.textContent,
          end: selection.$head.parent.textContent,
          text: doc.textBetween(selection.from, selection.to, '\n'),
        }
      })
    const drag = async (side: 'left' | 'right' | 'gutter', reverse: boolean) => {
      const clear = await point(lines[5])
      await page.mouse.click(clear.left + 36, clear.y)
      const [origin, end] = reverse ? [lines[4], lines[1]] : [lines[1], lines[4]]
      const from = await point(origin)
      await page.mouse.move(from[side], from.y)
      await page.mouse.down()
      await page.mouse.move(from[side], (await point(lines[2])).y, { steps: 5 })
      await expect
        .poll(selection, { message: `Drag in ${side} reaches the middle line` })
        .toMatchObject({
          forward: !reverse,
          origin,
          end: lines[2],
        })
      await page.mouse.move(from[side], (await point(end)).y, { steps: 5 })
      const expected = {
        forward: !reverse,
        origin,
        end,
        text:
          side === 'left'
            ? lines.slice(1, 4).join('\n') + '\n'
            : '\n' + lines.slice(2, 5).join('\n'),
      }
      await expect
        .poll(selection, { message: `Drag in ${side} reaches the final line` })
        .toEqual(expected)
      await page.mouse.up()
      await expect.poll(selection).toEqual(expected)
    }
    await drag('left', false)
    await drag('right', false)
    await drag('right', true)
    await drag('gutter', false)

    const clear = await point(lines[5])
    await page.mouse.click(clear.left + 36, clear.y)
    const middle = await point(lines[2])
    await page.mouse.move(middle.left, middle.y - 16)
    await page.mouse.down()
    await page.mouse.move(middle.left, (await point(lines[4])).y, { steps: 8 })
    const fromGap = {
      forward: true,
      origin: lines[1],
      end: lines[4],
      text: lines.slice(1, 4).join('\n') + '\n',
    }
    await expect.poll(selection).toEqual(fromGap)
    await page.mouse.up()
    await expect.poll(selection).toEqual(fromGap)
  } finally {
    await closeAndSaveVideo(launched, 'docs-blank-column-selection')
  }
})

test('both sheets keep their text highlight when a drag crosses a split paragraph', async () => {
  const file = test.info().outputPath('split-paragraph.docx')
  const text = Array.from({ length: 160 }, (_, i) => `Word${String(i).padStart(3, '0')}`).join(' ')
  await writeFile(
    file,
    await buildDocx({
      sectPrXml:
        '<w:sectPr><w:pgSz w:w="7000" w:h="4300"/><w:pgMar w:top="200" w:bottom="200" w:left="300" w:right="300"/></w:sectPr>',
      bodyXml: `<w:p><w:pPr><w:widowControl w:val="0"/></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`,
    }),
  )
  const launched = await launchShell({
    openFile: file,
    onboardingSeen: true,
    recordVideo: false,
    videoDir: 'docs-split-paragraph-highlight',
  })
  try {
    const page = await waitForPageWithUrl(launched.app, '://docs/index')
    const surface = page.locator('[data-model-viewport][aria-busy=false]')
    const paper = (number: number) => surface.locator(`[data-doc-page="${number}"]`)
    await expect(paper(2).locator('.ProseMirror p').first()).toBeInViewport()
    await page.evaluate(() => document.fonts.ready.then(() => null))
    const glyphs = (number: number) =>
      paper(number)
        .locator('[data-paper-local-editor] p')
        .first()
        .evaluate((paragraph) => {
          const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT)
          const range = new Range()
          const glyphs: { x: number; y: number; width: number; height: number }[] = []
          for (let n = walker.nextNode(); n; n = walker.nextNode()) {
            const text = n as Text
            for (let i = 0; i < text.length; i++) {
              if (!text.data[i].trim()) continue
              range.setStart(text, i)
              range.setEnd(text, i + 1)
              const { x, y, width, height } = range.getBoundingClientRect()
              if (paragraph.contains(document.elementFromPoint(x + width / 2, y + height / 2)))
                glyphs.push({ x, y, width, height })
            }
          }
          return glyphs
        })
    const first = await glyphs(1)
    const second = await glyphs(2)
    expect(first.length).toBeGreaterThan(20)
    expect(second.length).toBeGreaterThan(20)
    const mouseAt = ({ x, y, width, height }: (typeof first)[number]) =>
      page.mouse.move(x + width / 5, y + height / 2)
    const sample = async ({ x, y, width, height }: (typeof first)[number]) =>
      PNG.sync.read(
        await page.screenshot({
          scale: 'css',
          clip: {
            x: Math.ceil(x),
            y: Math.ceil(y),
            width: Math.floor(width - 1),
            height: Math.floor(height - 1),
          },
        }),
      ).data
    const checkInBothDirections = async (from: 1 | 2, to: 1 | 2) => {
      const [start, onOrigin, originGlyph, enter, onTarget, targetGlyph] =
        from === 1
          ? [first.at(-18)!, first.at(-2)!, first.at(-9)!, second[0], second[16], second[5]]
          : [second[17], second[1], second[9], first.at(-1)!, first.at(-18)!, first.at(-9)!]
      const clear = first[Math.floor(first.length / 2)]
      await page.mouse.click(clear.x + clear.width / 5, clear.y + clear.height / 2)
      await expect
        .poll(() =>
          page.evaluate(
            () =>
              (window as unknown as { __aidocs: { editor: Editor } }).__aidocs.editor.state
                .selection.empty,
          ),
        )
        .toBe(true)
      const plainOrigin = await sample(originGlyph)
      const plainTarget = await sample(targetGlyph)
      await mouseAt(start)
      await page.mouse.down()
      await mouseAt(onOrigin)
      const selectedOrigin = await sample(originGlyph)
      expect(selectedOrigin.equals(plainOrigin)).toBe(false)

      // A hover from the window system during the drag is not a release.
      await surface.dispatchEvent('mousemove', { buttons: 0 })
      await mouseAt(enter)
      await expect(paper(to).locator('[data-paper-local-editor]:focus')).toHaveCount(1)
      expect((await sample(originGlyph)).equals(plainOrigin)).toBe(false)
      await mouseAt(onTarget)
      expect((await sample(originGlyph)).equals(plainOrigin)).toBe(false)
      expect((await sample(targetGlyph)).equals(plainTarget)).toBe(false)
      await page.mouse.up()
      expect((await sample(originGlyph)).equals(plainOrigin)).toBe(false)
      expect((await sample(targetGlyph)).equals(plainTarget)).toBe(false)
    }
    await checkInBothDirections(1, 2)
    await checkInBothDirections(2, 1)
  } finally {
    await closeAndSaveVideo(launched, 'docs-split-paragraph-highlight')
  }
})

test('mouse drags select, copy and delete across editable pages in both directions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'docs-page-drag-'))
  const source = join(dir, 'selection.docx')
  await writeFile(
    source,
    await buildDocx({
      sectPrXml:
        '<w:sectPr><w:pgSz w:w="8500" w:h="3600"/><w:pgMar w:top="160" w:bottom="160" w:left="400" w:right="400"/></w:sectPr>',
      bodyXml: [
        'First page anchor',
        'Intervening first',
        'Second page head',
        'Intervening second',
        'Third page end',
      ]
        .map(
          (text, i) =>
            `<w:p>${i === 2 || i === 4 ? '<w:pPr><w:pageBreakBefore/></w:pPr>' : i === 0 ? '<w:pPr><w:spacing w:after="480"/></w:pPr>' : ''}<w:r><w:t>${text}</w:t></w:r></w:p>`,
        )
        .join(''),
    }),
  )
  const userDataDir = join(dir, 'profile')
  await mkdir(userDataDir)
  const launched = await launchShell({
    userDataDir,
    onboardingSeen: true,
    recordVideo: false,
    videoDir: 'docs-page-drag',
  })
  try {
    await launched.app.context().addInitScript(() => {
      if (location.hostname === 'docs')
        sessionStorage.setItem('foraoffice.docs.modelViewport', 'isolated')
    })
    await launched.page.evaluate(
      (file) =>
        (
          window as unknown as { aiOffice: { openPath(path: string): Promise<void> } }
        ).aiOffice.openPath(file),
      source,
    )
    const page = await waitForPageWithUrl(launched.app, '://docs/index')
    const surface = page.locator('[data-model-viewport][aria-busy=false]')
    await expect(surface.getByText('Second page head', { exact: true })).toBeInViewport()
    const snapshot = () =>
      page.evaluate(() => {
        const { doc, selection } = (window as unknown as { __aidocs: { editor: Editor } }).__aidocs
          .editor.state
        return {
          anchor: selection.anchor,
          head: selection.head,
          text: doc.textContent,
          document: doc.toJSON(),
          selected: doc.textBetween(selection.from, selection.to, '\n\n'),
        }
      })
    const point = (text: string, offset: number) =>
      page.evaluate(
        ({ text, offset }) => {
          const el = [
            ...document.querySelectorAll('[data-model-viewport] [contenteditable=true] p'),
          ].find((p) => p.textContent === text)!
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
          let node = walker.nextNode() as Text
          let remaining = offset
          while (remaining > node.length) {
            remaining -= node.length
            node = walker.nextNode() as Text
          }
          const range = document.createRange()
          range.setStart(node, remaining)
          range.collapse(true)
          const rect = range.getBoundingClientRect()
          const { doc } = (window as unknown as { __aidocs: { editor: Editor } }).__aidocs.editor
            .state
          let pos = -1
          doc.forEach((n, start) => {
            if (n.textContent === text) pos = start + 1 + offset
          })
          const paper = el.closest('[data-doc-page]')!.getBoundingClientRect()
          return { x: rect.left, y: (rect.top + rect.bottom) / 2, pos, paperRight: paper.right }
        },
        { text, offset },
      )
    const first = 'First page anchor'
    const second = 'Second page head'
    const dragAcross = async (from: string, to: string) => {
      // A separate click outside the selected text starts a fresh gesture.
      const clear = await point(first, 1)
      await page.mouse.click(clear.x, clear.y)
      await expect
        .poll(async () => {
          const { anchor, head } = await snapshot()
          return [anchor, head]
        })
        .toEqual([clear.pos, clear.pos])
      const start = await point(from, 6)
      const end = await point(to, 6)
      await page.mouse.move(start.x, start.y)
      await page.mouse.down()
      await page.mouse.move(end.x, end.y, { steps: 20 })
      await page.mouse.up()
      return [start.pos, end.pos]
    }
    const a = await point(first, 6)
    const samePage = await point(first, 10)
    await page.mouse.move(a.x, a.y)
    await page.mouse.down()
    await page.mouse.move(samePage.x, samePage.y, { steps: 5 })
    await page.mouse.up()
    await expect.poll(async () => (await snapshot()).selected).toBe('page')
    const clear = await point('Intervening first', 5)
    await page.mouse.click(clear.x, clear.y)
    await expect.poll(async () => (await snapshot()).selected).toBe('')
    await page.mouse.move(a.x, a.y)
    await page.mouse.down()
    await page.mouse.move(samePage.x, samePage.y, { steps: 5 })
    await expect.poll(async () => (await snapshot()).selected).toBe('page')
    await page.mouse.move(samePage.x, (samePage.y + clear.y) / 2)
    await page.mouse.up()
    await expect.poll(async () => (await snapshot()).selected).toBe('page')

    const expected = 'page anchor\n\nIntervening first\n\nSecond'
    const before = await snapshot()
    const firstEnd = await point(first, first.length)
    const secondEnd = await point(second, second.length)
    const gutter = firstEnd.paperRight + 24
    await page.mouse.click(a.x, a.y)
    await page.mouse.move(gutter, firstEnd.y)
    await page.mouse.down()
    await page.mouse.move(gutter, secondEnd.y, { steps: 20 })
    const acrossBlank = async () => {
      const { anchor, head, selected } = await snapshot()
      return [anchor, head, selected]
    }
    const expectedAcrossBlank = [firstEnd.pos, secondEnd.pos, '\n\nIntervening first\n\n' + second]
    await expect.poll(acrossBlank).toEqual(expectedAcrossBlank)
    await page.mouse.up()
    await expect.poll(acrossBlank).toEqual(expectedAcrossBlank)

    for (const [from, to] of [
      [first, second],
      [second, first],
    ]) {
      const [anchor, head] = await dragAcross(from, to)
      await expect
        .poll(async () => {
          const s = await snapshot()
          return [s.anchor, s.head, s.selected]
        })
        .toEqual([anchor, head, expected])
      await page.keyboard.press('ControlOrMeta+c')
      await expect
        .poll(() =>
          launched.app.evaluate(({ clipboard }) => clipboard.readText().replace(/\r\n/g, '\n')),
        )
        .toBe(expected)
    }
    await page.keyboard.type('AB')
    await expect
      .poll(async () => (await snapshot()).text)
      .toBe('First AB page headIntervening secondThird page end')
    await page.keyboard.press('ControlOrMeta+z')
    await expect.poll(async () => (await snapshot()).document).toEqual(before.document)
    await expect(surface.getByText('Second page head', { exact: true })).toHaveCount(1)
    await expect(surface.getByText('Second page head', { exact: true })).toBeInViewport()
    await dragAcross(first, second)
    await expect.poll(async () => (await snapshot()).selected).toBe(expected)
    await page.keyboard.press('Delete')
    await expect
      .poll(async () => (await snapshot()).text)
      .toBe('First  page headIntervening secondThird page end')
    await page.keyboard.press('ControlOrMeta+z')
    await expect.poll(async () => (await snapshot()).document).toEqual(before.document)
  } finally {
    await closeAndSaveVideo(launched, 'docs-page-drag')
    await rm(dir, { recursive: true, force: true })
  }
})

test('dragging through paragraph spacing maps the range and highlight to the preceding line', async () => {
  const file = test.info().outputPath('selection-spacing.docx')
  const lines = ['Document start', 'Line two Bravo', 'Line three Charlie', 'Line four Delta']
  await writeFile(
    file,
    await buildDocx({
      bodyXml: lines
        .map(
          (text, index) =>
            '<w:p>' +
            (index === 1 ? '<w:pPr><w:spacing w:after="720"/></w:pPr>' : '') +
            '<w:r><w:t>' +
            text +
            '</w:t></w:r></w:p>',
        )
        .join(''),
    }),
  )
  const launched = await launchShell({
    openFile: file,
    onboardingSeen: true,
    recordVideo: false,
    videoDir: 'docs-page-drag-spacing',
  })
  try {
    const page = await waitForPageWithUrl(launched.app, '://docs/index')
    const surface = page.locator('[data-model-viewport][aria-busy=false]')
    await expect(surface.getByText(lines[3], { exact: true })).toBeInViewport()
    await page.evaluate(() => document.fonts.ready.then(() => null))
    const point = (line: string, offset: number) =>
      surface.getByText(line, { exact: true }).evaluate((el, offset) => {
        const text = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode()!
        const range = new Range()
        range.setStart(text, offset)
        range.collapse(true)
        const rect = range.getBoundingClientRect()
        const block = el.getBoundingClientRect()
        return {
          x: rect.left,
          y: (rect.top + rect.bottom) / 2,
          top: block.top,
          bottom: block.bottom,
          left: block.left,
        }
      }, offset)
    const readSelection = () =>
      page.evaluate(() => {
        const { doc, selection } = (window as unknown as { __aidocs: { editor: Editor } }).__aidocs
          .editor.state
        return {
          forward: selection.anchor < selection.head,
          origin: selection.$anchor.parent.textContent,
          end: selection.$head.parent.textContent,
          text: doc.textBetween(selection.from, selection.to, '\n'),
          highlight: document.getSelection()?.toString().replace(/\n/g, ''),
        }
      })
    const start = await point(lines[1], 12)
    const inGap = await point(lines[1], 13)
    const end = await point(lines[2], 7)
    const following = await point(lines[3], 7)
    const gapY = end.top - (end.top - start.bottom) / 4
    expect(gapY).toBeGreaterThan(start.bottom)

    const endpoints = { forward: true, origin: lines[1], end: lines[2] }
    const preceding = { forward: true, origin: lines[1], end: lines[1] }
    await page.mouse.move(start.x, start.y)
    await page.mouse.down()
    await page.mouse.move(end.x, end.y, { steps: 5 })
    const selectedByCharacter = {
      ...endpoints,
      text: 'vo\nLine th',
      highlight: 'voLine th',
    }
    await expect.poll(readSelection).toEqual(selectedByCharacter)
    await page.mouse.move(inGap.x, gapY)
    await expect.poll(readSelection).toEqual({ ...preceding, text: 'v', highlight: 'v' })
    await page.mouse.up()
    await expect.poll(readSelection).toEqual({ ...preceding, text: 'v', highlight: 'v' })

    await page.mouse.click(following.x, following.y)
    await page.mouse.click(start.x, start.y)
    await page.mouse.down({ clickCount: 2 })
    await page.mouse.move(end.x, end.y, { steps: 5 })
    const selectedByWord = {
      ...endpoints,
      text: 'Bravo\nLine three ',
      highlight: 'BravoLine three ',
    }
    await expect.poll(readSelection).toEqual(selectedByWord)
    await page.mouse.move(inGap.x, gapY)
    await expect.poll(readSelection).toEqual({ ...preceding, text: 'Bravo', highlight: 'Bravo' })
    await page.mouse.up({ clickCount: 2 })
    await expect.poll(readSelection).toEqual({ ...preceding, text: 'Bravo', highlight: 'Bravo' })

    await page.mouse.click(following.x, following.y)
    await page.mouse.click(start.x, start.y, { clickCount: 2 })
    await page.mouse.down({ clickCount: 3 })
    await page.mouse.move(end.x, end.y, { steps: 5 })
    const selectedByParagraph = {
      ...endpoints,
      text: `${lines[1]}\n${lines[2]}`,
      highlight: lines[1] + lines[2],
    }
    await expect.poll(readSelection).toEqual(selectedByParagraph)
    await page.mouse.move(inGap.x, gapY)
    await expect.poll(readSelection).toEqual({ ...preceding, text: lines[1], highlight: lines[1] })
    await page.mouse.up({ clickCount: 3 })
    await expect.poll(readSelection).toEqual({ ...preceding, text: lines[1], highlight: lines[1] })

    await page.mouse.click(following.x, following.y)
    await page.mouse.move(end.x, gapY)
    await page.mouse.down()
    await page.mouse.move(following.x, following.y, { steps: 4 })
    await page.mouse.up()
    await expect
      .poll(readSelection)
      .toMatchObject({ forward: true, origin: lines[1], end: lines[3] })

    await page.mouse.click(following.x, following.y)
    await page.mouse.move(end.left - 25, gapY)
    await page.mouse.down()
    await expect.poll(readSelection).toMatchObject({ origin: lines[1] })
    await page.mouse.move(following.x, following.y, { steps: 4 })
    await page.mouse.up()
    await expect
      .poll(readSelection)
      .toMatchObject({ forward: true, origin: lines[1], end: lines[3] })
  } finally {
    await closeAndSaveVideo(launched, 'docs-page-drag-spacing')
  }
})
