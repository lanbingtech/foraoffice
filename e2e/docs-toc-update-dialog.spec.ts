import { expect, test } from '@playwright/test'
import { writeFile } from 'node:fs/promises'
import { generateTocFieldXml } from '../packages/docx-engine/src/generate'
import { buildDocx } from '../packages/docx-engine/tests/helpers/build-docx'
import { closeAndSaveVideo, launchShell, waitForPageWithUrl } from './helpers'

for (const entry of ['ribbon', 'context menu', 'F9'] as const) {
  test(`${entry} opens an aligned, stable TOC update dialog`, async () => {
    const labels =
      entry === 'context menu'
        ? { update: '更新目录', pages: '只更新页码', rebuild: '更新整个目录', ok: '确定' }
        : {
            update: 'Update Table',
            pages: 'Update page numbers only',
            rebuild: 'Update entire table',
            ok: 'OK',
          }
    const file = test.info().outputPath('toc-update.docx')
    await writeFile(
      file,
      await buildDocx({
        bodyXml:
          '<w:p><w:r><w:t>Introduction</w:t></w:r></w:p>' +
          generateTocFieldXml([
            { level: 1, text: 'Cached chapter', pageNo: 1, anchor: 'Chapter' },
          ]).join('') +
          '<w:p><w:pPr><w:pStyle w:val="Heading1"/><w:pageBreakBefore/></w:pPr>' +
          '<w:bookmarkStart w:id="1" w:name="Chapter"/><w:r><w:t>Current chapter</w:t></w:r><w:bookmarkEnd w:id="1"/></w:p>',
      }),
    )
    const launched = await launchShell({
      openFile: file,
      onboardingSeen: true,
      lang: entry === 'context menu' ? 'zh' : 'en',
      recordVideo: false,
      videoDir: 'docs-toc-update',
    })
    try {
      const page = await waitForPageWithUrl(launched.app, '://docs/')
      const scroll = page.locator('.editor-scroll')
      const titles = scroll.locator('.doc-toc-title')
      await expect(page.locator('.status-page')).toHaveText(/1.*2/)
      if (entry === 'ribbon') {
        // The ribbon can update the only TOC from outside the field.
        await scroll.getByText('Introduction', { exact: true }).click()
        await page.locator('.ribbon-tab', { hasText: /^References$/ }).click()
        await page.getByRole('button', { name: labels.update, exact: true }).click()
      } else if (entry === 'context menu') {
        await titles.click({ button: 'right' })
        await page.locator('.ctx-menu').getByText(labels.update, { exact: true }).click()
      } else {
        await titles.click()
        await page.keyboard.press('F9')
      }
      const dialog = page.getByRole('dialog', { name: labels.update })
      await expect(dialog).toBeVisible({ timeout: 3000 })
      await expect
        .poll(() =>
          dialog.evaluate((el) => ({
            modal: el.matches(':modal'),
            filter: getComputedStyle(el, '::backdrop').backdropFilter,
          })),
        )
        .toEqual({ modal: true, filter: 'none' })
      const pages = dialog.getByRole('radio', { name: labels.pages })
      await expect(pages).toBeChecked()
      const ok = dialog.getByRole('button', { name: labels.ok, exact: true })
      for (const name of [labels.pages, labels.rebuild]) {
        const radio = dialog.getByRole('radio', { name })
        const row = await radio.evaluate((input: HTMLInputElement) => {
          const label = input.labels![0]
          const range = document.createRange()
          range.selectNodeContents(label.querySelector('span') ?? label.lastChild!)
          const control = input.getBoundingClientRect()
          const text = range.getBoundingClientRect()
          return {
            width: control.width,
            gap: text.left - control.right,
            rowOffset: text.top + text.height / 2 - control.top - control.height / 2,
          }
        })
        expect(row.width).toBeLessThan(24)
        expect(row.gap).toBeGreaterThan(0)
        expect(Math.abs(row.rowOffset)).toBeLessThan(4)
        await radio.hover()
        await ok.hover()
        await page.mouse.move(10, 10)
        await expect(dialog).toBeVisible()
      }
      if (entry !== 'ribbon') {
        const rebuild = dialog.getByRole('radio', { name: labels.rebuild })
        await dialog.getByText(labels.rebuild, { exact: true }).click()
        await expect(rebuild).toBeChecked()
      }
      if (entry === 'F9') await page.keyboard.press('Escape')
      else await ok.click()
      await expect(dialog).toBeHidden()
      await expect(titles).toHaveText(
        entry === 'context menu' ? 'Current chapter' : 'Cached chapter',
      )
      if (entry === 'ribbon') await expect(scroll.locator('.doc-toc-page')).toHaveText('2')
    } finally {
      await closeAndSaveVideo(launched, 'docs-toc-update')
    }
  })
}
