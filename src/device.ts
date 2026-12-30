import { randomBytes } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { AgentClient } from '@wawjs/ai-client';
import type { AgentServer } from '@wawjs/ai-core';
import { freePort, Host, type HostAgent } from '@wawjs/ai-host/node';
import { AccountAgent } from './agent.js';
import { ClaudeDriver } from './drivers/claude.js';
import { CodexDriver } from './drivers/codex.js';
import { GrokDriver } from './drivers/grok.js';
import type { AccountDriver, AccountStatus, LoginMethod, LoginStep } from './drivers/driver.js';
import { Link } from './link.js';
import { MemberChat } from './members.js';
import { Models, type ModelsState } from './models.js';
import { NOTES_COMMIT } from './notes.js';
import { Organizations, type OrganizationView } from './organizations.js';
import { RelayBridge } from './relay/bridge.js';
import { firestoreRelayStore, organizationRelayStore } from './relay/firestore.js';
import { patientFetch } from './fetch.js';
import { Github } from './github.js';
import { moveIn, ProjectFolders } from './projects.js';
import { cleanName, type Decision, type PendingApproval, MAX_MEMBER_PROMPT, MAX_PROMPT } from './relay/model.js';
import { configFile, newToken, readJson, SERVICE_HOME, SERVICE_WORKSPACES, VERSION, writeJson, type AccountKind, type AccountRecord, type DeviceConfig } from './store.js';
import { Tools } from './tools.js';
import type { Usage } from './usage.js';

/** The desktop app, and the app's development server. */
export const APP_ORIGINS = ['capacitor-electron://localhost', 'http://localhost:4200'];
const FIRST_ACCOUNT_PORT = 53211;
const KIND_TITLES: Record<AccountKind, string> = { codex: 'Codex', claude: 'Claude', grok: 'Grok' };
export const ACCOUNT_KINDS = Object.keys(KIND_TITLES) as AccountKind[];

export class DeviceError extends Error {
	constructor(
		readonly status: 400 | 404 | 409 | 504,
		message: string,
	) {
		super(message);
	}
}

export interface AccountView extends AccountStatus {
	id: string;
	kind: AccountKind;
	name: string;
	/** What the agent is called in the apps, such as "Codex: Work". */
	title: string;
	/** The agent API of this account, on this computer only. */
	url: string;
	token: string;
	cliVersion?: string;
	usage?: Usage;
	login?: LoginStep;
	loginError?: string;
	/** Someone else signed in than before. */
	previousEmail?: string;
}

export interface DeviceState {
	version: string;
	id: string;
	name: string;
	platform: string;
	workspaces: string;
	allowRemoteApprovals: boolean;
	/** Agents work in the sessions of projects without asking. */
	autoApprove: boolean;
	/** The GitHub account of this computer, or why it has none (see github.ts). */
	github?: string;
	linked?: { email: string };
	linkError?: string;
	/** Why the connection to the other devices does not work. */
	relayError?: string;
	/** The kinds of account this version can add. */
	accountKinds: AccountKind[];
	accounts: AccountView[];
	agents: Array<Pick<HostAgent, 'name' | 'title' | 'version' | 'url' | 'token' | 'running' | 'error'>>;
	models: ModelsState;
	/** The account's organizations; the members of a shared one may use this device's local models, and nothing else. */
	organizations: OrganizationView[];
	/** Turns of other devices that wait for a person here. */
	approvals: PendingApproval[];
}

interface Account {
	record: AccountRecord;
	driver: AccountDriver;
	agent: AccountAgent;
	/** Where it works until it starts again, also when the setting has changed since. */
	root: string;
	server?: AgentServer;
	installing: boolean;
	installError?: string;
	previousEmail?: string;
}

const LEAVE_MS = 6_000;
const SAVE_MS = 15_000;

/** Firestore answers a write only when it is stored, so without a connection it says nothing at all. */
async function saved(write: Promise<void>): Promise<void> {
	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<never>((_, refuse) => {
		timer = setTimeout(() => refuse(new DeviceError(504, 'There is no connection to your account now. The change is made when it is back, if the device keeps running.')), SAVE_MS);
	});
	await Promise.race([write, late]).finally(() => clearTimeout(timer));
}

interface Shared {
	bridge: RelayBridge;
	/** What it was started with; another value needs a new bridge. */
	key: string;
	error?: string;
	pending: PendingApproval[];
}

export interface DeviceOptions {
	home: string;
	tools?: Tools;
	models?: Models;
	/** For tests: the CLI of an account. */
	makeDriver?: (record: AccountRecord, folder: string, changed: () => void) => AccountDriver;
	link?: Link;
	projects?: ProjectFolders;
	github?: Github;
}

/** This computer as a wawCode device: its accounts, agents and models, and the link to the person's other devices. */
export class Device {
	readonly home: string;
	private config!: DeviceConfig;
	private readonly accounts = new Map<string, Account>();
	private readonly tools: Tools;
	private readonly models: Models;
	private readonly link: Link;
	private host!: Host;
	private readonly shared = new Map<string, Shared>();
	private readonly members: MemberChat;
	private organizations?: Organizations;
	private readonly projects: ProjectFolders;
	/** Where the host's agents work, each in a folder of its name, until the device starts again. */
	private agentsRoot = '';
	private readonly github: Github;
	private syncing: Promise<void> = Promise.resolve();
	/** Bridges that are taking themselves off the lists. */
	private readonly leaving = new Set<Promise<void>>();
	private syncQueued = false;
	private saving: Promise<void> = Promise.resolve();
	private stopped = false;
	private notesTimer?: NodeJS.Timeout;

	constructor(private readonly options: DeviceOptions) {
		this.home = options.home;
		this.tools = options.tools ?? new Tools(options.home);
		this.models = options.models ?? new Models(() => undefined);
		this.members = new MemberChat({ folder: join(options.home, 'members'), models: () => this.models.installed() });
		this.projects = options.projects ?? new ProjectFolders();
		this.github = options.github ?? new Github();
		this.link = options.link ?? new Link(options.home, () => this.sync());
	}

	async start(): Promise<void> {
		await mkdir(this.home, { recursive: true, mode: 0o700 });
		const service = this.home === SERVICE_HOME;
		const saved = await readJson<Partial<DeviceConfig>>(configFile(this.home), {});
		this.config = {
			id: saved.id ?? `d${randomBytes(9).toString('hex')}`,
			name: saved.name ?? (cleanName(hostname()) || 'Device'),
			allowRemoteApprovals: saved.allowRemoteApprovals ?? false,
			autoApprove: saved.autoApprove ?? false,
			// The folder wawCode itself uses, so every agent works on the same projects.
			workspaces: saved.workspaces ?? (service ? SERVICE_WORKSPACES : join(homedir(), 'AI', 'waw-code')),
			accounts: saved.accounts ?? [],
			...(saved.notesCommit ? { notesCommit: saved.notesCommit } : {}),
		};
		await this.save();
		await mkdir(this.config.workspaces, { recursive: true });
		this.agentsRoot = basename(this.config.workspaces) === 'waw-code' ? dirname(this.config.workspaces) : this.config.workspaces;
		this.host = new Host({
			root: join(this.home, 'host'),
			// The host adds the agent's name to its folder.
			workspaces: this.agentsRoot,
			corsOrigins: APP_ORIGINS,
			onChange: () => this.sync(),
		});
		await Promise.all(this.config.accounts.map((record) => this.open(record)));
		// wawCode may take half a minute to answer; onChange lists it when it does.
		void this.host.startAutostart();
		await this.link.start().catch((error: unknown) => console.error('Link:', error instanceof Error ? error.message : error));
		this.sync();
		void this.refreshNotes();
	}

	/** Once after an update of the notes, so that notes a person tries out with the model's own setup stay. */
	private async refreshNotes(): Promise<void> {
		if (this.stopped || this.config.notesCommit === NOTES_COMMIT) return;
		const done = await this.models.refreshNotes().catch((error: unknown) => {
			console.error('Notes of the local models:', error instanceof Error ? error.message : error);
			return false;
		});
		if (this.stopped) return;
		if (done && (await this.saveNotesCommit())) return;
		// Stopping while the file was written: no new timer.
		if (!this.stopped) this.notesTimer = setTimeout(() => void this.refreshNotes(), 10 * 60_000).unref();
	}

	private async saveNotesCommit(): Promise<boolean> {
		const before = this.config.notesCommit;
		this.config.notesCommit = NOTES_COMMIT;
		try {
			await this.save();
			return true;
		} catch (error) {
			this.config.notesCommit = before;
			console.error('Notes of the local models:', error instanceof Error ? error.message : error);
			return false;
		}
	}

	async stop(): Promise<void> {
		this.stopped = true;
		clearTimeout(this.notesTimer);
		await this.syncing;
		this.organizations?.stop();
		await this.leaveAll();
		await Promise.all([...this.accounts.values()].map((account) => this.close(account)));
		this.host.stopAll();
		await this.link.stop();
	}

	private save(): Promise<void> {
		this.saving = this.saving.catch(() => undefined).then(() => writeJson(configFile(this.home), this.config));
		return this.saving;
	}

	async state(): Promise<DeviceState> {
		const github = await this.github.status();
		const relayError = [...this.shared.values()].find((shared) => shared.error)?.error;
		return {
			version: VERSION,
			id: this.config.id,
			name: this.config.name,
			platform: process.platform,
			workspaces: this.config.workspaces,
			allowRemoteApprovals: this.config.allowRemoteApprovals,
			autoApprove: this.config.autoApprove,
			...(github ? { github } : {}),
			...(this.link.user ? { linked: { email: this.link.user.email } } : {}),
			...(this.link.error ? { linkError: this.link.error } : {}),
			...(relayError ? { relayError } : {}),
			accountKinds: ACCOUNT_KINDS,
			// In the order they were added, whichever opened first.
			accounts: this.config.accounts.flatMap(({ id }) => this.accounts.get(id) ?? []).map((account) => this.view(account)),
			agents: (await this.host.list()).map(({ name, title, version, url, token, running, error }) => ({ name, title, version, url, token, running, ...(error ? { error } : {}) })),
			models: await this.models.state(),
			organizations: this.organizations?.list() ?? [],
			approvals: [...this.shared.values()].flatMap((shared) => shared.pending),
		};
	}

	private title(record: AccountRecord): string {
		return `${KIND_TITLES[record.kind]}: ${record.name}`;
	}

	private view(account: Account): AccountView {
		const { record, driver } = account;
		const version = this.tools.version(record.kind);
		const usage = driver.usage();
		const login = driver.login();
		const loginError = driver.loginError();
		return {
			id: record.id,
			kind: record.kind,
			name: record.name,
			title: this.title(record),
			url: `http://127.0.0.1:${record.port}`,
			token: record.token,
			...(account.installing ? { state: 'installing' as const } : account.installError ? { state: 'error' as const, error: account.installError } : driver.status()),
			...(version ? { cliVersion: version } : {}),
			...(usage ? { usage } : {}),
			...(login ? { login } : {}),
			...(loginError ? { loginError } : {}),
			...(account.previousEmail ? { previousEmail: account.previousEmail } : {}),
		};
	}

	// Settings

	/** After a sign-in to GitHub on this computer: the other devices see it at the next heartbeat. */
	checkGithub(): Promise<string | undefined> {
		this.github.forget();
		return this.github.check();
	}

	async update(changes: { name?: string; allowRemoteApprovals?: boolean; autoApprove?: boolean; workspaces?: string }): Promise<void> {
		if (changes.name !== undefined) {
			const name = cleanName(changes.name);
			if (!name) throw new DeviceError(400, 'A device needs a name.');
			this.config.name = name;
		}
		if (changes.allowRemoteApprovals !== undefined) this.config.allowRemoteApprovals = changes.allowRemoteApprovals === true;
		if (changes.autoApprove !== undefined) this.config.autoApprove = changes.autoApprove === true;
		if (changes.workspaces !== undefined) {
			if (!changes.workspaces.trim()) throw new DeviceError(400, 'Give a folder.');
			// Read at the next start: running sessions keep their folder.
			this.config.workspaces = resolve(changes.workspaces);
			await mkdir(this.config.workspaces, { recursive: true });
		}
		await this.save();
		this.sync();
	}

	// Accounts

	private account(id: string): Account {
		const account = this.accounts.get(id) ?? [...this.accounts.values()].find(({ record }) => record.name === id || this.title(record) === id);
		if (!account) throw new DeviceError(404, `There is no account ${id} on this device.`);
		return account;
	}

	private folder(record: AccountRecord): string {
		return join(this.home, 'accounts', record.id);
	}

	private accountName(name: string | undefined, kind: AccountKind, except?: string): string {
		const taken = new Set(this.config.accounts.filter((one) => one.kind === kind && one.id !== except).map((one) => one.name.toLowerCase()));
		const clean = (name ?? '').trim().slice(0, 40);
		if (clean) {
			if (taken.has(clean.toLowerCase())) throw new DeviceError(409, `There is already a ${KIND_TITLES[kind]} account named ${clean}.`);
			return clean;
		}
		for (let number = 1; ; number++) {
			const candidate = number === 1 ? 'Main' : `Account ${number}`;
			if (!taken.has(candidate.toLowerCase())) return candidate;
		}
	}

	async addAccount(kind: AccountKind, name?: string): Promise<AccountView> {
		if (!ACCOUNT_KINDS.includes(kind)) throw new DeviceError(400, `An account is one of: ${ACCOUNT_KINDS.join(', ')}.`);
		const record: AccountRecord = { id: `${kind}-${randomBytes(4).toString('hex')}`, kind, name: this.accountName(name, kind), port: 0, token: newToken() };
		this.config.accounts.push(record);
		await this.open(record);
		return this.view(this.accounts.get(record.id)!);
	}

	private async open(record: AccountRecord): Promise<void> {
		const folder = this.folder(record);
		await mkdir(folder, { recursive: true, mode: 0o700 });
		const changed = () => this.onAccount(record.id);
		const driver =
			this.options.makeDriver?.(record, folder, changed) ??
			(record.kind === 'claude'
				? new ClaudeDriver(folder, () => this.tools.command('claude'), changed)
				: new (record.kind === 'grok' ? GrokDriver : CodexDriver)(folder, () => this.tools.command(record.kind), VERSION, changed));
		const root = this.config.workspaces;
		const agent = new AccountAgent({
			name: this.title(record),
			version: VERSION,
			description: `${KIND_TITLES[record.kind]} on ${this.config.name}`,
			folder,
			workspaces: root,
			driver,
		});
		const account: Account = { record, driver, agent, root, installing: !this.options.makeDriver && !this.tools.version(record.kind) };
		this.accounts.set(record.id, account);
		const taken = new Set(this.config.accounts.filter((one) => one !== record).map((one) => one.port));
		let port = await freePort(record.port || FIRST_ACCOUNT_PORT, taken);
		// Right after a restart the old port may still be closing: keep it when it comes free.
		for (let tries = 0; record.port && port !== record.port && tries < 10; tries++) {
			await new Promise((done) => setTimeout(done, 200));
			port = await freePort(record.port, taken);
		}
		record.port = port;
		account.server = await agent.serve({ port: record.port, token: record.token, corsOrigins: APP_ORIGINS });
		await this.save();
		void this.prepare(account);
	}

	/** Installs the CLI when it is missing (a few hundred megabytes, so in the background), then starts it. */
	private async prepare(account: Account): Promise<void> {
		try {
			if (!this.options.makeDriver) await this.tools.ensure(account.record.kind);
			account.installError = undefined;
		} catch (error) {
			account.installError = error instanceof Error ? error.message : String(error);
			return;
		} finally {
			account.installing = false;
		}
		if (!this.stopped && this.accounts.get(account.record.id) === account) await account.driver.start();
	}

	private onAccount(id: string): void {
		const account = this.accounts.get(id);
		if (!account) return;
		const { state, email } = account.driver.status();
		if (state === 'ready' && email && email !== account.record.email) {
			account.previousEmail = account.record.email;
			account.record.email = email;
			void this.save();
		}
		this.sync();
	}

	private async close(account: Account): Promise<void> {
		await account.server?.close();
		await account.driver.stop();
	}

	async renameAccount(id: string, name: string): Promise<void> {
		const account = this.account(id);
		if (!name.trim()) throw new DeviceError(400, 'An account needs a name.');
		account.record.name = this.accountName(name, account.record.kind, account.record.id);
		account.agent.rename(this.title(account.record));
		await this.save();
		this.sync();
	}

	/** Signs the account out on this device and removes it, its sessions too. Project files stay. */
	async removeAccount(id: string): Promise<void> {
		const account = this.account(id);
		await account.driver.logout().catch(() => undefined);
		this.accounts.delete(account.record.id);
		this.config.accounts = this.config.accounts.filter((one) => one !== account.record);
		await this.close(account);
		await this.save();
		// On Windows the CLI may hold its files for a moment after it ends.
		await rm(this.folder(account.record), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
		this.sync();
	}

	async retryAccount(id: string): Promise<void> {
		const account = this.account(id);
		if (account.installing) return;
		account.installing = !this.options.makeDriver && !this.tools.version(account.record.kind);
		void this.prepare(account);
	}

	async login(id: string, method: LoginMethod): Promise<LoginStep> {
		const account = this.account(id);
		if (account.installing) throw new DeviceError(409, `${KIND_TITLES[account.record.kind]} is still being installed.`);
		if (account.installError) throw new DeviceError(409, account.installError);
		return account.driver.startLogin(method);
	}

	finishLogin(id: string, code: string): Promise<void> {
		return this.account(id).driver.finishLogin(code);
	}

	cancelLogin(id: string): Promise<void> {
		return this.account(id).driver.cancelLogin();
	}

	logout(id: string): Promise<void> {
		return this.account(id).driver.logout();
	}

	async refreshUsage(id: string): Promise<Usage | undefined> {
		return this.account(id).driver.refreshUsage();
	}

	/** Installs the newest version of every CLI in use. Their running turns are stopped. */
	async updateTools(): Promise<Array<{ kind: AccountKind; version?: string }>> {
		const kinds = [...new Set(this.config.accounts.map((record) => record.kind))];
		return Promise.all(
			kinds.map(async (kind) => {
				const accounts = [...this.accounts.values()].filter(({ record }) => record.kind === kind);
				accounts.forEach((account) => (account.installing = true));
				await Promise.all(accounts.map(({ driver }) => driver.stop()));
				try {
					await this.tools.install(kind);
				} finally {
					// The version from before still runs when the new one could not be installed.
					await Promise.all(accounts.map((account) => this.prepare(account)));
				}
				const version = this.tools.version(kind);
				return { kind, ...(version ? { version } : {}) };
			}),
		);
	}

	// wawCode and local models

	async addAgent(name: string): Promise<void> {
		await this.host.add({ name });
		await this.host.start(name);
	}

	async setAgentEnv(name: string, set: Record<string, string>): Promise<void> {
		await this.host.setEnv(name, set);
	}

	async removeAgent(name: string): Promise<void> {
		await this.host.remove(name);
	}

	/** Starts the install; its progress is in the state. */
	async installModel(name: string): Promise<void> {
		// A refusal is always the answer to this call: nothing in the state would tell it.
		const job = this.models.download(await this.models.check(name));
		// Only an immediate refusal is an answer to this call; a later failure is shown with the model.
		await Promise.race([job, new Promise((done) => setTimeout(done, 1500))]);
		job.catch(() => undefined);
	}

	async installOllama(): Promise<void> {
		await this.host.installOllama();
	}

	// The link to the person's other devices

	linkInBrowser(): Promise<string> {
		return this.link.startInBrowser();
	}

	linkWithToken(idToken: string): Promise<void> {
		return this.link.signIn(idToken);
	}

	// Organizations

	private organization(name: string): OrganizationView {
		if (!this.organizations) throw new DeviceError(409, 'Link this device to your account first.');
		const lower = name.trim().toLowerCase();
		const all = this.organizations.list();
		const exact = all.find((one) => one.id === name.trim());
		if (exact) return exact;
		const found = all.filter((one) => one.name.toLowerCase() === lower);
		if (found.length === 1) return found[0]!;
		throw new DeviceError(404, `${found.length ? 'Several organizations have this name; use the id' : `You are in no organization named ${name}`}. Yours: ${all.map((one) => `${one.name} (${one.id})`).join(', ') || 'none'}.`);
	}

	/** Lets the members of an organization use this device's local models. Accounts, files and sessions stay private. */
	async shareWith(name: string): Promise<OrganizationView> {
		const found = this.organization(name);
		await saved(this.organizations!.share(found.id, this.config.name));
		return { ...found, shared: true };
	}

	async unshareWith(name: string): Promise<OrganizationView> {
		const found = this.organization(name);
		await saved(this.organizations!.unshare(found.id));
		return { ...found, shared: false };
	}

	/** Follows the organizations of whoever is linked now. */
	private followOrganizations(user: { uid: string; email: string } | undefined): void {
		if (user && this.organizations?.documentId === `${user.uid}_${this.config.id}`) return;
		this.organizations?.stop();
		this.organizations = user ? new Organizations({ db: this.link.firestore, user, deviceId: this.config.id, changed: () => this.sync() }) : undefined;
	}

	async unlink(): Promise<void> {
		// The device leaves the list while it may still write there.
		await this.syncing;
		await this.leaveAll();
		this.followOrganizations(undefined);
		await this.link.signOut();
	}

	async answer(callId: string, decision: Decision): Promise<void> {
		const shared = [...this.shared.values()].find(({ pending }) => pending.some((one) => one.callId === callId));
		if (!shared) throw new DeviceError(404, 'This approval is not waiting any more.');
		await shared.bridge.resolve(callId, decision);
	}

	/** Stops a bridge. Nothing waits for it here: its last write may need a connection that is down. */
	private leave(bridge: RelayBridge): void {
		const left: Promise<void> = bridge.stop().finally(() => this.leaving.delete(left));
		this.leaving.add(left);
	}

	/** The turns end at once; taking the agents off the lists needs the connection, so that is waited for only a while. */
	private async leaveAll(): Promise<void> {
		for (const { bridge } of this.shared.values()) this.leave(bridge);
		this.shared.clear();
		let timer: NodeJS.Timeout | undefined;
		await Promise.race([Promise.all(this.leaving), new Promise((done) => (timer = setTimeout(done, LEAVE_MS)))]);
		clearTimeout(timer);
	}

	/** Lists every working agent of this device for the account's other devices, and takes the rest off. */
	private sync(): void {
		if (this.syncQueued || this.stopped) return;
		this.syncQueued = true;
		this.syncing = this.syncing
			.then(async () => {
				this.syncQueued = false;
				if (!this.stopped) await this.applySync();
			})
			.catch((error: unknown) => console.error('Relay:', error instanceof Error ? error.message : error));
	}

	private async applySync(): Promise<void> {
		const user = this.link.user;
		this.followOrganizations(user);
		const wanted = new Map<string, { agentName: string; url: string; token: string; root: string; usage?: () => string | undefined }>();
		if (user) {
			for (const { record, driver, root } of this.accounts.values()) {
				if (driver.status().state !== 'ready') continue;
				wanted.set(`${this.config.id}-${record.id}`, {
					agentName: this.title(record),
					url: `http://127.0.0.1:${record.port}`,
					token: record.token,
					root,
					usage: () => {
						const usage = driver.usage();
						return usage && JSON.stringify(usage);
					},
				});
			}
			for (const agent of await this.host.list()) {
				if (agent.running) wanted.set(`${this.config.id}-${agent.name}`, { agentName: agent.title, url: agent.url, token: agent.token, root: join(this.agentsRoot, agent.name) });
			}
		}
		// One bridge for each organization this computer is shared with; it reaches the local models only.
		const orgs = new Map((this.organizations?.list() ?? []).filter((one) => one.shared).map((one) => [`org:${one.id}`, one.id]));
		const keyOf = (id: string) => {
			if (orgs.has(id)) return JSON.stringify([user!.uid, id]);
			const one = wanted.get(id);
			return one ? JSON.stringify([user!.uid, this.config.name, one.agentName, one.url]) : '';
		};
		for (const [id, shared] of [...this.shared]) {
			if (shared.key === keyOf(id)) continue;
			this.shared.delete(id);
			this.leave(shared.bridge);
		}
		for (const [id, agent] of wanted) {
			if (this.shared.has(id)) continue;
			const client = new AgentClient({ url: agent.url, token: agent.token }, patientFetch);
			const shared: Shared = {
				key: keyOf(id),
				pending: [],
				bridge: new RelayBridge({
					store: firestoreRelayStore(this.link.firestore, user!.uid),
					client,
					model: async () => (await client.info(AbortSignal.timeout(3000))).model,
					device: { id, name: this.config.name, platform: process.platform, agentName: agent.agentName, machineId: this.config.id, maxPrompt: MAX_PROMPT },
					allowRemoteApprovals: () => this.config.allowRemoteApprovals,
					autoApprove: () => this.config.autoApprove,
					github: this.github,
					prepare: async (project, sessionId, { first, signal }) => {
						const { folder, note } = await this.projects.prepare(agent.root, project, { refresh: first, signal });
						if (first) await moveIn(client, sessionId, project.name || folder, folder);
						return note;
					},
					...(agent.usage ? { usage: agent.usage } : {}),
					onRemoved: () => {
						console.log('This device was removed from the account on another device: unlinking.');
						void this.unlink();
					},
					onPending: (pending) => (shared.pending = pending),
					onState: (state, message) => (shared.error = state === 'error' ? message : undefined),
				}),
			};
			this.shared.set(id, shared);
			// Not awaited: without a connection it goes on trying, and a later change must not wait for that.
			void shared.bridge.start();
		}
		for (const [id, orgId] of orgs) {
			if (this.shared.has(id)) continue;
			const config = this.config;
			const shared: Shared = {
				key: keyOf(id),
				pending: [],
				bridge: new RelayBridge({
					store: organizationRelayStore(this.link.firestore, orgId, () => this.models.installed()),
					client: this.members,
					device: {
						id: this.organizations!.documentId,
						// Read at each heartbeat, so a new name needs no new bridge.
						get name() {
							return config.name;
						},
						platform: '',
						agentName: '',
						maxPrompt: MAX_MEMBER_PROMPT,
					},
					allowRemoteApprovals: () => false,
					onState: (state, message) => (shared.error = state === 'error' ? message : undefined),
				}),
			};
			this.shared.set(id, shared);
			// Not awaited: without a connection it goes on trying, and a later change must not wait for that.
			void shared.bridge.start();
		}
	}
}
