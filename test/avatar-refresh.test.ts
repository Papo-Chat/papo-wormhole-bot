import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/index.js';
import { Store } from '../src/db/store.js';
import { avatarDataUri } from '../src/bridge/media.js';
import { PapoIdentity } from '../src/bridge/identity.js';
import type { PapoApi } from '../src/papo/api.js';
import type { MediaStore } from '../src/bridge/media.js';

describe('avatares da ponte', () => {
	it('preserva o MIME e todos os bytes no upload', () => {
		for (const [mime, bytes] of [
			['image/png', Buffer.from('89504e470d0a1a0a', 'hex')],
			['image/gif', Buffer.from('GIF89a')],
			['image/webp', Buffer.from('RIFF0000WEBP')],
			['image/jpeg', Buffer.from('ffd8ff', 'hex')]
		] as const) {
			expect(avatarDataUri(bytes)).toBe(`data:${mime};base64,${bytes.toString('base64')}`);
		}
		expect(avatarDataUri(Buffer.from('invalid'))).toBeUndefined();
	});

	it('distingue atualização parcial de remoção explícita', () => {
		const db = openDb(':memory:');
		try {
			const store = new Store(db);
			store.upsertPapoUser({ id: 'user', username: 'name', avatar_sha: 'old' });
			store.upsertPapoUser({ id: 'user', username: 'name' });
			expect(store.getPapoUser('user')?.avatar_sha).toBe('old');
			store.upsertPapoUser({ id: 'user', username: 'name', avatar_sha: null });
			expect(store.getPapoUser('user')?.avatar_sha).toBeNull();
		} finally { db.close(); }
	});

	it('refaz a consulta invalidada durante o download do perfil', async () => {
		const db = openDb(':memory:');
		try {
			const store = new Store(db);
			let calls = 0;
			const api = {
				profilesBatch: async () => {
					calls++;
					if (calls === 1) identity.invalidate('user');
					return [{ id: 'user', username: 'name', avatar_blob: null }];
				}
			} as unknown as PapoApi;
			const identity = new PapoIdentity(api, store, {} as MediaStore);
			const result = await identity.author('user');
			expect(calls).toBe(2);
			expect(result.avatarRemoved).toBe(true);
			await identity.author('user');
			expect(calls).toBe(2);
		} finally { db.close(); }
	});
});
