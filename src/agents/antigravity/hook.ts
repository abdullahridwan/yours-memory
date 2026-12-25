import type { AgentHook } from '../types.ts'

export const hook: AgentHook = {
  empty: '{}',
  // PreInvocation fires before every model call; only the first one of a turn counts.
  read: (j, moment) => moment === 'prompt' && j.invocationNum !== 0 ? null
    : { sessionId: j.conversationId, cwd: j.cwd || j.workspacePaths?.[0], prompt: j.lastUserInput },
  write: text => ({ injectSteps: [{ systemMessage: { systemMessage: text } }] }),
}
