# @wawjs/waw-code-device

Turns a computer or a server into a device for [wawCode](https://code.webart.work). It runs Codex, Claude Code,
Grok Build, wawCode and local models in the background, and the wawCode app on your PC or phone uses them.

- **Several accounts:** any number of ChatGPT, Claude and Grok subscriptions, each with its own sign-in on this device.
- **Usage:** how much of each ChatGPT and Claude limit is used and when it resets.
- **Projects:** a session gets copies of the project's GitHub repositories, and the agent picks the right one.
- **Approvals:** commands and changes wait for you, or agents work without asking when you allow it.
- **No web page, no open port:** everything listens on this computer only and connects out to your account.

## Install

You need Node.js 24 or newer.

**Your own computer** (Windows, macOS, Linux):

```shell
npm install -g @wawjs/waw-code-device
waw-code-device setup
waw-code-device link
```

**A Linux server** (a service with its own user and no admin rights):

```shell
sudo npm install -g @wawjs/waw-code-device
sudo waw-code-device setup
sudo waw-code-device link
```

On an empty Debian or Ubuntu server this installs Node.js 24 too:

```shell
curl -fsSL https://raw.githubusercontent.com/WebArtWork/waw-code-device/master/install.sh | sudo bash
```

On a server, use `sudo` with every command below. Node.js from nvm, fnm or volta lives in a home folder, so the
service cannot use it: install Node.js for the whole system.

## Add accounts

```shell
waw-code-device add codex Work
waw-code-device add claude Personal
waw-code-device add grok
waw-code-device status
waw-code-device usage
```

`add` installs the official CLI (a few hundred megabytes, once per kind) and signs you in. On a server you get a
link to open on any other device. ChatGPT asks for a code this command shows, and device code sign-in must be on in
ChatGPT's security settings. Claude shows a code that you paste here.
Grok (SuperGrok or X Premium+) asks for a code this command shows. Grok gives its limits only on its own screen, so
`usage` cannot show them.

To sign in again, run `waw-code-device login Work`. The sessions stay.

wawCode never switches to another account by itself when a limit is reached: you choose the account.

> Subscriptions are for your own use, so only you see and use these accounts, from any of your devices. What you can
> share with other people are the local models (see "Share with an organization").

## In a session

- The account's CLI does the work with its own tools. Reading is free; what it wants to run or change is asked first.
- **Codex code review:** `/review`, `/review base master` or `/review commit <sha>`.
- **Pictures from Codex** are saved in the project's `generated-images` folder.

## Projects and their repositories

With the first message of a session the device copies the repositories of its wawCode project from GitHub into the
project's folder (`waw-code-device status` shows where), and brings copies without changes up to date. The agent is told
what each repository is, so "add a privacy page" goes to the website without naming it.

It uses the `git` and `gh` of this computer. For private repositories, issues and pull requests sign in once:

```shell
waw-code-device github
```

It opens GitHub's own sign-in of `gh` ([install it](https://cli.github.com) first). `waw-code-device status` and the
Devices page of wawCode show the account. Comments that you write in wawCode are posted with it too.

A repository that you remove from the project stays on the disk until you delete it.

## Work without asking

```shell
waw-code-device approvals off
```

Agents then run commands and change files in the sessions of your projects without waiting for an answer. `link` asks
about it. Keep in mind:

- Anyone signed in to your wawCode account can run commands on this device, with your rights.
- An agent can also be misled by what it reads, such as an issue that a stranger wrote.
- Code reviews still change nothing, and `approvals on` brings the questions back.

## Approve from other devices

Instead, you can answer each question from another device:

```shell
waw-code-device remote-approvals on
```

Then anyone signed in to your wawCode account can approve commands on this device.

## Local models

[waw-llm-qwen](https://github.com/WebArtWork/waw-llm-qwen) runs through Ollama, in five sizes. The device looks at the
memory, processor, graphics card and free disk space, and suggests the best one that runs well.

```shell
waw-code-device ollama
waw-code-device model
waw-code-device model qwen
waw-code-device add waw-code
```

`model` lists all of them with the suggested one marked, and `model qwen` installs the suggested one, after
a question when a person is at the terminal. For another one,
give its name: `waw-code-device model waw-llm-qwen:3.5-9b`. wawCode uses the best installed one by itself.

| Model | Download | Needs at least | Suggested with a graphics card of | Suggested without one, with |
|---|---|---|---|---|
| `waw-llm-qwen:3.5-0.8b` | 1.3 GB | 4 GB | 2 GB | 4 GB of memory |
| `waw-llm-qwen:3.5-2b` | 2.7 GB | 8 GB | 4 GB | 8 GB, 2 cores |
| `waw-llm-qwen:3.5-4b` | 3.3 GB | 8 GB | 6 GB | 16 GB, 4 cores |
| `waw-llm-qwen:3.5-9b` | 6.6 GB | 16 GB | 10 GB | 32 GB, 12 cores |
| `waw-llm-qwen:4-35b` | 37 GB | 48 GB | 48 GB | 64 GB, 12 cores |

"Needs at least" is main and video memory together, and so is the last column. Cores are logical ones. These are
estimates, not measurements: if a model is slow, install a smaller one.

waw LLM Phi is not offered any more. A downloaded one stays in Ollama until you remove it:
`ollama rm waw-llm-phi:4-mini phi4-mini:3.8b`.

## Share with an organization

Members of your organization on [wawCode](https://code.webart.work/projects) can use this device's local models, for
example to review a pull request:

```shell
waw-code-device organizations
waw-code-device share "Web Art Work"
waw-code-device unshare "Web Art Work"
```

- **They can:** chat with the waw LLM Qwen models that are installed here.
- **They cannot:** see or use your Codex, Claude and Grok accounts, read files, run commands or open your sessions. A
  shared model has no tools.
- One answer is written at a time, in the order the messages came. A message has at most 24,000 characters.
- A member sees only their own conversations. This device keeps them for 7 days. A copy goes through the organization's
  part of the wawCode database, marked to be deleted after 7 days. Tell your members that you could read them.
- The models run in the Ollama of this device. If you set `OLLAMA_HOST` to another computer, the messages go there.

## Where things are

| | Your computer | Linux service |
|---|---|---|
| Accounts, sign-ins, sessions | `~/.waw-code-device` | `/var/lib/waw-code-device` |
| Projects | `~/AI/waw-code` | `/srv/waw-code` |

Sign-ins stay in the account's folder on this device. Messages of a session go through your wawCode account to your
other devices only after `link`, and are deleted after 7 days.

`waw-code-device unlink` disconnects the device. Removing it in the wawCode app does the same when the device is
online. If you lose a device, also sign out its sessions at OpenAI, Anthropic and Google.

## Update or remove

```shell
npm install -g @wawjs/waw-code-device@latest
waw-code-device setup
waw-code-device update
```

`waw-code-device update` installs the newest Codex, Claude Code and Grok Build. `waw-code-device setup --remove` stops the device
from starting by itself; accounts and projects stay.
