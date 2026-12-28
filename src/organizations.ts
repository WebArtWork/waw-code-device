import { collection, deleteDoc, doc, getDocFromServer, onSnapshot, query, serverTimestamp, setDoc, updateDoc, where, type Firestore } from '@firebase/firestore';
import { cleanName, MAX_MEMBER_PROMPT } from './relay/model.js';

const APP_ID = 'waw-code';
const RETRY_MS = 60_000;

export interface OrganizationView {
	id: string;
	name: string;
	/** Its members may use this computer's local models. */
	shared: boolean;
}

export interface OrganizationsOptions {
	db: Firestore;
	user: { uid: string; email: string };
	deviceId: string;
	changed: () => void;
}

/** The organizations of the linked account, and in which of them this computer's local models are shared. Live. */
export class Organizations {
	/** The computer's document in each organization: the rules want the person's uid first. */
	readonly documentId: string;
	private readonly names = new Map<string, string>();
	private readonly sharedIn = new Set<string>();
	private readonly stops = new Map<string, () => void>();
	private stopList: (() => void) | undefined;
	private retry: NodeJS.Timeout | undefined;
	private stopped = false;
	private changes: Promise<void> = Promise.resolve();

	constructor(private readonly options: OrganizationsOptions) {
		this.documentId = `${options.user.uid}_${options.deviceId}`;
		this.watch();
	}

	list(): OrganizationView[] {
		return [...this.names].map(([id, name]) => ({ id, name, shared: this.sharedIn.has(id) })).sort((a, b) => a.name.localeCompare(b.name));
	}

	stop(): void {
		this.stopped = true;
		clearTimeout(this.retry);
		this.stopList?.();
		for (const id of [...this.stops.keys()]) this.leave(id);
	}

	/** `sharedAt` ties the consent to this organization. One that is shared already keeps its list of models. */
	share(id: string, name: string): Promise<void> {
		return this.inTurn(() => this.startSharing(id, name));
	}

	unshare(id: string): Promise<void> {
		return this.inTurn(() => deleteDoc(this.device(id)));
	}

	/** One change after another, so a slow share cannot undo an unshare that came after it. */
	private inTurn(change: () => Promise<void>): Promise<void> {
		const mine = this.changes.then(change);
		this.changes = mine.catch(() => undefined);
		return mine;
	}

	private async startSharing(id: string, name: string): Promise<void> {
		const { uid, email } = this.options.user;
		// Read from the server: what this device remembers may be older than the share.
		if ((await getDocFromServer(this.device(id))).data()?.['shareModels'] === true) {
			await updateDoc(this.device(id), { name: cleanName(name), sharedAt: serverTimestamp(), updatedAt: serverTimestamp() });
			return;
		}
		await setDoc(this.device(id), { name: cleanName(name), agents: [], ownerUid: uid, ownerEmail: email, shareModels: true, sharedAt: serverTimestamp(), maxPrompt: MAX_MEMBER_PROMPT, updatedAt: serverTimestamp() });
	}

	private device(id: string) {
		return doc(this.options.db, 'agentApps', APP_ID, 'orgs', id, 'devices', this.documentId);
	}

	private watch(): void {
		const list = collection(this.options.db, 'agentApps', APP_ID, 'orgs');
		this.stopList = onSnapshot(
			query(list, where('members', 'array-contains', this.options.user.email)),
			(snapshot) => {
				const now = new Map(snapshot.docs.map((item) => [item.id, String(item.data()['name'] ?? '')]));
				for (const id of [...this.names.keys()]) if (!now.has(id)) this.leave(id);
				for (const [id, name] of now) {
					this.names.set(id, name);
					if (!this.stops.has(id)) this.join(id);
				}
			},
			(error) => {
				// A refused listener ends for good, so it is opened again.
				console.error('Organizations:', error.message);
				if (!this.stopped) this.retry = setTimeout(() => this.watch(), RETRY_MS);
			},
		);
	}

	private join(id: string): void {
		const set = (shared: boolean) => {
			if (shared === this.sharedIn.has(id)) return;
			if (shared) this.sharedIn.add(id);
			else this.sharedIn.delete(id);
			this.options.changed();
		};
		this.stops.set(
			id,
			onSnapshot(
				this.device(id),
				(snapshot) => set(snapshot.data()?.['shareModels'] === true),
				() => {
					// Refused: the person is not a member any more, or the rules are older.
					set(false);
					this.stops.delete(id);
					setTimeout(() => {
						if (!this.stopped && this.names.has(id) && !this.stops.has(id)) this.join(id);
					}, RETRY_MS).unref();
				},
			),
		);
	}

	private leave(id: string): void {
		this.stops.get(id)?.();
		this.stops.delete(id);
		this.names.delete(id);
		if (this.sharedIn.delete(id) && !this.stopped) this.options.changed();
	}
}
