import type { SectionInfo } from '@genoffice/docx-engine'
import { buildPageCuts, type PageCutOptions } from './pagination-cuts'
import { documentFlowExtent } from './pagination-flow'
import { MAX_FOLLOW_UP_PASSES } from './pagination-loop'
import {
  measureModelFlow,
  sliceModelFlow,
  type MeasuredModelFlow,
  type ModelFlowSource,
} from './pagination-model'
import { remeasureModelParagraph, type ModelLayoutSeed } from './pagination-model-edit'
import {
  changedRowFillTables,
  modelRowFills,
  remeasureModelRowFillTables,
  type ModelRowFills,
} from './pagination-model-tables'
import { assignSections } from './pagination-sections'
import type { PageNoteItem, SectionGeom, SectionHfHeights, SliceOutputs } from './pagination-types'

export interface ModelPageSettings {
  sections: SectionInfo[]
  geoms: SectionGeom[]
  hfHeights: SectionHfHeights[]
  endnotes: PageNoteItem[]
  noteSeparatorHeight: number
  bottomOverhang: number
  cuts: Omit<PageCutOptions, 'floatSplits'>
}

/** Each publication belongs to the immutable model and page settings supplied
 * by the caller. Row fill targets are keyed by source position across passes:
 * page coordinates of all later tables may shift after any fill. */
export async function paginateModelDocument(
  source: ModelFlowSource,
  settings: ModelPageSettings,
  reuse?: { previous?: ModelLayoutSeed; remember(seed: ModelLayoutSeed): void },
  onProgress?: (
    layout: NonNullable<Awaited<ReturnType<typeof settleModelFlow>>>,
  ) => void | Promise<void>,
) {
  const canRetain = reuse && !source.rowFills?.size
  const natural =
    (canRetain && reuse.previous
      ? await remeasureModelParagraph(source, reuse.previous)
      : undefined) ??
    (await measureModelFlow(
      source,
      onProgress &&
        (async (snapshot, to) => {
          const prefix = { ...source, doc: source.doc.cut(0, to) }
          const layout = await settleModelFlow(
            prefix,
            { ...settings, endnotes: [] },
            snapshot,
            true,
          )
          if (layout) await onProgress({ ...layout, document: source.doc })
        }),
    ))
  // The solver attaches capacity-specific samples and section attribution.
  // Keep those mutable fields out of the unsliced seed for the next revision.
  const flow = canRetain ? { ...natural, blocks: natural.blocks.map((b) => ({ ...b })) } : natural
  const layout = await settleModelFlow(source, settings, flow, false)
  if (!layout) throw new Error('Page table row heights did not converge')
  if (canRetain) reuse.remember({ document: source.doc, flow: natural })
  return layout
}

/** Apply the same line and table feedback to an already measured flow. A
 * provisional checkpoint that would require another whole-prefix DOM scan is
 * skipped; the in-progress full measurement keeps its original windows. */
async function settleModelFlow(
  source: ModelFlowSource,
  settings: ModelPageSettings,
  flow: MeasuredModelFlow,
  partial: boolean,
) {
  let previousFills: ModelRowFills = source.rowFills ?? new Map()
  if (settings.sections.length) assignSections(flow.blocks, settings.sections)
  for (let pass = 0; pass <= MAX_FOLLOW_UP_PASSES; pass++) {
    const blocks = flow.blocks.slice()
    const floats = flow.floats.map((box) => ({ ...box }))
    const extent = documentFlowExtent(
      blocks,
      flow.totalHeight,
      floats,
      settings.endnotes,
      settings.noteSeparatorHeight,
      settings.bottomOverhang,
    )
    const out: SliceOutputs = {
      rowFills: [],
      rowSplits: [],
      floatVShifts: [],
      floatPullUps: [],
      floatCarries: [],
      floatFlows: [],
      floatSplits: [],
      oversizeClips: [],
    }
    const sample = (height: number) => sliceModelFlow(source, blocks, settings.geoms, height, out)
    let slices = await sample(extent.height)
    const reduced = extent.afterFirstSlice(out)
    if (reduced !== undefined) {
      slices = await sample(reduced)
      extent.pull(out)
    }
    const nextFills = modelRowFills(blocks, out.rowFills ?? [])
    const changed = changedRowFillTables(previousFills, nextFills)
    source = { ...source, rowFills: nextFills }
    const next = changed.length
      ? await remeasureModelRowFillTables(source, flow, changed, previousFills)
      : flow
    source.signal.throwIfAborted()
    if (next === flow) {
      if (out.iterationsCapped) {
        if (partial) return
        throw new Error('Page line sampling did not converge')
      }
      return {
        document: source.doc,
        blocks,
        slices,
        floats,
        out,
        rowFills: nextFills,
        cuts: buildPageCuts(blocks, slices, settings.geoms, settings.hfHeights, {
          ...settings.cuts,
          floatSplits: out.floatSplits,
        }),
      }
    }
    previousFills = nextFills
    if (next) flow = next
    else {
      if (partial) return
      flow = await measureModelFlow(source)
      if (settings.sections.length) assignSections(flow.blocks, settings.sections)
    }
  }
}
