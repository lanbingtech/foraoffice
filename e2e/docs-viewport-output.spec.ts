import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type ElectronApplication, type Page } from '@playwright/test'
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

async function checkRepeatedPrint(app: ElectronApplication, page: Page, count: number) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const previewPages = page.locator('.pagination-preview .pv-page')
  await app.evaluate(({ webContents }, url) => {
    const docs = webContents.getAllWebContents().find((wc) => wc.getURL() === url)!
    // Print the renderer's selected sheets to a file on CI without a printer.
    docs.print = (_options, callback) => {
      void docs
        .printToPDF({
          pageSize: 'A4',
          printBackground: true,
          margins: { top: 0, bottom: 0, left: 0, right: 0 },
        })
        .then(
          (bytes) => {
            Reflect.set(globalThis, 'testPrintedPdf', bytes.toString('base64'))
            callback?.(true, '')
          },
          (error) => callback?.(false, String(error)),
        )
    }
  }, page.url())
  for (const job of ['cancel', 'range', 'all']) {
    await app.evaluate(({ webContents }, url) => {
      webContents
        .getAllWebContents()
        .find((wc) => wc.getURL() === url)!
        .send('menu:command', 'print')
    }, page.url())
    const dialog = page.locator('.print-dialog')
    await expect(dialog.locator('.print-preview-zoom > .pv-page')).toHaveCount(1)
    await expect(page.locator('.pagination-preview')).toHaveCount(1)
    await expect(previewPages).toHaveCount(count)
    if (job === 'cancel') {
      await page.keyboard.press('Escape')
    } else {
      if (job === 'range') {
        await dialog.locator('input[name=print-range]').nth(2).check()
        await dialog.locator('.print-range-input').fill('2-3')
      }
      await dialog.locator('.modal-actions button.primary').click()
    }
    await expect(dialog).toHaveCount(0)
    await expect(page.locator('.pagination-preview')).toHaveCount(0)
    if (job !== 'cancel') {
      const encoded = await app.evaluate(() => Reflect.get(globalThis, 'testPrintedPdf') as string)
      const printed = getDocument({ data: new Uint8Array(Buffer.from(encoded, 'base64')) })
      try {
        expect((await printed.promise).numPages).toBe(job === 'range' ? 2 : count)
      } finally {
        await printed.destroy()
      }
    }
  }
}

test('repeated default-editor print jobs release their sheets', async () => {
  const source = join(__dirname, '../apps/docs/tests/pagination-corpus/docx/07-page-breaks.docx')
  const launched = await launchShell({
    openFile: source,
    onboardingSeen: true,
    videoDir: 'docs-default-output',
    recordVideo: false,
  })
  try {
    const page = await waitForPageWithUrl(launched.app, '://docs/index')
    await expect(page.locator('.editor-scroll .ProseMirror')).toContainText('第三页')
    await checkRepeatedPrint(launched.app, page, 3)
  } finally {
    await closeAndSaveVideo(launched, 'docs-default-output')
    await rm(launched.userDataDir, { recursive: true, force: true })
  }
})

test('full document output includes offscreen pages and unsaved edits in the paged editor', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'docs-viewport-output-'))
  const source = join(dir, 'pages.docx')
  const labels = [
    'Alpha',
    'Bravo',
    'Charlie',
    'Delta',
    'Echo',
    'Foxtrot',
    'Golf',
    'Hotel',
    'India',
    'Juliet',
    'Kilo',
    'Lima',
  ]
  const file = await buildDocx({
    bodyXml: labels
      .map((label, i) => {
        let run = `<w:r><w:t>${label}</w:t></w:r>`
        if (i === 1) run = `<w:hyperlink w:anchor="LastPage">${run}</w:hyperlink>`
        if (i === labels.length - 1)
          run = `<w:bookmarkStart w:id="1" w:name="LastPage"/>${run}<w:bookmarkEnd w:id="1"/>`
        return `<w:p>${i ? '<w:pPr><w:pageBreakBefore/></w:pPr>' : ''}${run}</w:p>`
      })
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
    // The default exporter serializes the editor root's computed line-break.
    // Read the declaration verbatim because Chromium computes a legacy value
    // on editing hosts that its unprefixed CSS parser does not accept as input.
    const rootLineBreak = await page.evaluate((raw) => {
      const style = new DOMParser()
        .parseFromString(raw, 'text/html')
        .querySelector('.doc')
        ?.getAttribute('style')
      return /(?:^|;)line-break:([^;]+)/.exec(style ?? '')?.[1] ?? 'auto'
    }, html)
    expect(rootLineBreak).toBe(
      await first.evaluate((el) => getComputedStyle(el.closest('.ProseMirror')!).lineBreak),
    )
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

    // A background export mounts only the active group. Its PDF link crosses
    // the group boundary, so its source and destination never coexist on paper.
    const groups = await page.evaluate(async () => {
      const mounted: string[] = []
      const observer = new MutationObserver(() => {
        const pages = Array.from(
          document.querySelectorAll<HTMLElement>('.pagination-preview .pv-page:has(> .pv-sheet)'),
          (el) => el.dataset.pvPage,
        ).join(',')
        if (pages && mounted.at(-1) !== pages) mounted.push(pages)
      })
      observer.observe(document.body, { subtree: true, childList: true })
      try {
        return { ok: await (window as OutputWindow).__exportPdf(), mounted }
      } finally {
        observer.disconnect()
      }
    })
    expect(groups).toEqual({ ok: true, mounted: ['0,1,2,3,4,5,6,7,8,9', '10,11'] })
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
    const groupedTask = getDocument({ data: new Uint8Array(await readFile(join(dir, 'out.pdf'))) })
    try {
      const pdf = await groupedTask.promise
      expect(pdf.numPages).toBe(labels.length)
      const links = (await (await pdf.getPage(2)).getAnnotations()).filter(
        (a) => a.subtype === 'Link',
      )
      expect(links).toHaveLength(1)
      expect(await pdf.getPageIndex(links[0].dest[0])).toBe(labels.length - 1)
    } finally {
      await groupedTask.destroy()
    }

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
    await checkRepeatedPrint(launched.app, page, labels.length)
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
