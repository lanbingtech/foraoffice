/** A complex field in the part XML: its own span, its own instruction text and
 *  the fields nested inside it. */
export interface FieldFrame {
  /** where the begin element starts */
  start: number
  /** where the end element ends */
  end: number
  /** the field's own instruction text (its own instrText runs only) */
  instr: string
  /** where the field's own separate element starts; -1 when it has none */
  separateStart: number
  /** where the field's own separate element ends; -1 when it has none */
  separateEnd: number
  /** the fields nested inside this one, in the order they appear */
  children: FieldFrame[]
}

/** The field tokens of a part: the fldChar markers and the instruction runs.
 *  The element bodies are bounded (a fldChar carries no content, an instrText
 *  carries its instruction), so the scan never walks the whole part twice. */
const FIELD_TOKEN_RE =
  /<w:fldChar\b[^>]*?\/>|<w:fldChar\b[^>]*?>\s*<\/w:fldChar>|<w:instrText\b[^>]*>[\s\S]*?<\/w:instrText>/g

/**
 * The complex fields of a part, as a tree. A field's span runs from its begin
 * to the end that closes it — counting the nested fields, so a child's end
 * does not close the parent (genoffice#2458). Each field carries only its own
 * instruction text: a nested child's instruction belongs to the child.
 */
export function parseFieldTree(xml: string): FieldFrame[] {
  const roots: FieldFrame[] = []
  const stack: FieldFrame[] = []
  for (const match of xml.matchAll(FIELD_TOKEN_RE)) {
    const token = match[0]
    const at = match.index
    if (token.startsWith('<w:instrText')) {
      const top = stack[stack.length - 1]
      if (top) top.instr += token.replace(/<[^>]+>/g, '')
      continue
    }
    const type = /\bw:fldCharType\s*=\s*["'](begin|separate|end)["']/.exec(token)?.[1]
    if (type === 'begin') {
      const frame: FieldFrame = {
        start: at,
        end: -1,
        instr: '',
        separateStart: -1,
        separateEnd: -1,
        children: [],
      }
      const parent = stack[stack.length - 1]
      if (parent) parent.children.push(frame)
      else roots.push(frame)
      stack.push(frame)
      continue
    }
    if (type === 'separate') {
      const top = stack[stack.length - 1]
      if (top && top.separateEnd < 0) {
        top.separateStart = at
        top.separateEnd = at + token.length
      }
      continue
    }
    if (type === 'end') {
      const frame = stack.pop()
      if (frame) frame.end = at + token.length
    }
  }
  return roots
}
