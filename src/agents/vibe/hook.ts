import type { AgentHook } from '../types.ts'

export const hook: AgentHook = {
  empty: '',
  read: (j, moment) => ({ sessionId: j.session_id, cwd: j.cwd, prompt: j.prompt, reset: moment === 'session' && j.source === 'clear' }),
  write: text => ({
    // Vibe shows this line in the chat. Without it, it shows the first words of the briefing.
    system_message: text.includes('<yours-handoff>') ? 'Handed over the work to continue' : 'Shared your latest decisions',
    hook_specific_output: { additional_context: text },
  }),
}
