import { expect, test } from '@playwright/test'
import { writeFile } from 'node:fs/promises'
import { buildDocx } from '../packages/docx-engine/tests/helpers/build-docx'
import { closeAndSaveVideo, launchShell, waitForPageWithUrl } from './helpers'

test('opens an unmounted bookmarked heading after a rename and applies every wheel notch', async () => {
  const text = (value: string) => '<w:r><w:t>' + value + '</w:t></w:r>'
  const p = (value: string, props = '') => '<w:p>' + props + text(value) + '</w:p>'
  const pageBreak = '<w:pPr><w:pageBreakBefore/></w:pPr>'
  const file = test.info().outputPath('bookmarked-heading.docx')
  await writeFile(
    file,
    await buildDocx({
      bodyXml:
        '<w:p><w:pPr><w:pStyle w:val="TOC1"/></w:pPr><w:hyperlink w:anchor="_TocDestination">' +
        text('Previous chapter title') +
        '<w:r><w:tab/></w:r>' +
        text('2') +
        '</w:hyperlink></w:p>' +
        p('Previous chapter title', '<w:pPr><w:pStyle w:val="Heading1"/></w:pPr>') +
        Array.from({ length: 7 }, (_, i) => p('Intervening page ' + i, pageBreak)).join('') +
        '<w:p><w:pPr><w:pStyle w:val="Heading1"/><w:pageBreakBefore/></w:pPr>' +
        '<w:bookmarkStart w:id="1" w:name="_TocDestination"/>' +
        text('Renamed target chapter') +
        '<w:bookmarkEnd w:id="1"/></w:p>',
    }),
  )
  const app = await launchShell({
    openFile: file,
    onboardingSeen: true,
    recordVideo: false,
    videoDir: 'docs-toc-navigation',
  })
  try {
    const page = await waitForPageWithUrl(app.app, '://docs/')
    const scroller = page.locator('.editor-scroll')
    const target = scroller.getByRole('heading', { name: 'Renamed target chapter' })
    await expect(scroller.locator('[data-model-viewport]')).toHaveAttribute('aria-busy', 'false')
    await expect(target).toHaveCount(0)
    await scroller
      .locator('.doc-toc-title')
      .click({ modifiers: [process.platform === 'darwin' ? 'Meta' : 'Control'] })
    await expect(target).toBeInViewport()

    const zoom = page.locator('.zoom-value')
    const before = parseInt(await zoom.innerText(), 10)
    await scroller.evaluate((el) => {
      const bounds = el.getBoundingClientRect()
      for (let i = 0; i < 16; i++) {
        el.dispatchEvent(
          new WheelEvent('wheel', {
            bubbles: true,
            cancelable: true,
            ctrlKey: true,
            deltaY: -120,
            clientX: bounds.left + bounds.width / 2,
            clientY: bounds.top + bounds.height / 2,
          }),
        )
      }
    })
    await expect(zoom).toHaveText(Math.min(before + 160, 500) + '%')
  } finally {
    await closeAndSaveVideo(app, 'docs-toc-navigation')
  }
})
