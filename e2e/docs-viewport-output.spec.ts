import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from '@playwright/test'
import { buildDocx } from '../packages/docx-engine/tests/helpers/build-docx'
import { closeAndSaveVideo, launchShell, waitForPageWithUrl } from './helpers'

interface OutputWindow extends Window {
  __aidocs: {
    exportHtmlTo(): Promise<boolean>
    editor: { commands: { undo(): boolean; redo(): boolean } }
  }
  __openPagePreview(): void
  __exportPdf(): Promise<boolean>
  __exportImages(): Promise<boolean>
}

test('full document output includes offscreen pages and unsaved edits in the paged editor', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'docs-viewport-output-'))
  const source = join(dir, 'pages.docx')
  const labels = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo']
  const file = await buildDocx({
    bodyXml: labels
      .map(
        (label, i) =>
          '<w:p>' +
          (i ? '<w:pPr><w:pageBreakBefore/></w:pPr>' : '') +
          '<w:r><w:t>' +
          label +
          '</w:t></w:r></w:p>',
      )
      .join(''),
  })
  await writeFile(source, file)
  const userDataDir = join(dir, 'profile')
  await mkdir(userDataDir)
  const launched = await launchShell({
    userDataDir,
    onboardingSeen: true,
    videoDir: 'docs-viewport-output',
    recordVideo: false,
  })
  try {
    await launched.app.context().addInitScript(() => {
      if (location.hostname === 'docs')
        sessionStorage.setItem('foraoffice.docs.modelViewport', 'isolated')
    })
    await launched.page.evaluate(
      (p) =>
        (
          window as unknown as { aiOffice: { openPath(path: string): Promise<void> } }
        ).aiOffice.openPath(p),
      source,
    )
    const page = await waitForPageWithUrl(launched.app, '://docs/index')
    const surface = page.locator('[data-model-viewport][aria-busy="false"]')
    const first = surface.locator('[contenteditable=true] p', { hasText: 'Alpha' }).first()
    await first.click()
    await page.keyboard.press('Home')
    await page.keyboard.insertText('Unsaved ')
    await expect(first).toContainText('Unsaved Alpha')
    await expect(surface.locator('[contenteditable=true] p', { hasText: 'Echo' })).toHaveCount(0)

    await launched.app.evaluate(
      ({ dialog }, paths) => {
        dialog.showSaveDialog = async (_parent, opts) => ({
          canceled: false,
          filePath: String(opts?.defaultPath).endsWith('.html') ? paths.html : paths.pdf,
        })
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [paths.dir] })
      },
      { dir, html: join(dir, 'out.html'), pdf: join(dir, 'out.pdf') },
    )
    expect(await page.evaluate(() => (window as OutputWindow).__aidocs.exportHtmlTo())).toBe(true)
    const html = await readFile(join(dir, 'out.html'), 'utf8')
    const paragraphs = await page.evaluate(
      (raw) =>
        Array.from(
          new DOMParser().parseFromString(raw, 'text/html').querySelectorAll('p'),
          (p) => p.textContent,
        ),
      html,
    )
    const expected = ['Unsaved Alpha', ...labels.slice(1)]
    expect.soft(paragraphs).toEqual(expected)

    // Independent exports must pick up host edits made while a frozen preview is visible.
    expect(
      await page.evaluate(() => (window as OutputWindow).__aidocs.editor.commands.undo()),
    ).toBe(true)
    await page.evaluate(() => (window as OutputWindow).__openPagePreview())
    const previewPages = page.locator('.pagination-preview .pv-page')
    await expect(previewPages).toHaveCount(labels.length)
    await expect(previewPages.first()).not.toContainText('Unsaved')
    expect(
      await page.evaluate(() => (window as OutputWindow).__aidocs.editor.commands.redo()),
    ).toBe(true)
    await expect(first).toHaveText('Unsaved Alpha')
    await expect(previewPages.first()).not.toContainText('Unsaved')
    expect(await page.evaluate(() => (window as OutputWindow).__exportPdf())).toBe(true)
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
    const task = getDocument({ data: new Uint8Array(await readFile(join(dir, 'out.pdf'))) })
    const pdf = await task.promise
    try {
      expect(pdf.numPages).toBe(expected.length)
      for (const [i, label] of expected.entries()) {
        const text = await (await pdf.getPage(i + 1)).getTextContent()
        expect(
          text.items
            .flatMap((item) => ('str' in item ? [item.str] : []))
            .join('')
            .replace(/\s/g, ''),
        ).toContain(label.replace(/\s/g, ''))
      }
    } finally {
      await task.destroy()
    }
    expect(await page.evaluate(() => (window as OutputWindow).__exportImages())).toBe(true)
    expect((await readdir(dir)).filter((name) => name.endsWith('.png'))).toHaveLength(
      expected.length,
    )
    await page.keyboard.press('Escape')
    await expect(previewPages).toHaveCount(0)
    expect(
      await page.evaluate(() => (window as OutputWindow).__aidocs.editor.commands.undo()),
    ).toBe(true)
    await expect(first).toHaveText('Alpha')
    expect(new Uint8Array(await readFile(source))).toEqual(file)
  } finally {
    await closeAndSaveVideo(launched, 'docs-viewport-output')
    await rm(dir, { recursive: true, force: true })
  }
})
