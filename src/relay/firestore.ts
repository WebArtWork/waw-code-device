import { collection, deleteDoc, doc, onSnapshot, query, serverTimestamp, setDoc, updateDoc, where, writeBatch, type Firestore } from '@firebase/firestore';
import { cleanName, expireAt, newId, parseCommand, type RelayCommand } from './model.js';
import { DeviceRemoved, type RelayStore } from './store.js';

const APP_ID = 'waw-code';
/** A batch holds at most 500 writes. */
const BATCH = 400;

const codeOf = (error: unknown) => String((error as { code?: string }).code ?? '');
const defined = <T extends Record<string, unknown>>(data: T): T => Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)) as T;

/** The commands, sessions and logs under the devices of an account or of an organization. */
function traffic(db: Firestore, owner: [string, string]): Pick<RelayStore, 'watchCommands' | 'updateCommand' | 'upsertSession' | 'appendLog'> {
	const under = (deviceId: string, ...path: string[]) => collection(db, 'agentApps', APP_ID, ...owner, 'devices', deviceId, ...path);

	return {
		async watchCommands(deviceId, onChange, onError) {
			return onSnapshot(
				query(under(deviceId, 'commands'), where('status', 'in', ['pending', 'running'])),
				(snapshot) => {
					const commands: RelayCommand[] = [];
					const invalid: string[] = [];
					for (const item of snapshot.docs) {
						const command = parseCommand(item.id, item.data());
						if (command) commands.push(command);
						else invalid.push(item.id);
					}
					onChange(commands, invalid);
				},
				onError,
			);
		},

		async updateCommand(deviceId, id, patch) {
			await updateDoc(doc(under(deviceId, 'commands'), id), defined({ ...patch }));
		},

		async upsertSession(deviceId, info) {
			await setDoc(doc(under(deviceId, 'sessions'), info.id), defined({ title: info.title?.slice(0, 120), uid: info.uid, updatedAt: serverTimestamp(), expireAt: expireAt() }), { merge: true });
		},

		async appendLog(deviceId, sessionId, entries) {
			const log = under(deviceId, 'sessions', sessionId, 'log');
			for (let start = 0; start < entries.length; start += BATCH) {
				const batch = writeBatch(db);
				for (const entry of entries.slice(start, start + BATCH)) batch.set(doc(log, `e${entry.n}`), defined({ ...entry, expireAt: expireAt() }));
				await batch.commit();
			}
		},
	};
}

/** The relay's documents of one account: agentApps/waw-code/users/{uid}/devices/... */
export function firestoreRelayStore(db: Firestore, uid: string): RelayStore {
	const devices = collection(db, 'agentApps', APP_ID, 'users', uid, 'devices');
	const listed = new Set<string>();
	/** The rules in production may not know the newer fields yet: then they are left out, the newest first. */
	let extras = 3;
	/** Taken off the list: an announcement that was on its way must not bring it back. */
	let removed = false;

	return {
		...traffic(db, ['users', uid]),

		async announce(device) {
			const target = doc(devices, device.id);
			const send = async (level: number) => {
				const data = defined({
					name: cleanName(device.name),
					platform: device.platform.slice(0, 40),
					agentName: device.agentName.slice(0, 80),
					allowRemoteApprovals: device.allowRemoteApprovals,
					lastSeen: serverTimestamp(),
					...(level > 0 ? { machineId: device.machineId, usage: device.usage, maxPrompt: device.maxPrompt } : {}),
					...(level > 1 ? { model: device.model?.slice(0, 200) } : {}),
					...(level > 2 ? { github: device.github } : {}),
				});
				// An update of a missing document fails, which is how a removal on another device is noticed.
				if (listed.has(device.id)) await updateDoc(target, data);
				else await setDoc(target, data);
			};
			for (;;) {
				try {
					await send(extras);
					break;
				} catch (error) {
					if (codeOf(error).endsWith('not-found') && listed.has(device.id)) throw new DeviceRemoved();
					if (removed) return;
					if (!extras || !codeOf(error).endsWith('permission-denied')) throw error;
					extras--;
				}
			}
			listed.add(device.id);
		},

		async removeDevice(deviceId) {
			removed = true;
			listed.delete(deviceId);
			await deleteDoc(doc(devices, deviceId));
		},
	};
}

/**
 * The same for a computer shared with an organization: agentApps/waw-code/orgs/{orgId}/devices/{uid}_{deviceId}. The
 * person's own choice to share made the document, so this only fills it in and never brings it back.
 */
export function organizationRelayStore(db: Firestore, orgId: string, models: () => Promise<string[]>): RelayStore {
	const target = (deviceId: string) => doc(db, 'agentApps', APP_ID, 'orgs', orgId, 'devices', deviceId);
	let removed = false;
	const update = async (deviceId: string, data: Record<string, unknown>) => {
		try {
			await updateDoc(target(deviceId), { ...data, updatedAt: serverTimestamp() });
		} catch (error) {
			throw codeOf(error).endsWith('not-found') ? new DeviceRemoved() : error;
		}
	};

	return {
		...traffic(db, ['orgs', orgId]),

		async announce(device) {
			const agents = await models();
			// Stopped in the meantime: the models must not be listed again.
			if (!removed) await update(device.id, { name: cleanName(device.name), agents, maxPrompt: device.maxPrompt });
		},

		// It stays shared while the computer is off; it only has no models then.
		async removeDevice(deviceId) {
			removed = true;
			await update(deviceId, { agents: [] }).catch((error: unknown) => {
				if (!(error instanceof DeviceRemoved)) throw error;
			});
		},
	};
}
