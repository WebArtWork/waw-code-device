import { randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { deleteApp, initializeApp, type FirebaseApp } from '@firebase/app';
import { GoogleAuthProvider, initializeAuth, signInWithCredential, signOut, type Auth, type Persistence } from '@firebase/auth';
import { getFirestore, terminate, type Firestore } from '@firebase/firestore';
import { readJson, writeJson } from './store.js';

export const SITE = 'https://code.webart.work';

/** Public web config of the shared Web Art Work project, the same as in the wawCode app; the rules guard the data. */
const FIREBASE = {
	apiKey: 'AIzaSyBm-sCDqmFwHKEta6uZmp7ILmm4Pc_CrWc',
	authDomain: 'webart-work.firebaseapp.com',
	projectId: 'webart-work',
	storageBucket: 'webart-work.firebasestorage.app',
	messagingSenderId: '393420038189',
	appId: '1:393420038189:web:855aa6acb185d884e9d8a4',
};

const CALLBACK = '/desktop-auth/callback';
const LINK_CODE = /^waw1\.([\w-]+\.[\w-]+\.[\w-]+)$/;

/** The Google token inside the code that code.webart.work/link-device shows. */
export function readLinkCode(code: string): string {
	const token = LINK_CODE.exec(code.replace(/\s+/g, ''))?.[1];
	if (!token) throw new Error('This is not a device code. Copy the whole code from the page again.');
	return token;
}

/** Firebase Auth keeps its sign-in through this; in Node.js it has only a memory one of its own. */
function filePersistence(file: string): Persistence {
	let cache: Record<string, unknown> | undefined;
	const load = async () => (cache ??= await readJson<Record<string, unknown>>(file, {}));
	class FilePersistence {
		static type = 'LOCAL' as const;
		readonly type = 'LOCAL' as const;
		async _isAvailable() {
			return true;
		}
		async _set(key: string, value: unknown) {
			(await load())[key] = value;
			await writeJson(file, cache);
		}
		async _get(key: string) {
			return (await load())[key] ?? null;
		}
		async _remove(key: string) {
			delete (await load())[key];
			await writeJson(file, cache);
		}
		_addListener() {}
		_removeListener() {}
	}
	return FilePersistence as unknown as Persistence;
}

/** The device's own sign-in to the wawCode account, kept in <home>/link.json. */
export class Link {
	private app?: FirebaseApp;
	private auth?: Auth;
	private db?: Firestore;
	private waiting?: { servers: Server[]; timer: NodeJS.Timeout };
	private failure?: string;

	constructor(
		private readonly home: string,
		private readonly changed: () => void,
	) {}

	get user(): { uid: string; email: string } | undefined {
		const user = this.auth?.currentUser;
		return user ? { uid: user.uid, email: user.email ?? '' } : undefined;
	}

	get error(): string | undefined {
		return this.failure;
	}

	get firestore(): Firestore {
		if (!this.app) throw new Error('This device is not linked.');
		return (this.db ??= getFirestore(this.app));
	}

	/** Restores the saved sign-in. */
	async start(): Promise<void> {
		this.app ??= initializeApp(FIREBASE, 'waw-code-device');
		this.auth ??= initializeAuth(this.app, { persistence: filePersistence(join(this.home, 'link.json')) });
		await this.auth.authStateReady();
	}

	async stop(): Promise<void> {
		this.stopWaiting();
		if (this.db) await terminate(this.db).catch(() => undefined);
		if (this.app) await deleteApp(this.app).catch(() => undefined);
		this.db = undefined;
		this.auth = undefined;
		this.app = undefined;
	}

	async signIn(idToken: string): Promise<void> {
		await this.start();
		this.failure = undefined;
		try {
			await signInWithCredential(this.auth!, GoogleAuthProvider.credential(idToken));
		} catch (error) {
			throw new Error(`Google did not accept the sign-in (${(error as { code?: string }).code ?? 'unknown'}). The code is valid for one hour: get a new one.`);
		}
		this.changed();
	}

	async signOut(): Promise<void> {
		if (this.auth) await signOut(this.auth);
		this.changed();
	}

	/**
	 * Sign-in on this computer: a page of code.webart.work signs in with Google and hands the token to a server that
	 * listens here for a few minutes, the way the desktop app does it.
	 */
	async startInBrowser(): Promise<string> {
		this.stopWaiting();
		this.failure = undefined;
		const state = randomBytes(24).toString('hex');
		const server = createServer((req, res) => {
			const url = new URL(req.url ?? '/', 'http://localhost');
			const page = (status: number, text: string) =>
				res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }).end(
					`<!doctype html><html lang="en"><meta charset="utf-8"><title>wawCode device</title><body style="font:16px system-ui;display:grid;place-items:center;min-height:90vh"><p>${text}</p>`,
				);
			if (url.pathname !== CALLBACK || url.searchParams.get('state') !== state) return void page(404, 'This link has expired.');
			const token = url.searchParams.get('id_token');
			if (!token) {
				this.failure = 'The sign-in was cancelled.';
				page(200, 'The sign-in was cancelled. You can close this tab.');
				this.stopWaiting();
				this.changed();
				return;
			}
			this.signIn(token).then(
				() => page(200, 'This device is linked. You can close this tab.'),
				(error: Error) => {
					this.failure = error.message;
					page(200, 'The device could not be linked. Try again.');
					this.changed();
				},
			).finally(() => this.stopWaiting());
		});
		await new Promise<void>((done, reject) => {
			server.once('error', reject);
			server.listen(0, '127.0.0.1', done);
		});
		const timer = setTimeout(() => this.stopWaiting(), 10 * 60_000);
		timer.unref();
		this.waiting = { servers: [server], timer };
		const callback = `http://127.0.0.1:${(server.address() as AddressInfo).port}${CALLBACK}`;
		return `${SITE}/desktop-auth?${new URLSearchParams({ state, callback })}`;
	}

	private stopWaiting(): void {
		if (!this.waiting) return;
		clearTimeout(this.waiting.timer);
		for (const server of this.waiting.servers) server.close();
		this.waiting = undefined;
	}
}
