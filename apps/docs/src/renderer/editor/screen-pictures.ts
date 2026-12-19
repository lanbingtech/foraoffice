import type { Node as PmNode } from '@tiptap/pm/model'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { parseLazyMediaUrl } from '@genoffice/docx-engine'
import type { ScreenPictureRequest, ScreenPictureResult } from '../screen-picture-worker'

const EMPTY_PICTURE =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
const CACHE_BYTES = 64 * 1024 * 1024
const PNG_PREFIX = 'data:image/png;base64,'

interface PictureRequest {
  source: string
  width: number
  height: number
}

interface PictureEntry extends PictureRequest {
  size: string
  url?: string | null
  cost: number
  listeners: Set<() => void>
}

function pictureRequest(node: PmNode, scale: number): PictureRequest | undefined {
  const inline = node.type.name === 'docInlineImage'
  if (!inline && (node.type.name !== 'docProtected' || node.attrs.blockType !== 'image')) return
  const attrs = node.attrs
  const source = inline ? attrs.dataUrl : attrs.imageDataUrl
  let width = Number(inline ? attrs.widthPx : attrs.imageWidthPx)
  let height = Number(inline ? attrs.heightPx : attrs.imageHeightPx)
  if (!(width > 0 && height > 0)) return
  const crop = inline ? attrs.crop : attrs.imageCrop
  const fill = inline ? attrs.fillRect : attrs.imageFillRect
  if (crop) {
    width /= Math.max(0.01, 1 - crop.l - crop.r)
    height /= Math.max(0.01, 1 - crop.t - crop.b)
  } else if (fill) {
    width *= 1 - fill.l - fill.r
    height *= 1 - fill.t - fill.b
  }
  return rasterRequest(source, width, height, scale)
}

function rasterRequest(
  source: unknown,
  width: number,
  height: number,
  scale: number,
): PictureRequest | undefined {
  const part = typeof source === 'string' ? parseLazyMediaUrl(source)?.partPath : undefined
  if (
    typeof source !== 'string' ||
    !(/^data:image\/(?:png|jpeg);base64,/i.test(source) || /\.(?:png|jpe?g)$/i.test(part ?? ''))
  )
    return
  // Buckets retain a raster across small zoom changes and provide at least the
  // demanded physical pixel resolution. The worker never upscales the source.
  width = Math.ceil((width * scale) / 64) * 64
  height = Math.ceil((height * scale) / 64) * 64
  if (!(width > 0 && height > 0 && Number.isFinite(width) && Number.isFinite(height))) return
  return { source, width, height }
}

function fitsInlinePng({ source, width, height }: PictureRequest) {
  // Inline PNGs with a small natural extent already have the desired raster.
  // Inspect only the fixed header, never decode the image on the UI thread.
  if (source.startsWith(PNG_PREFIX) && source.length >= PNG_PREFIX.length + 32) {
    try {
      const bytes = Uint8Array.from(
        atob(source.slice(PNG_PREFIX.length, PNG_PREFIX.length + 32)),
        (c) => c.charCodeAt(0),
      )
      const header = new DataView(bytes.buffer)
      return (
        header.getUint32(12) === 0x49484452 &&
        header.getUint32(16) <= width &&
        header.getUint32(20) <= height
      )
    } catch {
      // A malformed header is handled by the worker's normal decode fallback.
    }
  }
  return false
}

function elementRequest(image: HTMLImageElement, scale: number) {
  const pixels = (value: string) => Number(/^(\d+(?:\.\d+)?)px$/.exec(value)?.[1])
  return rasterRequest(
    image.getAttribute('src'),
    pixels(image.style.width),
    pixels(image.style.height),
    scale,
  )
}

export const screenPicturesKey = new PluginKey<ScreenPictures>('screenPictures')

/** Session-owned display resources. Model attributes and serialization always
 * retain the authored source; the browser selects the screen raster via srcset. */
export class ScreenPictures {
  private readonly sources = new Map<string, Map<string, PictureEntry>>()
  private readonly entries = new Set<PictureEntry>()
  private readonly queue: PictureEntry[] = []
  private readonly bindings = new Set<() => void>()
  private readonly abort = new AbortController()
  private worker?: Worker
  private workerUnavailable = false
  private active?: PictureEntry
  private scale = 1
  private bytes = 0

  private startWorker() {
    if (this.worker) return true
    if (this.workerUnavailable || this.abort.signal.aborted) return false
    try {
      this.worker = new Worker(new URL('../screen-picture-worker.ts', import.meta.url), {
        type: 'module',
      })
      this.worker.onmessage = ({ data }: MessageEvent<ScreenPictureResult | null>) => {
        this.complete(data)
      }
      this.worker.onerror = () => {
        this.worker?.terminate()
        this.worker = undefined
        this.workerUnavailable = true
        this.complete(null)
        for (const entry of this.queue.splice(0)) this.finish(entry, null)
      }
      return true
    } catch {
      // A host without workers displays the authored resource directly.
      this.workerUnavailable = true
      return false
    }
  }

  plugin() {
    return new Plugin({ key: screenPicturesKey, state: { init: () => this, apply: () => this } })
  }

  setScale(scale: number) {
    if (this.scale === scale) return
    this.scale = scale
    for (const refresh of this.bindings) refresh()
  }

  private get(request: PictureRequest | undefined, urgent: boolean) {
    if (!request || fitsInlinePng(request) || !this.startWorker()) return
    const size = `${request.width}x${request.height}`
    let sizes = this.sources.get(request.source)
    if (!sizes) this.sources.set(request.source, (sizes = new Map()))
    let entry = sizes.get(size)
    if (entry) {
      this.entries.delete(entry)
      this.entries.add(entry)
      if (urgent) {
        const index = this.queue.indexOf(entry)
        if (index >= 0) this.queue.unshift(...this.queue.splice(index, 1))
      }
    } else {
      entry = { ...request, size, cost: 0, listeners: new Set() }
      sizes.set(size, entry)
      this.entries.add(entry)
      if (urgent) this.queue.unshift(entry)
      else this.queue.push(entry)
      queueMicrotask(() => this.pump())
    }
    return entry
  }

  prepareWindow(nodes: Iterable<PmNode>) {
    const wanted = new Set<PictureEntry>()
    for (const node of nodes) {
      const entry = this.get(pictureRequest(node, this.scale), false)
      if (entry) wanted.add(entry)
    }
    for (let index = this.queue.length - 1; index >= 0; index--) {
      const entry = this.queue[index]
      if (wanted.has(entry) || entry.listeners.size) continue
      this.queue.splice(index, 1)
      this.remove(entry)
    }
  }

  /** Bind a live editor image without changing its authored src or geometry. */
  bind(node: PmNode, dom: HTMLElement): () => void {
    const images = dom instanceof HTMLImageElement ? [dom] : [...dom.querySelectorAll('img')]
    const releases = images.map((image) =>
      this.bindImage(image, (scale) => {
        const request = pictureRequest(node, scale)
        return request?.source === image.getAttribute('src')
          ? request
          : elementRequest(image, scale)
      }),
    )
    return () => releases.forEach((release) => release())
  }

  bindStories(fragment: DocumentFragment) {
    const releases = [...fragment.querySelectorAll('img')].map((image) =>
      this.bindImage(image, (scale) => elementRequest(image, scale)),
    )
    return () => releases.forEach((release) => release())
  }

  private bindImage(
    image: HTMLImageElement,
    request: (scale: number) => PictureRequest | undefined,
  ): () => void {
    if (!request(this.scale) || image.hasAttribute('srcset')) return () => {}
    let entry: PictureEntry | undefined
    let initialized = false
    const show = () => {
      if (entry?.url === null || !entry) image.removeAttribute('srcset')
      else if (entry.url) image.srcset = `${entry.url} 1x`
      else if (!image.hasAttribute('srcset')) image.srcset = `${EMPTY_PICTURE} 1x`
    }
    const refresh = () => {
      const next = this.get(request(this.scale), true)
      if (initialized && next === entry) return
      initialized = true
      entry?.listeners.delete(show)
      entry = next
      entry?.listeners.add(show)
      show()
    }
    const failed = () => image.removeAttribute('srcset')
    image.addEventListener('error', failed)
    refresh()
    this.bindings.add(refresh)
    return () => {
      entry?.listeners.delete(show)
      this.bindings.delete(refresh)
      image.removeAttribute('srcset')
      image.removeEventListener('error', failed)
      this.trim()
    }
  }

  private pump() {
    if (!this.worker || this.active || this.abort.signal.aborted) return
    const entry = this.queue.shift()
    if (!entry) return
    this.active = entry
    void fetch(entry.source, { signal: this.abort.signal })
      .then((response) => {
        if (!response.ok) throw new Error(`Image response ${response.status}`)
        return response.blob()
      })
      .then((blob) => {
        if (this.abort.signal.aborted || this.active !== entry) return
        const request: ScreenPictureRequest = { blob, width: entry.width, height: entry.height }
        if (this.worker) this.worker.postMessage(request)
        else this.complete(null)
      })
      .catch(() => {
        if (this.active === entry) this.complete(null)
      })
  }

  private finish(entry: PictureEntry, result: ScreenPictureResult | null) {
    entry.url = result ? URL.createObjectURL(result.blob) : null
    entry.cost = result ? result.pixels * 4 + result.blob.size : 0
    this.bytes += entry.cost
    for (const listener of entry.listeners) listener()
    this.trim()
  }

  private complete(result: ScreenPictureResult | null) {
    const entry = this.active
    this.active = undefined
    if (entry && !this.abort.signal.aborted) this.finish(entry, result)
    this.pump()
  }

  private trim() {
    for (const entry of this.entries) {
      if (this.bytes <= CACHE_BYTES && this.entries.size <= 256) break
      if (entry.listeners.size || entry.url === undefined) continue
      this.remove(entry)
    }
  }

  private remove(entry: PictureEntry) {
    if (entry.url) URL.revokeObjectURL(entry.url)
    this.bytes -= entry.cost
    this.entries.delete(entry)
    const sizes = this.sources.get(entry.source)!
    sizes.delete(entry.size)
    if (!sizes.size) this.sources.delete(entry.source)
  }

  destroy() {
    this.abort.abort()
    this.worker?.terminate()
    this.worker = undefined
    for (const entry of this.entries) if (entry.url) URL.revokeObjectURL(entry.url)
    this.entries.clear()
    this.sources.clear()
    this.queue.length = 0
    this.bindings.clear()
  }
}
