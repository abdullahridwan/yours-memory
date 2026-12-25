import { AGENTS } from '../../src/types.ts'
import type { Agent, AgentStatus, CheckerMode, HookState } from '../../src/types.ts'
import { AgentBadge, CheckerNote, timeAgo } from './shared.tsx'
import type { ViewProps } from './shared.tsx'


const STATE: Record<HookState, string> = {
  installed: 'Connected',
  'needs-approval': 'Needs your OK',
  'not-installed': 'Not connected',
  'agent-not-found': 'Not on this computer',
}

const SENT: Record<Exclude<CheckerMode, 'off'>, string> = {
  'claude-cli': 'through your Claude Code account',
  'api-key': 'using your Anthropic API key',
}

const APPROVE: Partial<Record<Agent, string>> = {
  codex: 'Codex asks before it lets Yours in. Type /hooks in Codex and approve it, or look under Settings, Hooks in the Codex app.',
  hermes: 'Hermes asks once before it lets Yours in. Start "hermes chat", send a message and approve it.',
}

function step({ agent, hook, note }: AgentStatus) {
  if (hook === 'needs-approval') return APPROVE[agent] ?? note
  if (hook === 'not-installed') return note ?? 'Run "saidonce init" in your terminal to connect it.'
  return note
}

export default function Tools({ status: data }: ViewProps) {
  return (
    <>
      <header className="view-head">
        <div>
          <h1>Tools</h1>
          <p className="quiet">The AI tools that share your rules and decisions.</p>
        </div>
      </header>
      <CheckerNote status={data} />
      {!data && <p className="quiet" role="status">Checking your tools</p>}
      {data && (
        <>
          <ul className="card tools-list">
            {AGENTS.map((agent) => {
              const found = data.agents.find((a) => a.agent === agent)
              const hook = found?.hook ?? 'agent-not-found'
              const next = found && step(found)
              return (
                <li key={agent} className="tools-row">
                  <div className="tools-line">
                    <AgentBadge agent={agent} />
                    <span className={`tools-state tools-state--${hook}`}>{STATE[hook]}</span>
                    <span className="quiet small tools-seen">
                      {found?.lastSeenAt ? `Last seen ${timeAgo(found.lastSeenAt)}` : 'Not seen yet'}
                    </span>
                  </div>
                  {next && <p className="tools-note">{next}</p>}
                </li>
              )
            })}
          </ul>

          <section>
            <h2 className="section-title">Privacy</h2>
            <div className="card tools-privacy">
              <h3>Stored on this computer</h3>
              <p>
                Your messages, your tools' replies, short notes of what they ran, and the rules and decisions taken from them.
                It is all in <code>{data.home}</code>.
              </p>
              <h3>Sent to Anthropic</h3>
              {data.checker === 'off'
                ? (
                  <p>
                    Nothing. This also means Yours cannot tell when a new rule replaces an old one, so it marks what it finds
                    as unconfirmed and asks you instead. To let it check, run <code>saidonce init --checks</code> in your terminal.
                    That needs Claude Code or an Anthropic API key.
                  </p>
                )
                : (
                  <p>
                    To work out which rules still apply, Yours sends statements that look like rules or decisions, the older
                    ones they might replace, and sometimes the end of a reply you agreed to. It goes {SENT[data.checker]}.
                    Passwords and keys that Yours recognises are removed first.
                  </p>
                )}
              <p className="quiet small">
                What your AI gets at the start of a conversation is also seen by that tool's own AI service, like anything you type there.
              </p>
            </div>
          </section>

          <dl className="tools-counts">
            <Count label="Messages and steps saved" value={data.counts.turns} />
            <Count label="Current rules and decisions" value={data.counts.items} />
            <Count label="Projects" value={data.counts.projects} />
            {data.pendingChecks > 0 && <Count label="Waiting to be checked" value={data.pendingChecks} />}
          </dl>
        </>
      )}
    </>
  )
}

function Count({ label, value }: { label: string; value: number }) {
  return (
    <div className="card">
      <dt className="quiet small">{label}</dt>
      <dd>{value.toLocaleString()}</dd>
    </div>
  )
}
