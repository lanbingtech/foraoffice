import { useLayoutEffect, useRef, useState } from 'react'
import { defaultTocSettings, type smartTocHeadings, type TocSettings } from '../editor/toc-fields'
import { useI18n } from '../i18n/locale'
import { useModalKeys } from './modal-keys'

const english = {
  automatic: 'Automatic Table',
  smart: 'Detect headings',
  smartEmpty: 'No headings detected',
  manual: 'Manual Table',
  custom: 'Custom Table of Contents',
  markEntry: 'Mark Table Entry',
  manualEntry: 'Type chapter title',
  pagesOnly: 'Update page numbers only',
  entire: 'Update entire table',
  remove: 'Remove Table of Contents',
  select: 'Place the cursor in the table of contents you want to change.',
  first: 'From level',
  last: 'Through level',
  styles: 'Style names and levels',
  scope: 'Bookmark range',
  entries: 'Table entry fields',
  entryId: 'Entry identifier',
  outline: 'Include outline levels',
  hyperlinks: 'Use hyperlinks',
  pages: 'Show page numbers',
  align: 'Right-align page numbers',
  leader: 'Tab leader',
  none: 'None',
  dot: 'Dots',
  hyphen: 'Dashes',
  underscore: 'Solid',
}

const chinese: Record<keyof typeof english, string> = {
  automatic: '自动目录',
  smart: '识别标题生成目录',
  smartEmpty: '未识别到标题',
  manual: '手动目录',
  custom: '自定义目录',
  markEntry: '标记目录项',
  manualEntry: '键入章节标题',
  pagesOnly: '只更新页码',
  entire: '更新整个目录',
  remove: '删除目录',
  select: '请将光标放在要操作的目录中。',
  first: '起始级别',
  last: '结束级别',
  styles: '样式名与级别',
  scope: '书签范围',
  entries: '目录项域',
  entryId: '目录项标识',
  outline: '使用大纲级别',
  hyperlinks: '使用超链接',
  pages: '显示页码',
  align: '页码右对齐',
  leader: '制表符前导符',
  none: '无',
  dot: '点线',
  hyphen: '虚线',
  underscore: '实线',
}

export function useTocLabels() {
  const { lang } = useI18n()
  return lang === 'zh' ? chinese : english
}

export function SmartTocDialog({
  candidates,
  onInsert,
  onClose,
}: {
  candidates: ReturnType<typeof smartTocHeadings>
  onInsert(headings: ReturnType<typeof smartTocHeadings>): void
  onClose(): void
}) {
  const { t } = useI18n()
  const labels = useTocLabels()
  const modalKeys = useModalKeys(onClose)
  const [included, setIncluded] = useState(() => new Set(candidates.map(({ pos }) => pos)))
  return (
    <div
      className="modal-backdrop"
      ref={modalKeys.ref}
      onKeyDown={modalKeys.onKeyDown}
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <form
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label={labels.smart}
        onSubmit={(event) => {
          event.preventDefault()
          onInsert(candidates.filter(({ pos }) => included.has(pos)))
          onClose()
        }}
      >
        <h2>{labels.smart}</h2>
        {candidates.map(({ pos, text }) => (
          <label key={pos}>
            <input
              type="checkbox"
              checked={included.has(pos)}
              onChange={(event) => {
                const checked = event.target.checked
                setIncluded((previous) => {
                  const next = new Set(previous)
                  if (checked) next.add(pos)
                  else next.delete(pos)
                  return next
                })
              }}
            />
            {text}
          </label>
        ))}
        {!candidates.length && <p>{labels.smartEmpty}</p>}
        <div className="modal-actions">
          <button type="button" className="btn-ghost" onClick={onClose}>
            {t('appCancel')}
          </button>
          <button type="submit" className="btn-primary" disabled={!included.size}>
            {t('appOk')}
          </button>
        </div>
      </form>
    </div>
  )
}

export function TocUpdateDialog({
  onUpdate,
  onClose,
}: {
  onUpdate(mode: 'pages' | 'rebuild'): void
  onClose(): void
}) {
  const { t } = useI18n()
  const labels = useTocLabels()
  const dialog = useRef<HTMLDialogElement>(null)
  const [mode, setMode] = useState<'pages' | 'rebuild'>('pages')
  useLayoutEffect(() => {
    const panel = dialog.current
    panel?.showModal()
    return () => panel?.close()
  }, [])
  const close = () => {
    dialog.current?.close()
    onClose()
  }
  return (
    <dialog
      className="toc-update-dialog"
      ref={dialog}
      aria-label={t('ribbonTocUpdate')}
      onCancel={(event) => {
        event.preventDefault()
        close()
      }}
      onKeyDown={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.target === event.currentTarget && close()}
    >
      <form
        className="modal"
        onSubmit={(event) => {
          event.preventDefault()
          close()
          onUpdate(mode)
        }}
      >
        <h2>{t('ribbonTocUpdate')}</h2>
        <label>
          <input
            type="radio"
            name="toc-update"
            checked={mode === 'pages'}
            onChange={() => setMode('pages')}
          />
          {labels.pagesOnly}
        </label>
        <label>
          <input
            type="radio"
            name="toc-update"
            checked={mode === 'rebuild'}
            onChange={() => setMode('rebuild')}
          />
          {labels.entire}
        </label>
        <div className="modal-actions">
          <button type="button" className="btn-ghost" onClick={close}>
            {t('appCancel')}
          </button>
          <button type="submit" className="btn-primary">
            {t('appOk')}
          </button>
        </div>
      </form>
    </dialog>
  )
}

export function TocDialog({
  onInsert,
  onClose,
}: {
  onInsert(settings: TocSettings): void
  onClose(): void
}) {
  const { t } = useI18n()
  const labels = useTocLabels()
  const modalKeys = useModalKeys(onClose)
  const [settings, setSettings] = useState(defaultTocSettings)
  const set = <K extends keyof TocSettings>(key: K, value: TocSettings[K]) =>
    setSettings((previous) => ({ ...previous, [key]: value }))
  const checked = (
    key: 'useEntryFields' | 'useOutline' | 'hyperlinks' | 'pageNumbers' | 'alignPage',
    label: string,
    disabled = false,
  ) => (
    <label>
      <input
        type="checkbox"
        checked={settings[key]}
        disabled={disabled}
        onChange={(event) => set(key, event.target.checked)}
      />
      {label}
    </label>
  )
  const levels = Array.from({ length: 9 }, (_, index) => index + 1)
  const level = (key: 'firstLevel' | 'lastLevel', label: string) => (
    <label>
      {label}
      <select value={settings[key]} onChange={(event) => set(key, Number(event.target.value))}>
        {levels.map((value) => (
          <option key={value}>{value}</option>
        ))}
      </select>
    </label>
  )
  const leaders = ['none', 'dot', 'hyphen', 'underscore'] as const
  return (
    <div
      className="modal-backdrop"
      ref={modalKeys.ref}
      onKeyDown={modalKeys.onKeyDown}
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <form
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label={labels.custom}
        onSubmit={(event) => {
          event.preventDefault()
          if (settings.firstLevel <= settings.lastLevel) {
            onInsert(settings)
            onClose()
          }
        }}
      >
        <h2>{labels.custom}</h2>
        {level('firstLevel', labels.first)}
        {level('lastLevel', labels.last)}
        <label>
          {labels.styles}
          <input
            value={settings.styles}
            placeholder="Style,1"
            onChange={(event) => set('styles', event.target.value)}
          />
        </label>
        <label>
          {labels.scope}
          <input value={settings.scope} onChange={(event) => set('scope', event.target.value)} />
        </label>
        {checked('useOutline', labels.outline)}
        {checked('useEntryFields', labels.entries)}
        {settings.useEntryFields && (
          <label>
            {labels.entryId}
            <input
              value={settings.entryId}
              onChange={(event) => set('entryId', event.target.value)}
            />
          </label>
        )}
        {checked('hyperlinks', labels.hyperlinks)}
        {checked('pageNumbers', labels.pages)}
        {checked('alignPage', labels.align, !settings.pageNumbers)}
        <label>
          {labels.leader}
          <select
            value={settings.leader}
            disabled={!settings.pageNumbers || !settings.alignPage}
            onChange={(event) => set('leader', event.target.value as (typeof leaders)[number])}
          >
            {leaders.map((value) => (
              <option key={value} value={value}>
                {labels[value]}
              </option>
            ))}
          </select>
        </label>
        <div className="modal-actions">
          <button type="button" className="btn-ghost" onClick={onClose}>
            {t('appCancel')}
          </button>
          <button
            type="submit"
            className="btn-primary"
            disabled={settings.firstLevel > settings.lastLevel}
          >
            {t('appOk')}
          </button>
        </div>
      </form>
    </div>
  )
}
