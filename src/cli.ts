#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { DeviceClient } from './client.js';
import { serveControl } from './control.js';
import { Device, type AccountView, type DeviceState } from './device.js';
import { NOT_INSTALLED, SIGNED_OUT } from './github.js';
import { readLinkCode, SITE } from './link.js';
import { LOCAL_MODELS } from './models.js';
import { removeSetup, SERVICE_USER, setup, startDetached } from './service.js';
import { CONTROL_PORT, controlFile, deviceHome, newToken, readJson, SERVICE_HOME, VERSION, writeJson, type ControlFile } from './store.js';
import type { Usage } from './usage.js';

const HELP = `waw-code-device ${VERSION}: this computer or server as a wawCode device

  waw-code-device setup                    start now and with the computer (Linux server: with sudo)
  waw-code-device setup --remove           stop starting by itself; accounts and projects stay
  waw-code-device start | stop | status    run it without setup, stop it, see everything

  waw-code-device link                     connect it to your wawCode account
  waw-code-device unlink
  waw-code-device github                   sign in to GitHub, for private repositories, issues, comments and pull requests
  waw-code-device approvals on|off         ask before commands and changes; off: agents work in your projects without asking
  waw-code-device remote-approvals on|off  may your other devices approve commands and changes

  waw-code-device organizations            your organizations, and which may use this device's local models
  waw-code-device share <organization>     let its members chat with the local models (never your accounts or files)
  waw-code-device unshare <organization>

  waw-code-device add codex [name]         add a ChatGPT account (installs Codex)
  waw-code-device add claude [name]        add a Claude account (installs Claude Code)
  waw-code-device add grok [name]          add a SuperGrok or X Premium+ account (installs Grok Build)
  waw-code-device login <account>          sign in, or sign in again (--browser, --code)
  waw-code-device usage                    how much of each limit is used
  waw-code-device logout <account>
  waw-code-device remove <account>         sign out and delete its sessions
  waw-code-device update                   the newest Codex, Claude Code and Grok Build

  waw-code-device add waw-code             wawCode itself, for local models
  waw-code-device env waw-code NAME=VALUE
  waw-code-device model                    the local models, and which one suits this computer
  waw-code-device model qwen               install that one; or give a name (${LOCAL_MODELS.map((model) => model.name).join(', ')})
  waw-code-device ollama                   install Ollama, which runs local models

  waw-code-device name <name> | workspaces <folder>

<account> is its id or its name from "status". Data: ${deviceHome()} (WAW_CODE_DEVICE_HOME changes it).`;

const cli = realpathSync(fileURLToPath(import.meta.url));
const home = deviceHome();
const client = new DeviceClient(home);
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function foreground(): Promise<void> {
	if (await client.running()) throw new Error('The device runs already.');
	const old = await readJson<Partial<ControlFile>>(controlFile(home), {}).catch(() => ({}) as Partial<ControlFile>);
	const device = new Device({ home });
	await device.start();
	const token = old.token && old.token.length >= 32 ? old.token : newToken();
	const { port, server } = await serveControl(device, { port: old.port || CONTROL_PORT, token });
	await writeJson(controlFile(home), { port, token, pid: process.pid, version: VERSION } satisfies ControlFile);
	console.log(`wawCode device ${VERSION} runs. Data: ${home}`);
	let stopping = false;
	const stop = () => {
		if (stopping) return;
		stopping = true;
		// Leaving the list of devices needs the network; do not wait for it for ever.
		setTimeout(() => process.exit(0), 8000).unref();
		server.closeAllConnections();
		server.close();
		void device.stop().finally(() => process.exit(0));
	};
	process.on('SIGTERM', stop);
	process.on('SIGINT', stop);
	process.on('SIGHUP', stop);
}

async function start(): Promise<void> {
	if (await client.running()) return console.log('The device runs already.');
	startDetached(process.execPath, cli, home);
	for (let tries = 0; tries < 60; tries++) {
		await wait(500);
		if (await client.running()) return console.log('The device runs. Next: waw-code-device link');
	}
	throw new Error(`The device did not start. See ${home}/device.log`);
}

/** Whether a process is still there; one of another user is too. */
const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as { code?: string }).code === 'EPERM';
	}
};

/** Stops the device, or only the given process when another one has not taken its place. */
async function stop(only?: number): Promise<void> {
	const pid = (await client.process())?.pid;
	if (!pid || !(await client.running())) return console.log('The device does not run.');
	if (only && only !== pid) return;
	process.kill(pid, 'SIGTERM');
	// It closes its API first and then leaves the list of devices: a new one must not start before that.
	for (let tries = 0; tries < 60; tries++) {
		await wait(250);
		if (!alive(pid)) {
			if ((await client.process())?.pid === pid) await rm(controlFile(home), { force: true });
			return console.log('Stopped.');
		}
	}
	throw new Error('The device did not stop.');
}

const NAMES: Record<string, string> = { five_hour: '5 hours', weekly: 'week' };

export function usageLine(usage: Usage | undefined): string {
	if (!usage) return 'usage not known yet';
	return usage.windows
		.map((window) => {
			const resets = window.resetsAt ? new Date(window.resetsAt).toLocaleString() : window.resetsText;
			return `${NAMES[window.id] ?? window.id}: ${window.usedPercent}% used${resets ? `, resets ${resets}` : ''}`;
		})
		.join('; ');
}

const STATES: Record<AccountView['state'], string> = {
	installing: 'installing',
	starting: 'starting',
	signed_out: 'not signed in',
	ready: 'ready',
	sign_in_again: 'sign in again',
	error: 'error',
};

function printAccount(account: AccountView): void {
	console.log(`  ${account.title} (${account.id}): ${STATES[account.state]}${account.email ? `, ${account.email}` : ''}${account.plan ? `, ${account.plan}` : ''}`);
	if (account.error) console.log(`    ${account.error}`);
	if (account.state === 'ready') console.log(`    ${usageLine(account.usage)}`);
}

async function status(): Promise<void> {
	const state = await client.call<DeviceState>('GET', '/state');
	console.log(`${state.name}, wawCode device ${state.version}`);
	console.log(`Account: ${state.linked ? `linked to ${state.linked.email}` : 'not linked (waw-code-device link)'}`);
	if (state.relayError) console.log(`Connection to your other devices: ${state.relayError}`);
	console.log(`Approvals: ${state.autoApprove ? 'off, agents work in your projects without asking' : 'on, commands and changes wait for an answer'}`);
	console.log(`Remote approvals: ${state.allowRemoteApprovals ? 'on' : 'off'}`);
	console.log(`GitHub: ${githubText(state.github)}`);
	console.log(`Projects: ${state.workspaces}`);
	console.log('Accounts:');
	if (!state.accounts.length) console.log('  none (waw-code-device add codex)');
	state.accounts.forEach(printAccount);
	for (const agent of state.agents) console.log(`  ${agent.title} ${agent.version}: ${agent.running ? 'running' : 'stopped'}${agent.error ? `, ${agent.error}` : ''}`);
	for (const one of state.organizations.filter((item) => item.shared)) console.log(`Shared with ${one.name}: its members may use the local models`);
	for (const model of state.models.models.filter((one) => one.installed || one.progress)) console.log(`  ${model.title}: ${model.progress ? `${model.progress.status} ${model.progress.percent}%` : 'installed'}`);
}

async function ask(question: string): Promise<string> {
	const io = createInterface({ input: process.stdin, output: process.stdout });
	try {
		return (await io.question(question)).trim();
	} finally {
		io.close();
	}
}

/** True when a browser on this computer can be used by the person at this terminal. */
const hasBrowser = () => !process.env['SSH_CONNECTION'] && (process.platform !== 'linux' || !!process.env['DISPLAY'] || !!process.env['WAYLAND_DISPLAY']);

function openBrowser(url: string): void {
	const [file, args] = process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
	spawn(file as string, args as string[], { stdio: 'ignore', detached: true }).on('error', () => undefined).unref();
}

async function link(args: string[]): Promise<void> {
	if (hasBrowser() && !args.includes('--code')) {
		const { url } = await client.call<{ url: string }>('POST', '/link/browser');
		console.log(`Sign in on this page:\n\n${url}\n`);
		openBrowser(url);
		for (let tries = 0; tries < 300; tries++) {
			await wait(2000);
			const state = await client.call<DeviceState>('GET', '/state');
			if (state.linked) return linked(state);
			if (state.linkError) throw new Error(state.linkError);
		}
		throw new Error('Nobody signed in within 10 minutes. Try again.');
	}
	console.log(`On any device, open ${SITE}/link-device and sign in.\nThen copy the code from that page. Paste it only here.\n`);
	await client.call('POST', '/link', { idToken: readLinkCode(await ask('Code: ')) });
	await linked(await client.call<DeviceState>('GET', '/state'));
}

async function linked(state: DeviceState): Promise<void> {
	console.log(`Linked to ${state.linked?.email}. "${state.name}" is now among your devices in wawCode.`);
	if (state.autoApprove) return;
	if (process.stdin.isTTY) {
		console.log('\nAgents can work in your projects here without asking before each command and change. Then anyone signed in to your wawCode account can run commands on this device.');
		if (/^y(es)?$/i.test(await ask('Work without asking? [y/N] '))) return approvals('off');
	}
	console.log('Commands and changes wait for an approval on this device.\nTo work without asking:             waw-code-device approvals off\nTo approve from your other devices:  waw-code-device remote-approvals on');
}

const githubText = (status: string | undefined) =>
	!status ? 'not known, no answer' : status === NOT_INSTALLED ? 'the gh command is missing (https://cli.github.com), then: waw-code-device github' : status === SIGNED_OUT ? 'not signed in (waw-code-device github)' : `signed in as ${status}`;

/** `gh` keeps its sign-in for each user of the computer, and the service has a user of its own. */
async function github(): Promise<void> {
	const { github: now } = await client.call<{ github?: string }>('POST', '/github');
	if (now === NOT_INSTALLED) throw new Error('Install the gh command first: https://cli.github.com');
	if (now !== SIGNED_OUT) return console.log(`GitHub: ${githubText(now)}`);
	const gh = (...args: string[]) => {
		const [file, all] = home === SERVICE_HOME ? ['sudo', ['-u', SERVICE_USER, '-H', 'gh', ...args]] : ['gh', args];
		if (spawnSync(file as string, all as string[], { stdio: 'inherit' }).status !== 0) throw new Error('The sign-in to GitHub did not finish.');
	};
	gh('auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web');
	gh('auth', 'setup-git', '--hostname', 'github.com');
	const { github: then } = await client.call<{ github?: string }>('POST', '/github');
	console.log(`GitHub: ${githubText(then)}`);
}

async function approvals(value: string | undefined): Promise<void> {
	if (value !== 'on' && value !== 'off') throw new Error('Say on or off.');
	await client.call('PATCH', '/settings', { autoApprove: value === 'off' });
	console.log(value === 'off' ? 'Agents now work in your projects on this device without asking. Code reviews still change nothing.' : 'Commands and changes now wait for an approval.');
}

async function findAccount(name: string | undefined): Promise<AccountView> {
	const { accounts } = await client.call<DeviceState>('GET', '/state');
	if (!name && accounts.length === 1) return accounts[0]!;
	const lower = (name ?? '').toLowerCase();
	const found = accounts.filter((one) => [one.id, one.name, one.title, one.kind].some((value) => value.toLowerCase() === lower));
	if (found.length === 1) return found[0]!;
	throw new Error(`${found.length ? 'Several accounts match' : 'Which account'}? ${accounts.map((one) => `${one.title} (${one.id})`).join(', ') || 'There are none: waw-code-device add codex'}`);
}

const pathOf = (account: AccountView) => `/accounts/${encodeURIComponent(account.id)}`;

async function login(account: AccountView, args: string[]): Promise<void> {
	const browser = args.includes('--browser') || (!args.includes('--code') && hasBrowser());
	const step = await client.call<{ url: string; code?: string; needsCode?: boolean }>('POST', `${pathOf(account)}/login`, { method: browser ? 'browser' : 'code' });
	console.log(`Open this page and sign in:\n\n${step.url}\n`);
	if (step.code) console.log(`Enter this code there: ${step.code}\n`);
	// Claude Code and Grok open the browser by themselves.
	if (browser && account.kind === 'codex') openBrowser(step.url);
	const waiting = new AbortController();
	if (step.needsCode) {
		const io = createInterface({ input: process.stdin, output: process.stdout });
		void io
			.question(browser ? 'If the page shows a code, paste it here: ' : 'Paste the code from the page here: ', { signal: waiting.signal })
			.then((code) => client.call('POST', `${pathOf(account)}/code`, { code: code.trim() }))
			.catch((error: Error) => waiting.signal.aborted || console.error(error.message))
			.finally(() => io.close());
	} else {
		console.log('Waiting for you to sign in...');
	}
	try {
		for (let tries = 0; tries < 450; tries++) {
			await wait(2000);
			const { accounts } = await client.call<DeviceState>('GET', '/state');
			const now = accounts.find((one) => one.id === account.id);
			if (!now) throw new Error('The account was removed.');
			if (now.login) continue;
			if (now.loginError) throw new Error(now.loginError);
			if (now.state === 'ready') {
				console.log(`\n${now.title} is signed in${now.email ? ` as ${now.email}` : ''}.`);
				if (now.previousEmail) console.log(`Note: before, it was ${now.previousEmail}.`);
				return;
			}
			if (now.state === 'error') throw new Error(now.error ?? 'It does not work.');
		}
		throw new Error('Nobody signed in within 15 minutes. Try again.');
	} finally {
		waiting.abort();
	}
}

const CLI_NAMES: Record<string, string | undefined> = { codex: 'Codex', claude: 'Claude Code', grok: 'Grok Build' };

async function add(args: string[]): Promise<void> {
	const [what, ...name] = args.filter((arg) => !arg.startsWith('--'));
	const cli = what === undefined ? undefined : CLI_NAMES[what];
	if (!cli) {
		if (!what) throw new Error('Add what? codex, claude, grok or waw-code.');
		console.log(`Installing ${what}...`);
		await client.call('POST', `/agents/${encodeURIComponent(what)}`);
		return console.log('Installed and running.');
	}
	let account = await client.call<AccountView>('POST', '/accounts', { kind: what, ...(name.length ? { name: name.join(' ') } : {}) });
	if (account.state === 'installing') console.log(`Installing ${cli} (a few hundred megabytes)...`);
	while (account.state === 'installing' || account.state === 'starting') {
		await wait(1500);
		account = await findAccount(account.id);
	}
	if (account.state === 'error') throw new Error(account.error);
	console.log(`Added ${account.title}.`);
	if (account.state !== 'ready' && process.stdin.isTTY) await login(account, args);
}

const describe = ({ memoryGb, cores, card }: DeviceState['models']['computer']) =>
	`${memoryGb} GB of memory, ${cores} processor cores, ${card ? `${card.name} with ${card.memoryGb} GB` : 'no graphics card found'}`;

async function model(name: string | undefined): Promise<void> {
	const list = async () => {
		for (;;) {
			const { models } = await client.call<DeviceState>('GET', '/state');
			if (!models.computer.checking) return models;
			await wait(500);
		}
	};
	if (!name) {
		const { running, models, suggested, computer } = await list();
		if (!running) console.log('Ollama does not run here. Install it with: waw-code-device ollama');
		console.log(`This computer: ${describe(computer)}`);
		for (const one of models) console.log(`${one.name}: ${one.installed ? 'installed' : `${one.downloadGb} GB to download`}. ${one.note}${one.name === suggested ? ' <- suggested' : ''}`);
		if (!suggested) console.log('No model runs well on this computer.');
		else if (!models.find((one) => one.name === suggested)?.installed) console.log('Install the suggested one: waw-code-device model qwen');
		return;
	}
	if (name.toLowerCase() === 'qwen') {
		const { models, suggested, computer } = await list();
		const best = models.find((one) => one.name === suggested);
		if (!best) throw new Error(`No model runs well on this computer (${describe(computer)}). See: waw-code-device model`);
		console.log(`This computer: ${describe(computer)}\nSuggested: ${best.title}. ${best.note}`);
		if (best.installed) return console.log('It is installed already.');
		if (process.stdin.isTTY && /^n/i.test(await ask(`Download it (${best.downloadGb} GB)? [Y/n] `))) return console.log('Nothing was installed. All models: waw-code-device model');
		name = best.name;
	}
	await client.call('POST', `/models/${encodeURIComponent(name)}`);
	let last = '';
	for (;;) {
		const one = (await list()).models.find((item) => item.name === name)!;
		if (one.progress) {
			const line = `${one.progress.status} ${one.progress.percent}%`;
			if (line !== last) console.log(line);
			last = line;
		} else {
			if (one.error) throw new Error(one.error);
			if (one.installed) return console.log(`${one.title} is installed.`);
		}
		await wait(2000);
	}
}

async function main(argv: string[]): Promise<void> {
	const [command, ...args] = argv;
	switch (command) {
		case undefined:
		case 'help':
		case '--help':
		case '-h':
			return console.log(HELP);
		case '--version':
		case '-v':
			return console.log(VERSION);
		case 'setup':
			if (args.includes('--remove')) {
				if (process.platform === 'win32' || process.platform === 'darwin') await stop();
				return console.log(removeSetup());
			}
			console.log(setup(process.execPath, cli));
			// systemd started it; elsewhere the entry works from the next sign-in.
			if (process.platform !== 'linux') {
				// After an update the older one still runs.
				const old = await client.process();
				if (old && old.version !== VERSION && (await client.running())) await stop(old.pid);
				await start();
			}
			else console.log(`Next: ${process.getuid?.() === 0 ? 'sudo ' : ''}waw-code-device link`);
			return;
		case 'start':
			return args.includes('--foreground') ? foreground() : start();
		case 'stop':
			return stop();
		case 'status':
			return status();
		case 'link':
			return link(args);
		case 'unlink':
			await client.call('DELETE', '/link');
			return console.log('This device is no longer linked to your wawCode account.');
		case 'github':
			return github();
		case 'approvals':
			return approvals(args[0]);
		case 'remote-approvals': {
			if (args[0] !== 'on' && args[0] !== 'off') throw new Error('Say on or off.');
			await client.call('PATCH', '/settings', { allowRemoteApprovals: args[0] === 'on' });
			return console.log(args[0] === 'on' ? 'Anyone signed in to your wawCode account can now approve commands and changes on this device.' : 'Approvals are answered on this device only.');
		}
		case 'organizations': {
			const { organizations, linked } = await client.call<DeviceState>('GET', '/state');
			if (!linked) throw new Error('Link this device first: waw-code-device link');
			return console.log(organizations.map((one) => `${one.name} (${one.id}): ${one.shared ? 'may use the local models' : 'not shared'}`).join('\n') || `You are in no organization. Make one on ${SITE}/projects`);
		}
		case 'share':
		case 'unshare': {
			if (!args.length) throw new Error(`Which organization? See: waw-code-device organizations`);
			const path = `/organizations/${encodeURIComponent(args.join(' '))}/share`;
			const { name } = await client.call<{ name: string }>(command === 'share' ? 'POST' : 'DELETE', path);
			if (command === 'unshare') return console.log(`${name} cannot use this device any more.`);
			console.log(`Members of ${name} can now chat with this device's local models.\nYour accounts, files, commands and sessions stay private. What they write is processed on this device.`);
			const { models } = await client.call<DeviceState>('GET', '/state');
			if (!models.models.some((one) => one.installed)) console.log('There is no local model yet: waw-code-device model qwen');
			return;
		}
		case 'name':
			await client.call('PATCH', '/settings', { name: args.join(' ') });
			return console.log('Saved.');
		case 'workspaces':
			await client.call('PATCH', '/settings', { workspaces: args.join(' ') });
			return console.log('Saved. It is used from the next start.');
		case 'add':
			return add(args);
		case 'login':
			return login(await findAccount(args.filter((arg) => !arg.startsWith('--')).join(' ') || undefined), args);
		case 'logout':
			await client.call('POST', `${pathOf(await findAccount(args.join(' ')))}/logout`);
			return console.log('Signed out on this device.');
		case 'remove': {
			const account = await findAccount(args.filter((arg) => arg !== '--yes').join(' '));
			if (!args.includes('--yes') && (await ask(`Sign out ${account.title} and delete its sessions on this device? Type yes: `)) !== 'yes') return console.log('Nothing was removed.');
			await client.call('DELETE', pathOf(account));
			return console.log('Removed.');
		}
		case 'usage': {
			const { accounts } = await client.call<DeviceState>('GET', '/state');
			const ready = accounts.filter((account) => account.state === 'ready');
			if (!ready.length) return console.log('No signed-in account.');
			const lines = await Promise.all(ready.map(async (account) => `${account.title}: ${usageLine((await client.call<{ usage?: Usage }>('POST', `${pathOf(account)}/usage`)).usage)}`));
			return console.log(lines.join('\n'));
		}
		case 'update': {
			console.log('Installing the newest versions...');
			const versions = await client.call<Array<{ kind: string; version?: string }>>('POST', '/tools/update');
			return console.log(versions.map(({ kind, version }) => `${kind} ${version}`).join('\n') || 'There is nothing to update.');
		}
		case 'env': {
			const [agent, ...pairs] = args;
			const env = Object.fromEntries(pairs.map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]));
			if (!agent || !pairs.length || pairs.some((pair) => pair.indexOf('=') < 1)) throw new Error('Use: waw-code-device env waw-code NAME=VALUE');
			await client.call('PATCH', `/agents/${encodeURIComponent(agent)}`, { env });
			return console.log('Saved.');
		}
		case 'model':
			return model(args[0]);
		case 'ollama':
			console.log('Installing Ollama (about 2 GB, this can take a while)...');
			await client.call('POST', '/ollama');
			return console.log('Installed.');
		default:
			throw new Error(`There is no command ${command}. See: waw-code-device help`);
	}
}

main(process.argv.slice(2)).catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
});
