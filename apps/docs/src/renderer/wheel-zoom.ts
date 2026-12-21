// Modified for ForaOffice from GenOffice v0.12.852.
import { clampZoom } from '@genoffice/ui/editor'

export const DOCS_ZOOM_MIN = 10
export const DOCS_ZOOM_MAX = 500

export function clampDocsZoom(zoom: number): number {
  return clampZoom(zoom, DOCS_ZOOM_MIN, DOCS_ZOOM_MAX)
}

/** Word's Zoom In / Zoom Out buttons and shortcuts: ten whole points per press. */
export function stepDocsZoom(zoom: number, dir: 1 | -1): number {
  return clampDocsZoom(Math.round(zoom) + dir * 10)
}

/** Convert each wheel event to percentage points, including coalesced notches. */
export function docsWheelZoomDelta({
  deltaMode,
  deltaY,
  ctrlKey,
  metaKey,
}: Pick<WheelEvent, 'deltaMode' | 'deltaY' | 'ctrlKey' | 'metaKey'>): number {
  if (deltaMode === 2) return -deltaY * 10
  if (deltaMode === 1) return (-deltaY * 10) / 3
  const magnitude = Math.abs(deltaY)
  // Chromium delivers pinch as a modified pixel delta. Retain fractional input
  // and scale small integer deltas proportionally for high-resolution wheels.
  if (ctrlKey && !metaKey && magnitude < 60 && !Number.isInteger(deltaY)) return -deltaY * 0.6
  const notch = magnitude >= 120 && magnitude % 120 === 0 ? 120 : 100
  return (-deltaY * 10) / notch
}

export type ZoomFitMode = 'width' | 'text' | 'page' | 'multi'
