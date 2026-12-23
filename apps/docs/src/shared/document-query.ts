import type { IMAGE_POSITION_BASES } from './op-contracts'

/** Revision-scoped address, valid only in its issuing live document generation. */
export interface DocsEngineTarget {
  kind?:
    | 'block'
    | 'paragraph'
    | 'run'
    | 'cell'
    | 'image'
    | 'shape'
    | 'section'
    | 'header'
    | 'footer'
    | 'textbox'
    | 'storyParagraph'
    | 'storyRun'
  documentId: string
  revision: number
  range: { from: number; to: number }
  /** A character range inside the addressed paragraph, in the same coordinate system. */
  textRange?: { from: number; to: number }
  objectIndex?: number
  /** Extent of a body textbox's carrier; story positions are local to the textbox. */
  storyCarrier?: { from: number; to: number }
  storyScope?: 'section' | 'shared'
  expectedType: string
  expectedHtml?: string
  cell?: { row: number; col: number }
  address?: {
    section: number
    kind?: 'header' | 'footer'
    view?: 'default' | 'first' | 'even'
    textboxIndex?: number
  }
}

export interface DocsImagePageRect {
  /** One-based rendered page number. */
  pageNumber: number
  leftPx: number
  topPx: number
  widthPx: number
  heightPx: number
}

export interface DocsImageLayout {
  /** Saved layout extents in CSS px, before zoom, rotation or viewport fitting. */
  widthPx: number | null
  heightPx: number | null
  unit: 'px'
  mode: 'inline' | 'floating'
  wrap: string | null
  /** Standalone paragraph alignment, separate from floating anchor alignment. */
  align: 'left' | 'center' | 'right' | null
  rotationDegrees?: number
  flipHorizontal?: boolean
  flipVertical?: boolean
  zOrder?: number
  /** Optional basis presets for floating layout. Check supportedOperations for write access. */
  positionBases?: ReadonlyArray<(typeof IMAGE_POSITION_BASES)[number]>
  /** Rendered bounding box in CSS px from the physical page's top-left at 100% zoom.
   * Null if no current paginated view has a measurable box for this occurrence. */
  pageRect?: DocsImagePageRect | null
  position: {
    horizontal: {
      relativeTo: string
      offsetPx: number | null
      alignment: 'left' | 'center' | 'right' | null
    }
    vertical: {
      relativeTo: string
      offsetPx: number | null
      alignment: 'top' | 'center' | 'bottom' | null
    }
  } | null
}

export interface DocsQueryItem {
  target: DocsEngineTarget
  type: string
  blockIndex: number
  html: string
  complete: boolean
  supportedOperations: string[]
  format?: {
    specialIndent?: DocsSpecialIndent
    paragraph?: Record<string, DocsFormatValue>
    character?: Record<string, DocsFormatValue>
    table?: Record<string, unknown>
    row?: Record<string, unknown>
    cell?: Record<string, unknown>
    section?: Record<string, unknown>
    list?: Record<string, unknown>
    object?: Record<string, unknown>
    story?: {
      owner?: number
      inherited?: boolean
      sharedTargets?: Array<{ section: number; view: string }>
    }
  }
  mediaRef?: string
  /** Opaque occurrence ID within the live document generation. Use target for writes. */
  imageId?: string
  imageLayout?: DocsImageLayout
  /** An image's containing block is a separate target, never implicit image-write authority. */
  carrierTarget?: DocsEngineTarget
  limitations?: Array<{
    operation: string
    code: 'protected_content' | 'not_editable'
    reason: string
  }>
  /** Restricted HTML is not a lossless reconstruction of authored OOXML. */
  projection?: { lossless: false; contentKinds: string[] }
  structures?: Array<{ id: string; kind: string; from: number; to: number }>
  structuresComplete?: boolean
  structuresPage?: { offset: number; complete: boolean; nextCursor?: string }
}

export interface DocsSpecialIndent {
  /** Authored special indent. Both units can appear in the original DOCX. Zero cancels a character declaration. */
  direct: {
    firstLineTwips?: number
    firstLineChars?: number
    hangingChars?: number
  } | null
  effective: {
    twips: number
    source:
      'direct' | 'numbering' | 'paraStyle' | 'charStyle' | 'tableStyle' | 'docDefaults' | 'builtin'
  } & (
    | { kind: 'none' }
    | { kind: 'firstLine' | 'hanging'; unit: 'characters' | 'twips'; value: number }
  )
}

export interface DocsFormatValue<T = unknown> {
  direct: T | null
  effective: T | null
  source: DocsSpecialIndent['effective']['source']
}

export interface DocsQueryResult {
  documentId: string
  revision: number
  page: { complete: boolean; nextCursor?: string }
  items: DocsQueryItem[]
}
