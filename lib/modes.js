// Permission modes of an Index session: the mode picker by Alcove's
// composer, like Claude Code's. A mode says what the session's tools may do
// without asking the person; Alcove sends the task's mode with each prompt
// and when the person changes it mid-turn.

// The modes, strictest first. workspace is what Index always did, and the
// default: writes and sandboxed commands inside the workspace go ahead,
// anything beyond it asks.
export const MODES = ['read-only', 'plan', 'ask', 'accept-edits', 'workspace', 'full']
export const DEFAULT_MODE = 'workspace'

// Modes in which nothing is changed: plan is read-only until its plan is
// approved (exit_plan_mode).
export const READ_ONLY_MODES = new Set(['read-only', 'plan'])

export const MODE_LABELS = {
  'read-only': '只读',
  plan: '计划模式',
  ask: '确认每一步',
  'accept-edits': '自动接受编辑',
  workspace: '工作区内放行',
  full: '完全放行'
}

export function isMode (mode) {
  return MODES.includes(mode)
}

// clampMode is mode within max (ALCOVE_PERMISSION_MAX, an organization's
// cap): whichever is stricter. An unknown mode is the default; an unknown
// max is no cap.
export function clampMode (mode, max) {
  const m = isMode(mode) ? mode : DEFAULT_MODE
  if (!isMode(max)) return m
  return MODES.indexOf(m) > MODES.indexOf(max) ? max : m
}
