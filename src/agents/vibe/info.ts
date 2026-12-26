import type { AgentInfo } from '../types.ts'

export const info: AgentInfo = {
  label: 'Mistral Vibe', color: '#FFD800', ink: '#22160F',
  // "vibe" is also an ordinary word, so alone it counts only where a name would stand.
  called: /\bmistral\b|\bvibe(?= (?:did|was|left|stopped|started|got|made)\b)|\b(?:from|by|what|where) vibe\b/i,
}
