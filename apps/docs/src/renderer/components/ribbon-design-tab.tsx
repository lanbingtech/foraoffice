import { useState } from 'react'
import {
  type HfImage,
  type PictureWatermarkSpec,
  type SectionSettings,
  type ThemeColors,
  type ThemeFonts,
  type Watermark,
  type WatermarkSpec,
} from '@genoffice/docx-engine'
import { WatermarkDialog, type WatermarkPageBox } from './WatermarkDialog'
import { useI18n, type StringKey } from '../i18n/locale'
import {
  IconCaret,
  IconPageBorders,
  IconPageColor,
  IconTheme,
  IconThemeColors,
  IconThemeFonts,
  IconWatermark,
} from './icons'

/** icon size for the big icon-over-label ribbon buttons (slides ribbon parity) */
import { BIG, TabProps, toggleDropdown } from './ribbon-tabs'
import { RibbonColorPalette } from './ribbon-color-palette'
import { PageBorderDialog, type PageBorderScope } from './PageBorderDialog'
import { THEME_COLOR_PRESETS, THEME_FONT_PRESETS, THEME_PRESETS } from '../theme-presets'

const WATERMARK_KEYS: StringKey[] = [
  'ribbonWatermarkConfidential',
  'ribbonWatermarkNoCopy',
  'ribbonWatermarkDraft',
  'ribbonWatermarkSample',
]

interface DesignTabProps extends TabProps {
  pageColor: string | null
  onPageColor: (hex: string | null) => void
  section: SectionSettings | null
  onSection: (next: SectionSettings) => void
  /** Page Border dialog > Apply to: Whole document */
  onPageBorderAll: (props: SectionSettings['pageBorderProps'] | null) => void
  watermark: string | null
  watermarkStyle: Omit<WatermarkSpec, 'text'> | null
  watermarkPicture: PictureWatermarkSpec | null
  /** the saved document's watermark shape, for reopening the dialog on it */
  watermarkDocImage: HfImage | null
  onWatermark: (spec: Watermark | null) => void
  themeFonts: ThemeFonts | null
  onThemeFonts: (fonts: ThemeFonts) => void
  onThemeColors: (colors: ThemeColors) => void
}

export function DesignTab({
  hasDoc,
  dropdown,
  setDropdown,
  pageColor,
  onPageColor,
  section,
  onSection,
  onPageBorderAll,
  watermark,
  watermarkStyle,
  watermarkPicture,
  watermarkDocImage,
  onWatermark,
  themeFonts,
  onThemeFonts,
  onThemeColors,
}: DesignTabProps) {
  const { t, lang } = useI18n()
  const [pageBorderDialog, setPageBorderDialog] = useState(false)
  const applyPageBorder = (
    props: SectionSettings['pageBorderProps'] | null,
    scope: PageBorderScope,
  ) => {
    if (scope === 'whole') return onPageBorderAll(props)
    if (!section) return
    const { pageBorderProps: _drop, ...rest } = section
    onSection(
      props
        ? { ...rest, pageBorder: true, pageBorderProps: props }
        : { ...rest, pageBorder: false },
    )
  }
  const watermarkPresets = [
    ...WATERMARK_KEYS.map((key) => t(key)),
    ...(lang !== 'en' ? ['CONFIDENTIAL', 'DRAFT'] : []),
  ]
  const [watermarkDialogOpen, setWatermarkDialogOpen] = useState(false)
  const watermarkPageBox: WatermarkPageBox | null = section
    ? {
        pageWidthPt: section.pageWidth / 20,
        pageHeightPt: section.pageHeight / 20,
        marginWidthPt: (section.pageWidth - section.marginLeft - section.marginRight) / 20,
        marginHeightPt: (section.pageHeight - section.marginTop - section.marginBottom) / 20,
      }
    : null
  const applyTheme = (preset: (typeof THEME_PRESETS)[number]) => {
    onThemeFonts(preset.fonts)
    onThemeColors(preset.colors)
    setDropdown(() => null)
  }
  const customWatermark = () => {
    setWatermarkDialogOpen(true)
    setDropdown(() => null)
  }
  return (
    <>
      <div className="ribbon-group">
        <div className="ribbon-group-items">
          <div className="rb-split-wrap">
            <button
              className="rb-big"
              disabled={!hasDoc}
              data-tip={t('ribbonThemesTip')}
              onClick={() => toggleDropdown(setDropdown, 'theme')}
            >
              <span className="rb-big-icon">
                <IconTheme size={BIG} />
                <IconCaret />
              </span>
              <span>{t('ribbonThemes')}</span>
            </button>
            {dropdown === 'theme' && (
              <div data-rb-panel="" className="layout-menu">
                {THEME_PRESETS.map((p) => (
                  <button key={p.nameKey} onClick={() => applyTheme(p)}>
                    <span className="theme-accent-row">
                      {['accent1', 'accent2', 'accent3', 'accent4'].map((k) => (
                        <span
                          key={k}
                          className="theme-accent-dot"
                          style={{ background: `#${p.colors[k as 'accent1']}` }}
                        />
                      ))}
                    </span>
                    {t(p.nameKey)}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="rb-split-wrap">
            <button
              className="rb-big"
              disabled={!hasDoc}
              data-tip={t('ribbonThemeFontsTip')}
              onClick={() => toggleDropdown(setDropdown, 'themefonts')}
            >
              <span className="rb-big-icon">
                <IconThemeFonts size={BIG} />
                <IconCaret />
              </span>
              <span>{t('ribbonFonts')}</span>
            </button>
            {dropdown === 'themefonts' && (
              <div data-rb-panel="" className="layout-menu">
                {THEME_FONT_PRESETS.map((p) => (
                  <button
                    key={p.nameKey}
                    className={
                      themeFonts?.minor === p.fonts.minor && themeFonts?.major === p.fonts.major
                        ? 'active'
                        : ''
                    }
                    onClick={() => {
                      onThemeFonts(p.fonts)
                      setDropdown(() => null)
                    }}
                  >
                    {t(p.nameKey)}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="rb-split-wrap">
            <button
              className="rb-big"
              disabled={!hasDoc}
              data-tip={t('ribbonThemeColorsTip')}
              onClick={() => toggleDropdown(setDropdown, 'themecolors')}
            >
              <span className="rb-big-icon">
                <IconThemeColors size={BIG} />
                <IconCaret />
              </span>
              <span>{t('ribbonColors')}</span>
            </button>
            {dropdown === 'themecolors' && (
              <div data-rb-panel="" className="layout-menu">
                {THEME_COLOR_PRESETS.map((p) => (
                  <button
                    key={p.nameKey}
                    onClick={() => {
                      onThemeColors(p.colors)
                      setDropdown(() => null)
                    }}
                  >
                    <span className="theme-accent-row">
                      {['accent1', 'accent2', 'accent3', 'accent4'].map((k) => (
                        <span
                          key={k}
                          className="theme-accent-dot"
                          style={{ background: `#${p.colors[k as 'accent1']}` }}
                        />
                      ))}
                    </span>
                    {t(p.nameKey)}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
        <div className="ribbon-group-label">{t('ribbonGroupDocFormatting')}</div>
      </div>

      <div className="ribbon-sep" />

      <div className="ribbon-group">
        <div className="ribbon-group-items">
          <div className="rb-split-wrap">
            <button
              className="rb-big"
              disabled={!hasDoc}
              data-tip={t('ribbonPageColorTip')}
              onClick={() => toggleDropdown(setDropdown, 'pagecolor')}
            >
              <span className="rb-big-icon rb-big-icon-colored">
                <IconPageColor size={BIG} />
                <span
                  className="rb-color-bar"
                  style={{ background: pageColor ? `#${pageColor}` : '#fff' }}
                />
                <IconCaret />
              </span>
              <span>{t('ribbonPageColor')}</span>
            </button>
            {dropdown === 'pagecolor' && (
              <RibbonColorPalette
                current={pageColor}
                noneLabel={t('ribbonNoColor')}
                onPick={(hex) => {
                  onPageColor(hex)
                  setDropdown(() => null)
                }}
              />
            )}
          </div>
          <div className="rb-split-wrap">
            <button
              className={`rb-big ${watermark || watermarkPicture || watermarkDocImage ? 'active' : ''}`}
              disabled={!hasDoc}
              data-tip={t('ribbonWatermarkTip')}
              onClick={() => toggleDropdown(setDropdown, 'watermark')}
            >
              <span className="rb-big-icon">
                <IconWatermark size={BIG} />
                <IconCaret />
              </span>
              <span>{t('ribbonWatermark')}</span>
            </button>
            {dropdown === 'watermark' && (
              <div data-rb-panel="" className="layout-menu">
                {watermarkPresets.map((text) => (
                  <button
                    key={text}
                    className={watermark === text ? 'active' : ''}
                    onClick={() => {
                      onWatermark(text)
                      setDropdown(() => null)
                    }}
                  >
                    {text}
                  </button>
                ))}
                <button onClick={customWatermark}>{t('ribbonWatermarkCustom')}</button>
                <button
                  className={!watermark && !watermarkPicture && !watermarkDocImage ? 'active' : ''}
                  onClick={() => {
                    onWatermark(null)
                    setDropdown(() => null)
                  }}
                >
                  {t('ribbonWatermarkRemove')}
                </button>
              </div>
            )}
          </div>
          <div className="rb-split-wrap">
            <button
              className={`rb-big ${section?.pageBorder ? 'active' : ''}`}
              disabled={!hasDoc || !section}
              data-tip={t('ribbonPageBordersTip')}
              onClick={() => toggleDropdown(setDropdown, 'pgborders')}
            >
              <span className="rb-big-icon">
                <IconPageBorders size={BIG} />
                <IconCaret />
              </span>
              <span>{t('ribbonPageBorders')}</span>
            </button>
            {dropdown === 'pgborders' && section && (
              <div data-rb-panel="" className="layout-menu">
                <button
                  className={section.pageBorder && !section.pageBorderProps ? 'active' : ''}
                  onClick={() => {
                    const { pageBorderProps: _drop, ...rest } = section
                    onSection({ ...rest, pageBorder: true })
                    setDropdown(() => null)
                  }}
                >
                  {t('ribbonPageBorderBox')}
                </button>
                <button
                  className={!section.pageBorder ? 'active' : ''}
                  onClick={() => {
                    onSection({ ...section, pageBorder: false })
                    setDropdown(() => null)
                  }}
                >
                  {t('ribbonNone')}
                </button>
                <div className="rb-menu-sep" />
                <button
                  onClick={() => {
                    setPageBorderDialog(true)
                    setDropdown(() => null)
                  }}
                >
                  {t('ribbonPageBorderDialog')}
                </button>
              </div>
            )}
          </div>
        </div>
        <div className="ribbon-group-label">{t('ribbonGroupPageBackground')}</div>
      </div>

      {pageBorderDialog && section && (
        <PageBorderDialog
          section={section}
          onApply={applyPageBorder}
          onClose={() => setPageBorderDialog(false)}
        />
      )}
      {watermarkDialogOpen && (
        <WatermarkDialog
          current={{
            text: watermark,
            style: watermarkStyle,
            picture: watermarkPicture,
            docImage: watermarkDocImage,
          }}
          presets={watermarkPresets}
          pageBox={watermarkPageBox}
          onApply={onWatermark}
          onClose={() => setWatermarkDialogOpen(false)}
        />
      )}
    </>
  )
}

/* ================= Layout ================= */
