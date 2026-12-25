# Yours

Never write a handoff doc again. Claude Code, Antigravity, Codex and Hermes automatically know your latest decisions and rules.

"Yours" is a working title.

## What it is

Yours reads the chat history your AI tools already keep on this computer. It picks out the rules you gave and the decisions you made, keeps the newest ones when you change your mind, and gives each new session a short briefing. It works across four tools: Claude Code, Antigravity, Codex and Hermes.

## Install

You need [Node.js](https://nodejs.org) 22.13 or newer. There is no published package yet, so run it from source. In this folder:

```sh
npm ci && npm run build && node dist/cli.js init
```

`init` shows which tools it found, what it will read and what leaves your computer, and asks before changing anything. Keep the folder where it is: your tools run Yours from there. If you move or rebuild it, run `init` again. Run `uninstall` before you delete it, or your tools will report a missing hook.

Codex and Hermes each need your approval once:

- **Codex:** type `/hooks` in the Codex CLI, or open Settings > Hooks in the desktop app, and approve the Yours hooks. Until then Codex skips them.
- **Hermes:** start `hermes chat`, send a message and approve the hook when asked.

## Use

Work as you normally do. To look around or make changes:

| Command | What it does |
|---|---|
| `node dist/cli.js ui` | Open the page where you see, edit, pin and delete what was learned |
| `node dist/cli.js status` | Check what is connected |
| `node dist/cli.js stop` | Stop the background helper (it starts again when you next use a connected tool) |
| `node dist/cli.js uninstall` | Disconnect from your tools |
| `node dist/cli.js help` | List the commands |

`ui` opens one page: a log of which agent worked on what, how it left off, and where another agent picked it up. Your saved decisions and the settings are behind the gear. A pickup is shown when you tell an agent to continue and another agent was the last to work on that project, or when you name the agent you are taking over from.

To switch tools, open the next one in the same project and type `continue`. It gets what you asked for, where the last agent stopped and which files changed, even if that agent was cut off by a limit. Work can be picked up for three days.

Tools that support MCP can also search your saved rules and propose new ones. A proposed rule is not used until you approve it under Memory in the settings. This is optional and `init` does not set it up. Point the tool at the command `node` with the arguments `<full path to this folder>/dist/cli.js` and `mcp`.

## What is stored

Everything is kept in `.yours` in your home folder: a database with your recent messages, the replies and short notes about commands, plus the rules and decisions taken from them; the language model; a log of counts and errors; and backups of the tool settings files Yours changed. Secrets such as API keys are removed by pattern matching before text is stored. Pattern matching can miss things, so treat the folder as private.

The first run reads the last 14 days.

## What leaves your computer

- **To Anthropic:** short statements you typed that look like rules or decisions, plus similar rules and decisions saved earlier, to compare them with, and at most a short tail of the reply you approved. They are sent through your own Claude account to check whether a new statement replaces an old one. If you have set `ANTHROPIC_API_KEY`, that key is used and billed instead, and `ANTHROPIC_BASE_URL`, if set, decides which address they go to. To turn this off, run `node dist/cli.js init --local-only`; the choice is remembered. While it is off, Yours saves only clearly worded rules and decisions, marks them unconfirmed and leaves close cases for you to settle. `init --checks` turns it back on and judges those messages again.
- **From huggingface.co:** a one time download of a small language model (`Xenova/all-MiniLM-L6-v2`). It runs on your computer.

The briefing itself becomes part of your session, so the AI tool you use sends it to its own provider along with your messages.

## Uninstall

```sh
node dist/cli.js uninstall
```

This removes the Yours hooks, leaves your other settings alone and stops the helper. Your data stays. Add `--purge` to delete everything Yours saved in `.yours` too, including the settings backups. If you added the MCP server yourself, remove it in that tool.

## Limits

- Only Claude Code, Antigravity, Codex and Hermes are supported.
- Codex and Hermes ask for your approval once.
- Hermes support is built from its documentation and has not been tested on a real install.
- It can miss a rule, or keep something that was only a passing remark. Check the page now and then, and fix or delete what is wrong.
- It relies on the log formats of these tools, so an update to one of them can stop it being read until Yours is updated.
