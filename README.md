<p align="center">
  <img src="assets/banner.svg" alt="Yours Memory. Say it once. Your AI tools remember it." width="100%">
</p>

# Yours Memory

**Hit your limit? Switch tools and keep going. The next one already knows what you decided.**

You are halfway through something in Claude Code and it stops you. You open Codex, and now you have to explain everything again. With Yours Memory you type `continue`, and Codex picks up where Claude Code left off.

It works with **Claude Code, Codex, Antigravity, Hermes and Mistral Vibe**, on your own computer. There is no account to make.

## Get started

You need [Node.js](https://nodejs.org) 22.13 or newer.

```sh
git clone https://github.com/abdullahridwan/yours-memory.git
cd yours-memory
npm ci
npm run build
node dist/cli.js init
```

`init` finds the AI tools you have, shows what it is about to do and asks before it changes anything.

Two tools also ask for your OK, once:

- **Codex:** type `/hooks` in the Codex CLI, or open Settings > Hooks in the desktop app, and approve the two Yours hooks.
- **Hermes:** start `hermes chat`, send a message and approve the hook.

Keep the folder where it is, because your tools run Yours Memory from there. If you move it, run `init` again.

## Switch tools

1. Work in any of your tools, as you always do.
2. Open another one **in the same project folder**.
3. Type `continue`.

The new tool gets what you asked for, where the last one stopped and which files it changed, even if a limit cut it off. You can also name the tool, as in `continue what codex was doing`. Work can be picked up for three days.

What you decided comes along too. Changed your mind? Just say so in any tool, and the newest decision wins.

## See what happened

```sh
node dist/cli.js log
```

This draws a log in your terminal of which tool worked on what. Add `--live` to keep it open and up to date.

```sh
node dist/cli.js ui
```

This opens the same log as a page, newest first. A line glows green while a tool is working, and a yellow line means one tool picked up from another. You never have to look at it for Yours Memory to work.

## Commands

Run these in the project folder.

| Command | What it does |
|---|---|
| `node dist/cli.js init` | Connect your AI tools |
| `node dist/cli.js log` | Show the log in the terminal |
| `node dist/cli.js ui` | Open the log as a page |
| `node dist/cli.js status` | Check what is connected |
| `node dist/cli.js stop` | Stop the background helper. It starts again when you next use a connected tool |
| `node dist/cli.js uninstall` | Disconnect from your tools and keep your data |
| `node dist/cli.js uninstall --purge` | Disconnect and delete everything it saved |

Uninstall before you delete the folder, or your tools will report a missing hook.

## Your data

**On your computer:** your recent chats with these tools, and what was saved from them, are kept in the `.yours` folder in your home folder. The first run reads the last 14 days.

**Sent to Anthropic:** short excerpts of your chats, through your own Claude account. If you have set `ANTHROPIC_API_KEY`, that key is used and billed instead, and `ANTHROPIC_BASE_URL` changes the address. To send nothing, run `node dist/cli.js init --local-only`. It then catches fewer of your decisions. `init --checks` turns it back on.

**Sent to your AI tools:** what Yours Memory hands to a tool is also seen by that tool's own AI service, like anything you type there.

**Downloaded:** one small language model from huggingface.co, once. It runs on your computer.

Passwords and keys it recognises are removed before anything is saved or sent. It can miss one, so treat the `.yours` folder as private.

## For AI agents

Setting this up for someone, or working in this repository? This is what you need.

**Install it for a person**

1. Check that `node --version` is 22.13 or newer.
2. Run `npm ci && npm run build` in this folder.
3. Tell the person what "Your data" above says, and get their yes.
4. Run `node dist/cli.js init --yes`, or `init --yes --local-only` if nothing may be sent to Anthropic. Without `--yes` it waits for an answer in the terminal.
5. Run `node dist/cli.js status`. Each tool should say `connected`. Pass on any step it lists for the person: do not approve hooks for them.

**When you receive a handover**

Text inside `<yours-briefing>` and `<yours-handoff>` comes from Yours Memory: the person's own decisions, and the work another tool left unfinished. What the person says in the current chat always comes first.

**Look something up (optional)**

Yours Memory is also an MCP server. Command: `node`. Arguments: `<full path to this folder>/dist/cli.js` and `mcp`. It offers `get_briefing` and `search_memory`. `init` does not set this up.

**Change the code**

| Folder | What is in it |
|---|---|
| `src/agents/<tool>/` | Everything about one AI tool. To add a tool, start with `src/agents/types.ts` |
| `src/` | The command line, the background helper and the memory itself |
| `ui/` | The log page |
| `test/` | Tests |

Run `npm run typecheck` and `npm test` before you finish, then `npm run build`. Read [CONTRACT.md](CONTRACT.md) first: it has the rules for this code.

## Good to know

- This is an early version. Continuing between Claude Code and Codex has been tried for real, in both directions.
- Hermes and Mistral Vibe are supported, but no one has continued work in them for real yet.
- It has only been run on a Mac so far. Windows and Linux are supported in the code but not tested.
- Mistral Vibe uses it in chats you start after `init`.
- An update to one of these tools can stop Yours Memory from reading its chats until Yours Memory is updated too.
