export interface ScreenPictureRequest {
  blob: Blob
  width: number
  height: number
}

export interface ScreenPictureResult {
  blob: Blob
  pixels: number
}

async function animatedPng(blob: Blob): Promise<boolean> {
  if (blob.type !== 'image/png') return false
  const bytes = new DataView(await blob.arrayBuffer())
  for (let offset = 8; offset + 12 <= bytes.byteLength;) {
    const length = bytes.getUint32(offset)
    const kind = bytes.getUint32(offset + 4)
    if (kind === 0x6163544c) return true // acTL
    if (kind === 0x49444154) return false // IDAT
    offset += length + 12
  }
  return false
}

async function displayRaster({ blob, width, height }: ScreenPictureRequest) {
  if (await animatedPng(blob)) return null
  const bitmap = await createImageBitmap(blob)
  try {
    const scale = Math.min(1, Math.max(width / bitmap.width, height / bitmap.height))
    if (scale >= 1) return null
    const w = Math.max(1, Math.ceil(bitmap.width * scale))
    const h = Math.max(1, Math.ceil(bitmap.height * scale))
    const canvas = new OffscreenCanvas(w, h)
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (!context) return null
    context.imageSmoothingQuality = 'high'
    context.drawImage(bitmap, 0, 0, w, h)
    return { blob: await canvas.convertToBlob(), pixels: w * h }
  } finally {
    bitmap.close()
  }
}

self.onmessage = async ({ data }: MessageEvent<ScreenPictureRequest>) => {
  let result: ScreenPictureResult | null = null
  try {
    result = await displayRaster(data)
  } catch {
    // The authored image remains the fallback when its format cannot be rasterized.
  }
  ;(self as unknown as Worker).postMessage(result)
}
