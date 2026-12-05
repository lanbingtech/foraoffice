import type { PageCut } from './pagination-cuts'
import type { BlockBox } from './pagination-types'

interface CutHosts {
  blocks: readonly BlockBox[]
  cuts: readonly Pick<PageCut, 'section' | 'regions' | 'lead' | 'hf'>[]
}

/** A block break is an editor position. Only a break inside a block needs
 * natural line or row boxes to resolve its position. Those reads in the
 * projector are relative to the owning block, even when an earlier table
 * adds a page and the following sheets have to be renumbered. */
export function naturalPreviewHosts(
  root: HTMLElement,
  table: HTMLTableElement,
  previous: CutHosts | null,
  next: CutHosts,
): HTMLElement[] | undefined {
  if (!previous || table.parentElement !== root || next.blocks.length !== previous.blocks.length)
    return
  const headerStories = new Set(previous.cuts.map((cut) => `${cut.section}/${cut.hf.variant}`))
  const hosts = new Set<HTMLElement>([table])
  for (const cut of next.cuts) {
    // An additional first/even/default header may wrap body text. Its
    // obstacles were not measured by the preceding completed pass.
    if (cut.regions?.length || !headerStories.has(`${cut.section}/${cut.hf.variant}`)) return
    const { kind, block } = cut.lead
    if (kind === 'tail' || kind === 'block') continue
    const host = next.blocks[block]?.el
    if (!host || host.parentElement !== root || previous.blocks[block]?.el !== host) return
    hosts.add(host)
  }
  return Array.from(hosts)
}

/** Settle the canonical document after a gesture releases its transient grid.
 * The final width transaction and the drag cleanup run in the same turn. */
export function gridLayoutSettlement(flush: () => void) {
  let previewed = false
  let queued = false
  const commit = () => {
    if (queued) return
    queued = true
    queueMicrotask(() => {
      queued = false
      flush()
    })
  }
  return {
    preview() {
      previewed = true
    },
    finish() {
      if (!previewed) return
      previewed = false
      commit()
    },
    commit,
  }
}
