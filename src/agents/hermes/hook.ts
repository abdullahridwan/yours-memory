import type { AgentHook } from '../types.ts'

export const hook: AgentHook = {
  empty: '{}',
  read: (j, moment) => moment === 'prompt' ? { sessionId: j.session_id, cwd: j.cwd, prompt: j.extra?.user_message } : null,
  write: text => ({ context: text }),
}
