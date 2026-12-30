# Agent Guide: waw-code-device

`@wawjs/waw-code-device` makes a computer or a server a wawCode device: several Codex, Claude and Grok accounts, wawCode
itself and local models, behind the agent API of `@wawjs/ai-core`, and linked to the person's other devices.

- Repository: https://github.com/WebArtWork/waw-code-device
- The app that shows and controls it: https://github.com/WebArtWork/code.webart.work

## Layout

| Path | Contents |
|---|---|
| `src/cli.ts`, `src/client.ts` | The command. Everything except `setup` and `start` calls the control API of the running device. |
| `src/device.ts` | `Device`: accounts, their agent servers, agents of `@wawjs/ai-host`, models, and which agents are shared over the relay. |
| `src/control.ts` | The control API on 127.0.0.1 (port 53200, or another when taken) with the token of `<home>/control.json`. |
| `src/agent.ts` | `AccountAgent`: turns of a CLI translated to the events of `ai-core`; sessions and projects are its stores. |
| `src/drivers/codex.ts`, `rpc.ts` | `codex app-server` over stdio, with a `CODEX_HOME` per account. |
| `src/drivers/claude.ts`, `claude-approvals.ts` | `claude -p` per turn with a `CLAUDE_CONFIG_DIR` per account; approvals come through a small MCP server on 127.0.0.1. |
| `src/drivers/grok.ts`, `rpc.ts` | `grok agent stdio` (Agent Client Protocol), one process per turn, with a `GROK_HOME` per account. Its config keeps out what is set up for Claude and Cursor on the computer. |
| `src/usage.ts` | Limits of both subscriptions in one shape. |
| `src/link.ts` | The device's own Google sign-in to the wawCode account, kept in `<home>/link.json`. |
| `src/relay/` | The host side of the relay. `model.ts` and `bridge.ts` follow `src/app/feature/relay/` of the app: change both. |
| `src/projects.ts` | The folder of a wawCode project with copies of its repositories, and the `<project>` block that tells the agent about them. It goes after the first message, and again when it changed. |
| `src/github.ts` | The GitHub account of the computer through `gh`: its name or why there is none, announced to the app, and comments under issues. The device never sees the token. |
| `src/fetch.ts` | `fetch` without the 5 minute limit of the built-in one: an agent can be silent for longer. |
| `src/models.ts` | The waw LLM Qwen models through Ollama, only from the weights they were made for, and which one to suggest. Their system prompt ends with the notes about the version's weaknesses. |
| `src/notes.ts`, `scripts/notes.mjs` | Those notes, copied from a commit of `waw-llm-qwen` (`node scripts/notes.mjs <commit>`); CI checks that they match. After an update the device creates the installed models again once, from their base and without a download. |
| `src/computer.ts` | Memory, processor and graphics card of this computer. |
| `src/service.ts`, `install.sh` | systemd service, start with the person's session, and the server script. |
| `test/fakes/` | Stand-ins for both CLIs with the messages of the real ones. |

## Rules

- **Official CLIs, unmodified.** Never read, copy or send their sign-ins. Each account has its own folder.
- **No automatic switching between accounts**, above all not when a limit is reached: the terms of both providers
  forbid getting around limits.
- **A cloned repository must not be able to allow anything.** Claude runs with `--setting-sources user`, Codex with
  approval policy `untrusted` and the workspace sandbox.
- **Only the person on this device turns approvals off** (`autoApprove`), never the app from elsewhere. It counts only for a
  message that carries its project: a code review has none, so it is still refused everything.
- What comes from the app becomes folder names and arguments of git: `parseProject` lets only plain ones through.
- **Approvals fail closed:** an unknown question, an error or a stopped turn is a refusal.
- Everything listens on 127.0.0.1 with a token. Files with secrets are written with mode 0600.
- Usage without numbers is unknown, never 0%.
- Exact dependency versions. Only the needed `@firebase/*` packages: the whole `firebase` is twice the size.
- `npm test` builds and runs everything without network or real accounts. Try a change of a driver with the real CLI
  too and say so in the pull request.
- Pull requests only, with a changeset. Nobody publishes or tags by hand after the first release.

## Subscriptions that are not here, and why (checked 2026-12-27)

- **Google AI Pro (Gemini CLI):** Google's terms forbid other software to use its sign-in.
- **GitHub Copilot:** its CLI 1.0.129 answered in a new, empty account folder, so accounts cannot be kept apart, and it
  runs the hooks of a cloned repository without asking, also with `disableAllHooks` in the account's settings.
- **Cursor and Mistral Vibe:** both speak the Agent Client Protocol officially, but do not come from npm. They need an
  installer of their own, and a check that several accounts stay apart.

Before adding one: official support for other clients, a folder per account, and a repository with hostile settings.
