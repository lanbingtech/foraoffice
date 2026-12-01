// Chromium captures the live sheets asynchronously, including while a system
// dialog is open. Keep the document, sheet visibility and zoom owned by one job.
let capture: Promise<void> | undefined
let resources = new AbortController()
let replacements = 0

export function outputResourcesSignal(): AbortSignal {
  return resources.signal
}

/** Called immediately before switching the document's fonts and media. Superseding
 * opens may overlap until the older one notices it has been cancelled. */
export function beginOutputResourceChange(): () => void {
  replacements++
  resources.abort()
  return () => {
    if (--replacements === 0) resources = new AbortController()
  }
}

export function activePrintCapture() {
  return capture
}

export function beginPrintCapture(): (() => void) | undefined {
  if (capture || resources.signal.aborted) return
  let release!: () => void
  capture = new Promise<void>((resolve) => {
    release = () => {
      capture = undefined
      resolve()
    }
  })
  return release
}
