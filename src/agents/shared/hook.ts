import type { AgentHook } from '../types.ts'

/** Codex uses the same hook messages as Claude Code. */
export const hookSpecific: AgentHook = {
  empty: '',
  read: (j, moment) => ({
    sessionId: j.session_id, cwd: j.cwd, prompt: j.prompt,
    reset: moment === 'session' && (j.source === 'compact' || j.source === 'clear'),
  }),
  write: (text, moment) => ({
    hookSpecificOutput: { hookEventName: moment === 'session' ? 'SessionStart' : 'UserPromptSubmit', additionalContext: text },
  }),
}
