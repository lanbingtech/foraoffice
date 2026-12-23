import type { AgentToolDef } from '@genoffice/agent-core'

export const NUMBERING_LEVEL_FIELDS = {
  numFmt: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9]*$' },
  customFormat: { type: 'string', maxLength: 256 },
  lvlText: { type: 'string', maxLength: 256 },
  indentLeft: { type: 'integer', minimum: 0, maximum: 50400 },
  hanging: { type: 'integer', minimum: 0, maximum: 50400 },
  start: { type: 'integer', minimum: 0, maximum: 2147483647 },
  suff: { enum: ['tab', 'space', 'nothing'] },
  lvlJc: { enum: ['left', 'center', 'right'] },
  tabStop: { type: 'integer', minimum: 0, maximum: 50400 },
  font: { type: 'string', maxLength: 200 },
  szHalfPoints: { type: 'integer', minimum: 2, maximum: 3276 },
  color: { type: 'string', pattern: '^#?[0-9A-Fa-f]{6}$' },
  bold: { type: 'boolean' },
  italic: { type: 'boolean' },
  pStyle: { type: 'string' },
  isLgl: { type: 'boolean' },
  lvlRestart: { type: 'integer', minimum: 0, maximum: 8 },
  picBulletId: { type: 'integer', minimum: 0 },
}

export const SET_LIST_NUMBERING_TOOL: AgentToolDef = {
  name: 'set_list_numbering',
  description:
    'Use a fresh body target from query_document. apply applies or defines a list at a paragraph or list item. editLevel changes a shared list definition. restart or continue applies from the target item onward in its list. dryRun validates without editing.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['engineTarget', 'mode'],
    properties: {
      engineTarget: { type: 'object' },
      mode: { enum: ['apply', 'editLevel', 'restart', 'continue'] },
      level: { type: 'integer', minimum: 0, maximum: 8 },
      value: { type: 'integer', minimum: 0, maximum: 2147483647 },
      format: { type: 'object', additionalProperties: false, properties: NUMBERING_LEVEL_FIELDS },
      numId: { type: 'string' },
      levels: {
        type: 'array',
        minItems: 1,
        maxItems: 9,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['numFmt', 'lvlText', 'indentLeft'],
          properties: NUMBERING_LEVEL_FIELDS,
        },
      },
      dryRun: { type: 'boolean' },
    },
  },
}
