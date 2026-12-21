// Modified for ForaOffice from GenOffice v0.12.852.
import { getDocsHost } from '../host/docs-host'
import { useState } from 'react'
import type { Editor } from '@tiptap/core'
import type { ZoteroCommand } from '../../shared/ipc'
import {
  bibliographyLine,
  citationText,
  generateCaptionXml,
  generateIndexFieldXml,
  type Block,
  type SourceInfo,
} from '@genoffice/docx-engine'
import { Dropdown } from '@genoffice/ui/editor'
import { PromptModal } from './PromptModal'
import {
  applySmartTocHeadings,
  editToc,
  insertToc,
  smartTocHeadings,
  type TocAction,
  type TocPages,
  type TocSettings,
} from '../editor/toc-fields'
import { SmartTocDialog, TocDialog, useTocLabels } from './TocDialog'
import { isPhasedContentPending, waitForFullContent } from '../phased-content'
import { useI18n, type StringKey } from '../i18n/locale'
import {
  IconBook,
  IconCaption,
  IconCaret,
  IconCitation,
  IconEndnote,
  IconFootnote,
  IconIndex,
  IconRefresh,
  IconToc,
} from './icons'

/** icon size for the big icon-over-label ribbon buttons (slides ribbon parity) */
import { BIG, TabProps, toggleDropdown } from './ribbon-tabs'

function xmlOfNode(node: { attrs: Record<string, unknown> }, blocks: Block[]) {
  if (node.attrs.genXml) return String(node.attrs.genXml)
  const index = node.attrs.docxIndex
  return index == null ? '' : (blocks.find((block) => block.docxIndex === index)?.originalXml ?? '')
}

const CAPTION_LABEL_KEYS = [
  'ribbonCaptionFigure',
  'ribbonCaptionTable',
  'ribbonCaptionEquation',
] as const

/** Caption labels are i18n strings interpolated into the SEQ matcher below.
 * A label containing `(`, `+`, `.` or `$` (locale-dependent) would either
 * throw from `new RegExp` - crashing the dialog, whose placeholder calls
 * `nextNumber` on every render - or silently miscount fields. Escape the
 * metacharacters (same set as the find bar's escapeRe) so labels count
 * literally. */
export const escapeReLiteral = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Caption dialog: label + optional description, numbered by existing SEQ fields */
function CaptionModal({
  editor,
  blocks,
  onClose,
}: {
  editor: Editor
  blocks: Block[]
  onClose: () => void
}) {
  const { t } = useI18n()
  const CAPTION_LABELS = CAPTION_LABEL_KEYS.map((k) => t(k))
  const [label, setLabel] = useState<string>(() => t(CAPTION_LABEL_KEYS[0]))
  const [text, setText] = useState('')

  const nextNumber = (lbl: string): number => {
    let count = 0
    const re = new RegExp(`SEQ\\s+${escapeReLiteral(lbl)}[\\s\\\\]`)
    editor.state.doc.forEach((node) => {
      if (node.type.name !== 'docProtected') return
      if (re.test(xmlOfNode(node as never, blocks))) count += 1
    })
    return count + 1
  }

  const insert = () => {
    const number = nextNumber(label)
    const xml = generateCaptionXml(label, number, text.trim())
    const display = `${label} ${number}${text.trim() ? ` ${text.trim()}` : ''}`
    editor
      .chain()
      .focus()
      .insertContent({
        type: 'docProtected',
        attrs: {
          docxIndex: null,
          blockType: 'passthrough',
          label: t('ribbonCaption'),
          genXml: xml,
          fieldDisplay: { kind: 'text', left: display },
        },
      } as never)
      .run()
    onClose()
  }

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal">
        <h2>{t('ribbonCaptionInsertTitle')}</h2>
        <label>
          {t('ribbonCaptionLabel')}
          <Dropdown
            value={label}
            ariaLabel={t('ribbonCaptionLabel')}
            options={CAPTION_LABELS.map((l) => ({ value: l, label: l }))}
            onPick={setLabel}
          />
        </label>
        <label>
          {t('ribbonCaption')}
          <input
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder={t('ribbonCaptionPh', { label, n: nextNumber(label) })}
            onKeyDown={(e) => e.key === 'Enter' && insert()}
          />
        </label>
        <div className="modal-actions">
          <button className="btn-ghost" onClick={onClose}>
            {t('ribbonCancel')}
          </button>
          <button className="btn-primary" onClick={insert}>
            {t('ribbonInsert')}
          </button>
        </div>
      </div>
    </div>
  )
}

const SOURCE_TYPES: Array<{ key: string; nameKey: StringKey }> = [
  { key: 'Book', nameKey: 'ribbonSourceBook' },
  { key: 'JournalArticle', nameKey: 'ribbonSourceJournal' },
  { key: 'InternetSite', nameKey: 'ribbonSourceWebsite' },
  { key: 'Report', nameKey: 'ribbonSourceReport' },
  { key: 'Misc', nameKey: 'ribbonSourceMisc' },
]

/** Create Source dialog for the citation manager */
function SourceModal({
  sources,
  onAdd,
  onClose,
}: {
  sources: SourceInfo[]
  onAdd: (source: SourceInfo) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const [type, setType] = useState('Book')
  const [author, setAuthor] = useState('')
  const [title, setTitle] = useState('')
  const [year, setYear] = useState('')
  const [publisher, setPublisher] = useState('')
  const [url, setUrl] = useState('')

  const add = () => {
    if (!title.trim()) return
    // unique tag derived from author/title initials + year
    const base = (author.trim() || title.trim()).replace(/[\s,，、]+/g, '').slice(0, 8) || 'Src'
    let tag = `${base}${year.trim()}`
    let n = 1
    while (sources.some((s) => s.tag === tag)) tag = `${base}${year.trim()}_${++n}`
    onAdd({
      tag,
      type,
      author: author.trim(),
      title: title.trim(),
      year: year.trim(),
      ...(publisher.trim() ? { publisher: publisher.trim() } : {}),
      ...(url.trim() ? { url: url.trim() } : {}),
    })
    onClose()
  }

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal">
        <h2>{t('ribbonSourceCreateTitle')}</h2>
        <label>
          {t('ribbonSourceType')}
          <Dropdown
            value={type}
            ariaLabel={t('ribbonSourceType')}
            options={SOURCE_TYPES.map((s) => ({ value: s.key, label: t(s.nameKey) }))}
            onPick={setType}
          />
        </label>
        <label>
          {t('ribbonSourceAuthor')}
          <input
            value={author}
            onChange={(e) => setAuthor(e.target.value)}
            placeholder={t('ribbonSourceAuthorPh')}
          />
        </label>
        <label>
          {t('ribbonSourceTitle')}
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t('ribbonSourceTitlePh')}
          />
        </label>
        <label>
          {t('ribbonSourceYear')}
          <input value={year} onChange={(e) => setYear(e.target.value)} placeholder="2026" />
        </label>
        <label>
          {type === 'JournalArticle'
            ? t('ribbonSourceJournalName')
            : type === 'InternetSite'
              ? t('ribbonSourceSiteName')
              : t('ribbonSourcePublisher')}
          <input value={publisher} onChange={(e) => setPublisher(e.target.value)} />
        </label>
        {type === 'InternetSite' && (
          <label>
            URL
            <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…" />
          </label>
        )}
        <div className="modal-actions">
          <button className="btn-ghost" onClick={onClose}>
            {t('ribbonCancel')}
          </button>
          <button className="btn-primary" disabled={!title.trim()} onClick={add}>
            {t('ribbonAdd')}
          </button>
        </div>
      </div>
    </div>
  )
}

interface ReferencesTabProps extends TabProps {
  blocks: Block[]
  onInsertNote: (kind: 'footnote' | 'endnote') => void
  sources: SourceInfo[]
  /** footnotes/endnotes hold Zotero citation fields the bridge cannot see yet */
  zoteroNoteFields?: boolean
  onAddSource: (source: SourceInfo) => void
  headingPages?: TocPages
}

export function ReferencesTab({
  editor,
  hasDoc,
  blocks,
  dropdown,
  setDropdown,
  onInsertNote,
  sources,
  zoteroNoteFields,
  onAddSource,
  headingPages,
}: ReferencesTabProps) {
  const { t } = useI18n()
  const tocLabels = useTocLabels()
  const [tocDialog, setTocDialog] = useState(false)
  const [smartToc, setSmartToc] = useState<{
    document: Editor['state']['doc']
    candidates: ReturnType<typeof smartTocHeadings>
  } | null>(null)
  const [captionOpen, setCaptionOpen] = useState(false)
  const [sourceOpen, setSourceOpen] = useState(false)
  const [zoteroBusy, setZoteroBusy] = useState<ZoteroCommand | null>(null)

  const runZotero = async (command: ZoteroCommand) => {
    if (zoteroBusy) return
    setDropdown(() => null)
    // every command lets Zotero rebuild the bibliography from the fields it can see;
    // note citations are not among them yet, so their works would silently drop out
    if (zoteroNoteFields) {
      window.alert(t('zoteroNoteFieldsUnsupported'))
      return
    }
    setZoteroBusy(command)
    try {
      const result = await getDocsHost().zoteroCommand(command)
      if (!result.ok) {
        console.error('Zotero integration failed', result.error)
        window.alert(
          t(
            result.errorCode === 'connection-refused'
              ? 'zoteroConnectionError'
              : 'zoteroOperationError',
          ),
        )
      }
    } catch (error) {
      console.error('Zotero integration failed', error)
      window.alert(t('zoteroOperationError'))
    } finally {
      setZoteroBusy(null)
    }
  }

  const tocConfig = {
    originals: blocks,
    styles: editor.storage.listNumbering?.styles,
    pages: headingPages,
    label: t('ribbonTocFieldLabel'),
  }
  const addToc = async (settings?: TocSettings, smart?: ReturnType<typeof smartTocHeadings>) => {
    setDropdown(() => null)
    if (isPhasedContentPending()) await waitForFullContent()
    if (editor.isDestroyed || !editor.isEditable) return
    const { state, view } = editor
    const selection = state.selection.$from
    const at = selection.depth ? selection.before(1) : selection.pos
    const tr = state.tr
    if (smart && state.doc === smartToc?.document) applySmartTocHeadings(tr, smart)
    else if (smart) return
    if (!insertToc(tr, at, tocConfig, settings)) {
      window.alert(t('ribbonTocNoHeadings'))
      return
    }
    view.dispatch(tr)
    editor.commands.focus()
  }
  const addManualToc = () => {
    setDropdown(() => null)
    editor
      .chain()
      .focus()
      .insertContent([
        {
          type: 'docParagraph',
          attrs: { styleId: 'TOCHeading' },
          content: [{ type: 'text', text: t('ribbonToc') }],
        },
        ...[1, 2, 3].map((index) => ({
          type: 'docParagraph',
          content: [{ type: 'text', text: tocLabels.manualEntry + ' ' + index }],
        })),
      ])
      .run()
  }
  const changeToc = async (action: TocAction) => {
    setDropdown(() => null)
    if (isPhasedContentPending()) await waitForFullContent()
    if (editor.isDestroyed || !editor.isEditable) return
    const tr = editor.state.tr
    if (!editToc(tr, tocConfig, action)) {
      window.alert(tocLabels.select)
      return
    }
    if (tr.docChanged) editor.view.dispatch(tr)
    editor.commands.focus()
  }

  const insertCitation = (source: SourceInfo) => {
    editor
      .chain()
      .focus()
      .insertContent({ type: 'text', text: citationText(source) } as never)
      .run()
    setDropdown(() => null)
  }

  const insertBibliography = () => {
    if (sources.length === 0) {
      window.alert(t('ribbonNoSources'))
      return
    }
    const nodes: Array<Record<string, unknown>> = [
      {
        type: 'docHeading',
        attrs: { docxIndex: null, styleId: null, aiChanged: false, level: 1 },
        content: [{ type: 'text', text: t('ribbonBibliographyHeading') }],
      },
      ...sources.map((s) => ({
        type: 'docParagraph',
        attrs: { docxIndex: null, styleId: null, aiChanged: false },
        content: [{ type: 'text', text: bibliographyLine(s) }],
      })),
    ]
    editor
      .chain()
      .focus()
      .insertContent(nodes as never)
      .run()
    setDropdown(() => null)
  }

  const [xePrompt, setXePrompt] = useState<{ initial: string; at: number; toc?: boolean } | null>(
    null,
  )

  const markIndexEntry = (toc = false) => {
    const { from, to } = editor.state.selection
    setXePrompt({ initial: editor.state.doc.textBetween(from, to, ' ').trim(), at: to, toc })
  }

  const submitIndexEntry = (term: string) => {
    if (!xePrompt) return
    editor
      .chain()
      .focus()
      .insertContentAt(Math.min(xePrompt.at, editor.state.doc.content.size), {
        type: 'docXeMark',
        attrs: xePrompt.toc
          ? { tcInstruction: ' TC "' + term.replace(/"/g, '') + '" \\l 1 ' }
          : { term },
      } as never)
      .run()
  }

  const insertIndex = () => {
    const terms: string[] = []
    editor.state.doc.descendants((node) => {
      if (node.type.name === 'docXeMark' && !node.attrs.tcInstruction)
        terms.push(String(node.attrs.term))
    })
    if (terms.length === 0) {
      window.alert(t('ribbonNoIndexEntries'))
      return
    }
    const unique = [...new Set(terms.map((t) => t.trim()).filter(Boolean))].sort((a, b) =>
      a.localeCompare(b, 'zh-CN'),
    )
    const nodes = generateIndexFieldXml(unique).map((xml, i) => ({
      type: 'docProtected',
      attrs: {
        docxIndex: null,
        blockType: 'passthrough',
        label: t('ribbonIndexFieldLabel'),
        genXml: xml,
        fieldDisplay: { kind: 'tocLine', left: unique[i], right: '', level: 1 },
      },
    }))
    editor
      .chain()
      .focus()
      .insertContent(nodes as never)
      .run()
  }

  return (
    <>
      <div className="ribbon-group">
        <div className="ribbon-group-items">
          <button
            className="rb-big"
            disabled={!hasDoc || zoteroBusy !== null}
            data-tip={t('zoteroCitationTip')}
            onClick={() => void runZotero('addEditCitation')}
          >
            <span className="rb-big-icon">
              <IconCitation size={BIG} />
            </span>
            <span>{t('zoteroCitation')}</span>
          </button>
          <button
            className="rb-big"
            disabled={!hasDoc || zoteroBusy !== null}
            data-tip={t('zoteroBibliographyTip')}
            onClick={() => void runZotero('addEditBibliography')}
          >
            <span className="rb-big-icon">
              <IconBook size={BIG} />
            </span>
            <span>{t('zoteroBibliography')}</span>
          </button>
          <button
            className="rb-big"
            disabled={!hasDoc || zoteroBusy !== null}
            data-tip={t('zoteroRefreshTip')}
            onClick={() => void runZotero('refresh')}
          >
            <span className="rb-big-icon">
              <IconRefresh size={BIG} />
            </span>
            <span>{t('zoteroRefresh')}</span>
          </button>
          <div className="rb-split-wrap">
            <button
              className="rb-big"
              disabled={!hasDoc || zoteroBusy !== null}
              data-tip={t('zoteroDocumentSettingsTip')}
              onClick={() => toggleDropdown(setDropdown, 'zotero-settings')}
            >
              <span className="rb-big-icon">
                <IconCitation size={BIG} />
                <IconCaret />
              </span>
              <span>{t('zoteroDocumentSettings')}</span>
            </button>
            {dropdown === 'zotero-settings' && (
              <div data-rb-panel="" className="layout-menu">
                <button onClick={() => void runZotero('setDocPrefs')}>
                  {t('zoteroDocumentPreferences')}
                </button>
                <button onClick={() => void runZotero('removeCodes')}>
                  {t('zoteroRemoveCodes')}
                </button>
              </div>
            )}
          </div>
        </div>
        <div className="ribbon-group-label">{t('zoteroGroup')}</div>
      </div>

      <div className="ribbon-sep" />

      <div className="ribbon-group">
        <div className="ribbon-group-items">
          <div className="rb-split-wrap">
            <button
              className="rb-big"
              disabled={!hasDoc}
              data-tip={t('ribbonTocTip')}
              onClick={() => toggleDropdown(setDropdown, 'tocInsert')}
            >
              <span className="rb-big-icon">
                <IconToc size={BIG} />
                <IconCaret />
              </span>
              <span>{t('ribbonToc')}</span>
            </button>
            {dropdown === 'tocInsert' && (
              <div data-rb-panel="" className="layout-menu">
                <button onClick={() => addToc()}>{tocLabels.automatic}</button>
                <button
                  onClick={() => {
                    setDropdown(() => null)
                    const document = editor.state.doc
                    setSmartToc({ document, candidates: smartTocHeadings(document) })
                  }}
                >
                  {tocLabels.smart}
                </button>
                <button onClick={addManualToc}>{tocLabels.manual}</button>
                <button
                  onClick={() => {
                    setDropdown(() => null)
                    markIndexEntry(true)
                  }}
                >
                  {tocLabels.markEntry}
                </button>
                <button
                  onClick={() => {
                    setDropdown(() => null)
                    setTocDialog(true)
                  }}
                >
                  {tocLabels.custom}
                </button>
              </div>
            )}
          </div>
          <div className="rb-split-wrap">
            <button
              className="rb-big"
              disabled={!hasDoc}
              data-tip={t('ribbonTocUpdateTip')}
              onClick={() => toggleDropdown(setDropdown, 'tocUpdate')}
            >
              <span className="rb-big-icon">
                <IconRefresh size={BIG} />
                <IconCaret />
              </span>
              <span>{t('ribbonTocUpdate')}</span>
            </button>
            {dropdown === 'tocUpdate' && (
              <div data-rb-panel="" className="layout-menu">
                <button onClick={() => changeToc('pages')}>{tocLabels.pagesOnly}</button>
                <button onClick={() => changeToc('rebuild')}>{tocLabels.entire}</button>
                <button onClick={() => changeToc('remove')}>{tocLabels.remove}</button>
              </div>
            )}
          </div>
          {tocDialog && <TocDialog onClose={() => setTocDialog(false)} onInsert={addToc} />}
          {smartToc && (
            <SmartTocDialog
              candidates={smartToc.candidates}
              onClose={() => setSmartToc(null)}
              onInsert={(headings) => void addToc(undefined, headings)}
            />
          )}
        </div>
        <div className="ribbon-group-label">{t('ribbonToc')}</div>
      </div>

      <div className="ribbon-sep" />

      <div className="ribbon-group">
        <div className="ribbon-group-items">
          <button
            className="rb-big"
            disabled={!hasDoc}
            data-tip={t('ribbonFootnoteTip')}
            onClick={() => onInsertNote('footnote')}
          >
            <span className="rb-big-icon">
              <IconFootnote size={BIG} />
            </span>
            <span>{t('ribbonFootnote')}</span>
          </button>
          <button
            className="rb-big"
            disabled={!hasDoc}
            data-tip={t('ribbonEndnoteTip')}
            onClick={() => onInsertNote('endnote')}
          >
            <span className="rb-big-icon">
              <IconEndnote size={BIG} />
            </span>
            <span>{t('ribbonEndnote')}</span>
          </button>
        </div>
        <div className="ribbon-group-label">{t('ribbonGroupFootnotes')}</div>
      </div>

      <div className="ribbon-sep" />

      <div className="ribbon-group">
        <div className="ribbon-group-items">
          <div className="rb-split-wrap">
            <button
              className="rb-big"
              disabled={!hasDoc}
              data-tip={t('ribbonCitationTip')}
              onClick={() => toggleDropdown(setDropdown, 'citation')}
            >
              <span className="rb-big-icon">
                <IconCitation size={BIG} />
                <IconCaret />
              </span>
              <span>{t('ribbonCitation')}</span>
            </button>
            {dropdown === 'citation' && (
              <div data-rb-panel="" className="layout-menu">
                {sources.map((s) => (
                  <button key={s.tag} data-tip={s.title} onClick={() => insertCitation(s)}>
                    {citationText(s)} {s.title.slice(0, 12)}
                  </button>
                ))}
                <button
                  onClick={() => {
                    setSourceOpen(true)
                    setDropdown(() => null)
                  }}
                >
                  {t('ribbonAddNewSource')}
                </button>
              </div>
            )}
          </div>
          <button
            className="rb-big"
            disabled={!hasDoc}
            data-tip={t('ribbonBibliographyTip')}
            onClick={insertBibliography}
          >
            <span className="rb-big-icon">
              <IconBook size={BIG} />
            </span>
            <span>{t('ribbonBibliography')}</span>
          </button>
          <button
            className="rb-big"
            disabled={!hasDoc}
            data-tip={t('ribbonCaptionTip')}
            onClick={() => setCaptionOpen(true)}
          >
            <span className="rb-big-icon">
              <IconCaption size={BIG} />
            </span>
            <span>{t('ribbonCaption')}</span>
          </button>
          <div className="rb-split-wrap">
            <button
              className="rb-big"
              disabled={!hasDoc}
              data-tip={t('ribbonIndexTip')}
              onClick={() => toggleDropdown(setDropdown, 'index')}
            >
              <span className="rb-big-icon">
                <IconIndex size={BIG} />
                <IconCaret />
              </span>
              <span>{t('ribbonIndex')}</span>
            </button>
            {dropdown === 'index' && (
              <div data-rb-panel="" className="layout-menu">
                <button
                  onClick={() => {
                    markIndexEntry()
                    setDropdown(() => null)
                  }}
                >
                  {t('ribbonMarkEntry')}
                </button>
                <button
                  onClick={() => {
                    insertIndex()
                    setDropdown(() => null)
                  }}
                >
                  {t('ribbonInsertIndex')}
                </button>
              </div>
            )}
          </div>
        </div>
        <div className="ribbon-group-label">{t('ribbonGroupCitationsIndex')}</div>
      </div>

      {captionOpen && (
        <CaptionModal editor={editor} blocks={blocks} onClose={() => setCaptionOpen(false)} />
      )}
      {sourceOpen && (
        <SourceModal sources={sources} onAdd={onAddSource} onClose={() => setSourceOpen(false)} />
      )}
      {xePrompt && (
        <PromptModal
          title={xePrompt.toc ? tocLabels.markEntry : t('ribbonMarkEntryTitle')}
          placeholder={t('ribbonMarkEntryPh')}
          initial={xePrompt.initial}
          onSubmit={submitIndexEntry}
          onClose={() => setXePrompt(null)}
        />
      )}
    </>
  )
}

/* ================= Review ================= */
