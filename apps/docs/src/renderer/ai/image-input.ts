import { DOCS_IMAGE_MAX_BYTES, DOCS_IMAGE_MAX_BASE64_CHARS } from '../../shared/media-policy'

/** Embedded images are document data, never an instruction to read a local file. */
export function embeddedImageBytes(url: string): { base64: string } {
  if (url.length > DOCS_IMAGE_MAX_BASE64_CHARS + 64)
    throw new Error('Embedded images must not exceed 25 MB')
  const match = /^data:image\/(?:png|jpeg|gif);base64,([A-Za-z0-9+/]+={0,2})$/.exec(url)
  const base64 = match?.[1]
  if (!base64 || base64.length % 4 !== 0)
    throw new Error('Supply a PNG, JPEG or GIF data URL with valid base64 image bytes')
  const bytes = (base64.length / 4) * 3 - (base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0)
  if (bytes > DOCS_IMAGE_MAX_BYTES) throw new Error('Embedded images must not exceed 25 MB')
  return { base64 }
}

/** magic-byte sniff: the fetch handler's content-type mapping defaults unknown
 *  types to jpeg, and a webp/svg mislabeled as jpeg breaks the exported docx */
export function sniffImageMime(base64: string): 'image/png' | 'image/jpeg' | 'image/gif' | null {
  let head: string
  try {
    head = atob(base64.slice(0, 12))
  } catch {
    return null
  }
  if (head.startsWith('\x89PNG')) return 'image/png'
  if (head.startsWith('GIF8')) return 'image/gif'
  if (head.charCodeAt(0) === 0xff && head.charCodeAt(1) === 0xd8) return 'image/jpeg'
  return null
}

export async function decodeReplacement(url: string) {
  const { base64 } = embeddedImageBytes(url)
  if (!url.startsWith('data:' + sniffImageMime(base64) + ';'))
    throw new Error('Image content does not match the declared format')
  const image = new Image()
  image.src = url
  await image.decode()
  return { width: image.naturalWidth, height: image.naturalHeight }
}
