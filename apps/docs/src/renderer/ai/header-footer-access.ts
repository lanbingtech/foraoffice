// Modified for ForaOffice: section-addressed header/footer access shared by every host.
import type { AiHeaderFooterAccess } from './tools'
import { applyHfText, hfEditText, hfParasOf, hfTextboxes } from '../editor/hf-text'
import { hfDocJson, hfEditablePara, hfSubExtensions, hfValueFromDoc } from '../editor/hf-editor'
import {
  editKey,
  hfCommitTarget,
  resolveHf,
  withHfEdit,
  withHfPictureEdit,
  type HfKind,
  type HfSectionState,
} from '../hf-sections'
import type { HfView } from '../doc-state'
import type { DocsEngineTarget } from '../../shared/document-query'
import type { ExecuteOutcome, Op } from './ops'
import { EMU_PER_PX } from '../editor/anchor-geometry'

export function isHfPictureFormatTarget(target: DocsEngineTarget | undefined): boolean {
  return target?.kind === 'image' && target.expectedType === 'hfPicture'
}

export function executeHfPictureFormatting(
  access: AiHeaderFooterAccess | undefined,
  ops: Op[],
  dryRun: boolean,
): ExecuteOutcome {
  const fail = (error: string): ExecuteOutcome => ({ ok: false, error, results: [], summary: '' })
  const target = ops[0]?.target?.engine
  const address = target?.address
  const drawing = target?.objectIndex
  if (
    !target ||
    !isHfPictureFormatTarget(target) ||
    !address?.kind ||
    !address.view ||
    !Number.isSafeInteger(drawing) ||
    target.range?.from !== 0 ||
    target.range?.to !== 0
  )
    return fail('Use a floating header/footer picture target.')
  const picture = access
    ?.pictures?.(address.section, address.kind, address.view)
    .find((item) => item.drawing === drawing)
  if (!access?.setPicture || !picture?.editable || !picture.widthPx || !picture.heightPx)
    return fail('The header/footer picture is unavailable or read-only.')
  let { widthPx, heightPx, posXPx, posYPx } = picture
  let moved = false
  const results: ExecuteOutcome['results'] = []
  for (const op of ops) {
    const engine = op.target?.engine
    if (
      !engine ||
      !isHfPictureFormatTarget(engine) ||
      engine.objectIndex !== drawing ||
      engine.address?.section !== address.section ||
      engine.address.kind !== address.kind ||
      engine.address.view !== address.view ||
      engine.range?.from !== 0 ||
      engine.range?.to !== 0 ||
      (engine.expectedHtml !== undefined && engine.expectedHtml !== '<img>') ||
      Object.keys(op.target!).length !== 1
    )
      return fail('A picture format batch must address one floating header/footer picture.')
    const before = [widthPx, heightPx, posXPx, posYPx]
    if (
      op.op === 'setImageProperties' &&
      Object.keys(op).every((key) => ['op', 'target', 'widthPx', 'heightPx'].includes(key))
    ) {
      const width = op.widthPx as number | undefined
      const height = op.heightPx as number | undefined
      if (
        !(width == null || width > 0) ||
        !(height == null || height > 0) ||
        (width == null && height == null)
      )
        return fail('Supply a positive picture dimension in CSS px.')
      const w = width ?? (widthPx * height!) / heightPx
      const h = height ?? (heightPx * width!) / widthPx
      widthPx = Math.max(1, Math.round(w))
      heightPx = Math.max(1, Math.round(h))
    } else if (
      op.op === 'setImagePosition' &&
      Object.keys(op).every((key) => ['op', 'target', 'xPx', 'yPx', 'relativeTo'].includes(key))
    ) {
      if (
        (op.relativeTo !== undefined && op.relativeTo !== 'page') ||
        [op.xPx, op.yPx].some(
          (n) =>
            typeof n !== 'number' || !Number.isFinite(n) || Math.abs(n * EMU_PER_PX) > 2147483647,
        )
      )
        return fail('Header/footer picture positions require page-relative CSS pixel coordinates.')
      posXPx = Number(op.xPx)
      posYPx = Number(op.yPx)
      moved = true
    } else return fail('The header/footer picture supports size and page-relative position.')
    results.push({
      op: op.op,
      matched: 1,
      changed: Number(
        before.some((value, index) => value !== [widthPx, heightPx, posXPx, posYPx][index]) ||
          (op.op === 'setImagePosition' &&
            (picture.posHRel !== 'page' || picture.posVRel !== 'page')),
      ),
      skippedProtected: 0,
    })
  }
  if (!dryRun && results.some(({ changed }) => changed)) {
    const error = access.setPicture(target, { widthPx, heightPx, ...(moved && { posXPx, posYPx }) })
    if (error) return fail(error)
  }
  return { ok: true, results, summary: 'Header/footer picture formatting' }
}

export function createHeaderFooterAccess(bindings: {
  current(): HfSectionState
  commit(state: HfSectionState): void
  locked(): boolean
  evenOdd(): boolean
  enableFirst(section: number): string | null
  enableEven(): void
}): AiHeaderFooterAccess {
  const views: HfView[] = ['default', 'first', 'even']
  const kinds: HfKind[] = ['header', 'footer']
  const save = (
    state: HfSectionState,
    section: number,
    kind: HfKind,
    view: HfView,
    next: NonNullable<ReturnType<typeof resolveHf>['value']>,
    scope: 'section' | 'shared',
  ) => {
    if (scope === 'section') next.sectionOnly = true
    if (view === 'first') {
      const error = bindings.enableFirst(section)
      if (error) return error
    }
    if (view === 'even') bindings.enableEven()
    const key = editKey(state.sections[section].lastBlockIndex, kind, view)
    const maps =
      scope === 'section'
        ? { edits: { ...state.edits, [key]: next }, links: state.links }
        : withHfEdit(state, section, kind, view, next)
    if (!maps) return 'the header/footer target is unavailable'
    bindings.commit({
      ...state,
      ...maps,
      sections:
        view === 'first'
          ? state.sections.map((s, i) => (i === section ? { ...s, titlePg: true } : s))
          : state.sections,
    })
    return null
  }
  return {
    pictures(section, kind, view) {
      const state = bindings.current()
      if (!state.sections[section]) return []
      const canEdit = !bindings.locked() && Boolean(hfCommitTarget(state, section, kind, view))
      return (resolveHf(state, section, kind, view).images ?? []).flatMap((picture) => {
        if (
          !picture.floating ||
          picture.drawing === undefined ||
          picture.watermark ||
          picture.wordArt
        )
          return []
        const { dataUrl: _data, wordArt: _wordArt, ...layout } = picture
        return [{ ...layout, editable: canEdit && Boolean(picture.widthPx && picture.heightPx) }]
      })
    },
    setPicture(target, edit) {
      if (bindings.locked()) return 'The document is read-only.'
      const { address, objectIndex } = target
      if (!address?.kind || !address.view || objectIndex === undefined)
        return 'Invalid header/footer picture target.'
      const state = bindings.current()
      const maps = withHfPictureEdit(
        state,
        address.section,
        address.kind,
        address.view,
        objectIndex,
        edit,
      )
      if (!maps) return 'The header/footer drawing is unavailable.'
      bindings.commit({ ...state, ...maps })
      return null
    },
    read() {
      const state = bindings.current()
      const source = (index: number, kind: HfKind, view: HfView) => {
        const resolved = resolveHf(state, index, kind, view)
        const owner = state.sections[resolved.owner]
        return resolved.value?.sectionOnly
          ? `isolated:${resolved.owner}:${kind}:${view}`
          : (owner?.[kind === 'header' ? 'headerRefs' : 'footerRefs'][view] ??
              `section:${resolved.owner}:${kind}:${view}`)
      }
      const text = (kind: HfKind, view: HfView) =>
        hfEditText(resolveHf(state, 0, kind, view).value ?? { text: '' })
      const titlePg = state.sections[0]?.titlePg ?? false
      return {
        header: text('header', 'default'),
        footer: text('footer', 'default'),
        headerFirst: titlePg ? text('header', 'first') : null,
        footerFirst: titlePg ? text('footer', 'first') : null,
        headerEven: bindings.evenOdd() ? text('header', 'even') : null,
        footerEven: bindings.evenOdd() ? text('footer', 'even') : null,
        titlePg,
        evenOddHf: bindings.evenOdd(),
        multiSection: state.sections.length > 1,
        sections: state.sections.map((section, index) => ({
          index,
          titlePg: section.titlePg,
          strips: kinds.flatMap((kind) =>
            views.map((view) => {
              const resolved = resolveHf(state, index, kind, view)
              const textboxes = hfTextboxes(resolved.value)
              return {
                kind,
                view,
                text: hfEditText(resolved.value ?? { text: '' }),
                textEditable:
                  !resolved.value?.textReadOnly &&
                  textboxes.every((box) => box.editable) &&
                  !resolved.value?.paras?.some(
                    (para) =>
                      para.textReadOnly || ((para.box || para.boxAnchored) && !para.textbox),
                  ),
                textboxes,
                owner: resolved.owner,
                inherited: resolved.owner !== index,
                sharedWith: state.sections.flatMap((_, other) =>
                  source(index, kind, view) === source(other, kind, view) ? [other] : [],
                ),
                sharedTargets: state.sections.flatMap((_, other) =>
                  views.flatMap((v) =>
                    source(index, kind, view) === source(other, kind, v)
                      ? [{ section: other, view: v }]
                      : [],
                  ),
                ),
              }
            }),
          ),
        })),
      }
    },
    formattingStory(address) {
      const { section, kind, view = 'default', textboxIndex } = address
      const state = bindings.current()
      if (!kind || !kinds.includes(kind) || !views.includes(view) || !state.sections[section])
        return
      const current = resolveHf(state, section, kind, view).value
      if (!current || current.textReadOnly) return
      const base = hfParasOf(current)
      const entries = base.flatMap((para, i) => {
        if (para.textReadOnly || para.lineOnly) return []
        if (textboxIndex === undefined)
          return !para.textbox && hfEditablePara(para) ? [{ para, i }] : []
        if (para.textbox?.index !== textboxIndex || para.textbox.readOnly || para.cells) return []
        const { box: _box, boxAnchored: _anchor, ...text } = para
        return [{ para: text, i }]
      })
      if (
        !entries.length ||
        (textboxIndex !== undefined &&
          hfTextboxes(current).find((box) => box.index === textboxIndex)?.editable !== true)
      )
        return
      const story = { ...current, paras: entries.map(({ para }) => para) }
      return {
        extensions: hfSubExtensions,
        json: hfDocJson(story),
        editable: !bindings.locked(),
        commit(json, initial, scope) {
          if (bindings.locked()) return 'The header/footer is read-only.'
          const edited = hfValueFromDoc(json, story, initial)
          const paras = [...base]
          entries.forEach(({ i }, index) => {
            const next = edited.paras?.[index]
            if (!next) return
            const source = base[i]
            paras[i] = {
              ...next,
              ...(source.textbox && {
                box: source.box,
                boxAnchored: source.boxAnchored,
                textbox: { ...source.textbox, rewrite: true },
              }),
            }
          })
          const { keepContent: _old, ...updated } = current
          const next = {
            ...updated,
            paras,
            ...(edited.newPictures && {
              newPictures: { ...updated.newPictures, ...edited.newPictures },
            }),
          }
          return save(state, section, kind, view, next, scope)
        },
      }
    },
    set(kind, view, text, section = 0, scope = 'section', textboxIndex) {
      if (bindings.locked()) return 'the document is read-only; headers/footers cannot be edited'
      const state = bindings.current()
      if (!Number.isInteger(section) || !state.sections[section])
        return `section ${section} does not exist`
      const current = resolveHf(state, section, kind, view).value
      if (current?.textReadOnly)
        return 'This header/footer has unsupported textbox correspondence and is read-only; no changes were made.'
      const textboxes = hfTextboxes(current)
      if (
        textboxIndex !== undefined &&
        (!Number.isInteger(textboxIndex) || !textboxes.some((box) => box.index === textboxIndex))
      )
        return 'The textboxIndex is not in the current part; read fresh header/footer context.'
      if (
        textboxes.some(
          (box) => !box.editable && (textboxIndex === undefined || box.index === textboxIndex),
        )
      )
        return 'This header/footer textbox has unsupported structured content and is read-only; no changes were made.'
      if (
        textboxIndex === undefined &&
        current?.paras?.some(
          (para) => para.textReadOnly || ((para.box || para.boxAnchored) && !para.textbox),
        )
      )
        return 'This header/footer contains unmodelled text in a drawing paragraph; target a supported textbox or leave the part unchanged.'
      const next = applyHfText(current, text, textboxIndex)
      if (scope === 'section' || current?.sectionOnly) next.sectionOnly = true
      return save(state, section, kind, view, next, scope)
    },
  }
}
