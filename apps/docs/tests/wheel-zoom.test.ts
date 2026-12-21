// Ctrl+wheel in Docs: a mouse notch moves ten percentage points (10% + one
// Windows notch is 20%, not the 500% cap), a trackpad pinch stays continuous.
import { describe, expect, it } from 'vitest'
import {
  DOCS_ZOOM_MAX,
  DOCS_ZOOM_MIN,
  docsWheelZoomDelta,
  stepDocsZoom,
} from '../src/renderer/wheel-zoom'

describe('docsWheelZoomDelta', () => {
  function wheel(deltaY: number, deltaMode = 0, ctrlKey = true, metaKey = false) {
    return docsWheelZoomDelta({ deltaY, deltaMode, ctrlKey, metaKey })
  }

  it('keeps each notch, including a rapid stream and a coalesced event', () => {
    expect(wheel(-100)).toBe(10)
    expect(Array.from({ length: 16 }, () => wheel(-120)).reduce((a, b) => a + b)).toBe(160)
    expect(wheel(360)).toBe(-30)
    expect(wheel(-6, 1)).toBe(20)
  })

  it('keeps fractional pinch and high resolution deltas', () => {
    expect(wheel(-3.4)).toBeCloseTo(2.04)
    expect(wheel(7.25)).toBeCloseTo(-4.35)
    expect(wheel(-12, 0, false, true)).toBeCloseTo(1.2)
    expect(wheel(-1)).toBeCloseTo(0.1)
  })
})

describe('stepDocsZoom', () => {
  it('moves ten whole points and stops at the Word range ends', () => {
    expect(stepDocsZoom(100, 1)).toBe(110)
    expect(stepDocsZoom(104.6, -1)).toBe(95)
    expect(stepDocsZoom(495, 1)).toBe(DOCS_ZOOM_MAX)
    expect(stepDocsZoom(15, -1)).toBe(DOCS_ZOOM_MIN)
  })
})
