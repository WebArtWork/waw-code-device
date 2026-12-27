import type { ModelInfo } from '@wawjs/ai-core';
import type { TurnDriver } from '../agent.js';
import type { Usage } from '../usage.js';

export type AccountState = 'installing' | 'starting' | 'signed_out' | 'ready' | 'sign_in_again' | 'error';

export interface AccountStatus {
	state: AccountState;
	email?: string;
	plan?: string;
	error?: string;
}

/** A sign-in that waits for the person. */
export interface LoginStep {
	/** The provider's own page, to open in a browser. */
	url: string;
	/** Enter this code on that page. */
	code?: string;
	/** The page gives a code to bring back here. */
	needsCode?: boolean;
}

/** `browser` signs in on this computer; `code` works from any other device. */
export type LoginMethod = 'browser' | 'code';

/** One account's official CLI: its sign-in, its limits and its turns. */
export interface AccountDriver extends TurnDriver {
	status(): AccountStatus;
	usage(): Usage | undefined;
	/** The sign-in in progress. */
	login(): LoginStep | undefined;
	/** Why the last sign-in did not finish. */
	loginError(): string | undefined;
	start(): Promise<void>;
	stop(): Promise<void>;
	startLogin(method: LoginMethod): Promise<LoginStep>;
	finishLogin(code: string): Promise<void>;
	cancelLogin(): Promise<void>;
	logout(): Promise<void>;
	/** Asks the provider for the limits now. */
	refreshUsage(): Promise<Usage | undefined>;
	models(): Promise<ModelInfo[]>;
}
