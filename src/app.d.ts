// for information about these interfaces
import 'unplugin-icons/types/svelte';

declare global {
	namespace App {
		interface Locals {
			user: import('$lib/server/auth').SessionValidationResult['user'];
			session: import('$lib/server/auth').SessionValidationResult['session'];
		}
		interface Platform {
			env: {
				ASSETS: { fetch: typeof fetch };
			};
			ctx?: {
				waitUntil(promise: Promise<unknown>): void;
			};
			context?: {
				waitUntil(promise: Promise<unknown>): void;
			};
		}
	}
}

export {};
