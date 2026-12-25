import antigravity from '@lobehub/icons-static-svg/icons/antigravity-color.svg'
import anthropic from '@lobehub/icons-static-svg/icons/anthropic.svg'
import claude from '@lobehub/icons-static-svg/icons/claude-color.svg'
import codex from '@lobehub/icons-static-svg/icons/codex-color.svg'
import hermes from '@lobehub/icons-static-svg/icons/hermesagent.svg'
import vibe from '@lobehub/icons-static-svg/icons/mistral-color.svg'
import { AGENT_LABEL } from '../../src/types.ts'
import type { Agent } from '../../src/types.ts'

/** The companies' own marks. A new tool needs one import and one line here. */
const ICON: Record<Agent | 'anthropic', string> = { claude, antigravity, codex, hermes, vibe, anthropic }

/** Decorative: the name always stands next to it, or on the element around it. */
export const AgentIcon = ({ agent, size = 'large' }: { agent: Agent | 'anthropic'; size?: 'small' | 'large' }) =>
  <img className={`agent-icon agent-icon--${agent} agent-icon--${size}`} src={ICON[agent]} alt="" />

/** A tool's name is never shown without its icon. */
export const AgentName = ({ agent }: { agent: Agent }) =>
  <span className="agent-name"><AgentIcon agent={agent} size="small" />{AGENT_LABEL[agent]}</span>
