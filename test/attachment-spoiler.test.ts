import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../src/db/index.js';
import { Store } from '../src/db/store.js';
import { Outbox } from '../src/db/outbox.js';
import { Bridge } from '../src/bridge/bridge.js';
import {
	discordFileName,
	isDiscordSpoilerName,
	prepareAttachments,
	withoutDiscordSpoilerPrefix,
	type SourceAttachment
} from '../src/bridge/attachments.js';
import { appendAttachments, PapoApi, type OutAttachment } from '../src/papo/api.js';
import { settleQueue } from './helpers/settle.js';
import type { Config } from '../src/config.js';

const cfg: Config = {
	papo: {
		baseUrl: 'http://localhost',
		wsUrl: 'ws://localhost/ws',
		username: 'u',
		password: 'p',
		refreshHours: 12,
		backfillOnStart: false,
		rateLimitRps: 0,
		rateBurst: 1
	},
	discord: { token: 'token', maxFileBytes: 20_000_000, maxMessagesPer5s: 5 },
	bridge: {
		dataDir: ':memory:',
		dbPath: ':memory:',
		mediaPort: 0,
		timezone: 'UTC',
		emojiAutoImport: false,
		propagateMentions: false,
		maxAttempts: 5,
		backoffBaseMs: 20,
		backoffMaxMs: 60
	}
};

const PAPO_USER = '68c858a1-8d68-44d1-b7a5-05d95089fb97';

/** Índices que o multipart leva em `spoiler_attachments` (undefined quando o campo não vai). */
const spoilerField = (attachments: OutAttachment[] = []): number[] | undefined => {
	const form = new FormData();
	appendAttachments(form, attachments);
	const raw = form.get('spoiler_attachments');
	return typeof raw === 'string' ? (JSON.parse(raw) as number[]) : undefined;
};

const source = (name: string, over: Partial<SourceAttachment> & { data?: Buffer } = {}): SourceAttachment => ({
	id: over.id ?? name,
	name,
	mime: over.mime ?? 'application/octet-stream',
	sizeBytes: over.data?.length ?? 10,
	spoiler: over.spoiler,
	download: async () => over.data ?? Buffer.alloc(10, 1)
});

describe('nome de spoiler no Discord', () => {
	it('reconhece o prefixo SPOILER_ do Discord', () => {
		expect(isDiscordSpoilerName('SPOILER_foto.png')).toBe(true);
		expect(isDiscordSpoilerName('foto.png')).toBe(false);
		expect(isDiscordSpoilerName('spoiler_foto.png')).toBe(false);
	});

	it('tira o prefixo do nome que vai ao Papo', () => {
		expect(withoutDiscordSpoilerPrefix('SPOILER_foto.png')).toBe('foto.png');
		expect(withoutDiscordSpoilerPrefix('foto.png')).toBe('foto.png');
		// nome que é só o prefixo não fica vazio
		expect(withoutDiscordSpoilerPrefix('SPOILER_')).toBe('SPOILER_');
	});

	it('prefixa o spoiler que vai ao Discord uma única vez', () => {
		expect(discordFileName({ name: 'foto.png', spoiler: true })).toBe('SPOILER_foto.png');
		expect(discordFileName({ name: 'SPOILER_foto.png', spoiler: true })).toBe('SPOILER_foto.png');
		expect(discordFileName({ name: 'foto.png' })).toBe('foto.png');
	});
});

describe('prepareAttachments com spoiler', () => {
	it('o arquivo reenviado mantém a marca de spoiler', async () => {
		const plan = await prepareAttachments([source('a.png', { spoiler: true }), source('b.png')], {
			maxFileBytes: 1024,
			maxFilesPerMessage: 10
		});
		expect(plan.groups[0]?.map((f) => [f.name, Boolean(f.spoiler)])).toEqual([
			['a.png', true],
			['b.png', false]
		]);
	});

	it('a versão compactada de um spoiler também é spoiler', async () => {
		const data = Buffer.from('linha de log\n'.repeat(50_000));
		const plan = await prepareAttachments([source('huge.log', { data, mime: 'text/plain', spoiler: true })], {
			maxFileBytes: 100 * 1024,
			maxFilesPerMessage: 10
		});
		expect(plan.groups[0]?.[0]?.name).toBe('huge.log.gz');
		expect(plan.groups[0]?.[0]?.spoiler).toBe(true);
	});

	it('cada parte de um spoiler particionado também é spoiler', async () => {
		const data = randomBytes(3 * 1024 * 1024);
		const plan = await prepareAttachments(
			[source('dump.json', { data, mime: 'application/json', spoiler: true }), source('nota.txt')],
			{ maxFileBytes: 1024 * 1024, maxFilesPerMessage: 10, partTargetBytes: 900 * 1024 }
		);
		const files = plan.groups.flat();
		const parts = files.filter((f) => f.part);
		expect(parts.length).toBeGreaterThan(1);
		expect(parts.every((f) => f.spoiler)).toBe(true);
		expect(files.find((f) => f.name === 'nota.txt')?.spoiler).toBeUndefined();
	});
});

describe('spoiler_attachments no envio ao Papo', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('leva os índices dos spoilers na ordem das partes attachments', () => {
		const form = new FormData();
		appendAttachments(form, [
			{ name: 'a.png', data: Buffer.from('a'), spoiler: true },
			{ name: 'b.png', data: Buffer.from('b') },
			{ name: 'c.png', data: Buffer.from('c'), spoiler: true }
		]);
		expect(form.getAll('attachments').map((f) => (f as File).name)).toEqual(['a.png', 'b.png', 'c.png']);
		expect(form.get('spoiler_attachments')).toBe('[0,2]');
	});

	it('sem spoiler o campo não é enviado', () => {
		expect(spoilerField([{ name: 'a.png', data: Buffer.from('a') }])).toBeUndefined();
		expect(spoilerField([])).toBeUndefined();
	});

	it('POST /messages e POST /webhooks/{id}/messages enviam o campo', async () => {
		const bodies = new Map<string, FormData>();
		vi.stubGlobal(
			'fetch',
			vi.fn(async (input: URL | string, init?: RequestInit) => {
				bodies.set(new URL(input as string).pathname, init?.body as FormData);
				return new Response(
					JSON.stringify({ id: 'pm-1', channel_id: 'chan-1', author_id: 'bot', content: null, created_at: '' }),
					{ status: 201, headers: { 'content-type': 'application/json' } }
				);
			})
		);
		const api = new PapoApi({ baseUrl: 'https://papo.example.com', username: 'bot', password: 'senha', rateLimitRps: 0 });
		const attachments = [
			{ name: 'a.png', data: Buffer.from('a') },
			{ name: 'b.png', data: Buffer.from('b'), spoiler: true }
		];

		await api.sendMessage({ channelId: 'chan-1', attachments });
		await api.sendWebhookMessage({ webhookId: 'pw-1', token: 'token', attachments });

		expect(bodies.get('/messages')?.get('spoiler_attachments')).toBe('[1]');
		expect(bodies.get('/webhooks/pw-1/messages')?.get('spoiler_attachments')).toBe('[1]');
	});
});

interface DiscordSend {
	embeds?: { image?: { url?: string }; thumbnail?: { url?: string } }[];
	files?: { name: string; buffer: Buffer }[];
}

interface PapoSend {
	attachments?: OutAttachment[];
}

const fixture = () => {
	const db = openDb(':memory:');
	const store = new Store(db);
	const outbox = new Outbox(db, { maxAttempts: 5, baseMs: 20, maxMs: 60 });
	const discordSends: DiscordSend[] = [];
	const papoSends: PapoSend[] = [];
	const api = {
		listAllEmojis: async () => [],
		summariesBatch: async (ids: string[]) => ids.map((id) => ({ id, username: 'jenga' })),
		profilesBatch: async (ids: string[]) => ids.map((id) => ({ id, username: 'jenga', nickname: 'Jenga' })),
		downloadAttachment: async (id: string) => Buffer.from(`bytes de ${id}`),
		sendMessage: async (input: PapoSend) => {
			papoSends.push(input);
			return { id: `pm-${papoSends.length}`, channel_id: 'chan-1', author_id: 'bot', content: null, created_at: new Date().toISOString() };
		}
	};
	const discord = {
		isSelf: () => false,
		guildsCached: () => true,
		findGuildEmoji: () => undefined,
		channelName: () => 'geral',
		send: async (_channelId: string, options: DiscordSend) => {
			discordSends.push(options);
			return { id: `d-${discordSends.length}` };
		}
	};
	const media = { readFor: () => undefined, extFor: () => 'bin', urlFor: () => undefined };
	const bridge = new Bridge(cfg, store, outbox, api as never, {} as never, discord as never, media as never);
	store.upsertChannelLink({ papo_channel_id: 'chan-1', discord_channel_id: '111' });
	store.upsertPapoUser({ id: PAPO_USER, username: 'jenga', nickname: 'Jenga' });
	return { bridge, discordSends, papoSends, settle: () => settleQueue(outbox) };
};

const papoAttachment = (id: string, name: string, mime: string, spoiler?: boolean) => ({
	id,
	mime_type: mime,
	original_file_name: name,
	size_bytes: 12,
	...(spoiler === undefined ? {} : { spoiler })
});

const discordMessage = (attachments: { id: string; name: string; contentType?: string }[]) => ({
	id: 'dm-1',
	channelId: '111',
	channel: { isThread: () => false },
	author: {
		id: 'user-1',
		username: 'jenga',
		displayName: 'Jenga',
		avatar: 'hash',
		displayAvatarURL: () => 'https://cdn.discordapp.com/avatars/user-1/hash.png'
	},
	member: { displayName: 'Jenga' },
	content: 'olha isso',
	createdAt: new Date(),
	attachments: attachments.map((a) => ({
		id: a.id,
		name: a.name,
		contentType: a.contentType ?? 'image/png',
		size: 12,
		url: `https://cdn.example.com/${a.id}/${a.name}`
	})),
	embeds: []
});

describe('spoiler de anexo Papo → Discord', () => {
	it('spoiler sai com o prefixo SPOILER_, como arquivo e não como imagem de embed', async () => {
		const { bridge, discordSends, settle } = fixture();

		bridge.onPapoEvent({
			type: 'message',
			id: 'pm-1',
			channel_id: 'chan-1',
			author_id: PAPO_USER,
			content: 'segredo ||escondido||',
			created_at: '2026-10-09T18:09:00Z',
			attachments: [
				papoAttachment('a1', 'foto.png', 'image/png', true),
				papoAttachment('a2', 'aberta.png', 'image/png', false),
				// servidor antigo: sem o campo, o anexo não é spoiler
				papoAttachment('a3', 'nota.txt', 'text/plain'),
				// nome que já tem o prefixo não ganha outro
				papoAttachment('a4', 'SPOILER_meme.gif', 'image/gif', true)
			]
		} as never);
		await settle();

		expect(discordSends).toHaveLength(1);
		expect(discordSends[0]?.files?.map((f) => f.name)).toEqual([
			'SPOILER_foto.png',
			'aberta.png',
			'nota.txt',
			'SPOILER_meme.gif'
		]);
		expect(discordSends[0]?.files?.[0]?.buffer.toString()).toBe('bytes de a1');
		for (const embed of discordSends[0]?.embeds ?? []) {
			expect(embed.image).toBeUndefined();
			expect(embed.thumbnail).toBeUndefined();
		}
		// spoiler de texto atravessa como markdown do Discord no description do cartão
		expect((discordSends[0]?.embeds?.[0] as { description?: string }).description).toContain('||escondido||');
	});
});

describe('spoiler de anexo Discord → Papo', () => {
	const originalFetch = globalThis.fetch;
	afterEach(() => {
		globalThis.fetch = originalFetch;
	});

	it('o prefixo vira a flag do Papo e sai do nome', async () => {
		const { bridge, papoSends, settle } = fixture();
		globalThis.fetch = (async () => new Response(Buffer.from('arquivo'), { status: 200 })) as typeof fetch;

		await bridge.onDiscordMessage(
			discordMessage([
				{ id: 'a1', name: 'aberta.png' },
				{ id: 'a2', name: 'SPOILER_foto.png' },
				{ id: 'a3', name: 'SPOILER_nota.txt', contentType: 'text/plain' }
			]) as never
		);
		await settle();

		expect(papoSends).toHaveLength(1);
		expect(papoSends[0]?.attachments?.map((a) => a.name)).toEqual(['aberta.png', 'foto.png', 'nota.txt']);
		expect(spoilerField(papoSends[0]?.attachments)).toEqual([1, 2]);
	});

	it('os índices são contados dentro de cada mensagem quando os anexos não cabem numa só', async () => {
		const { bridge, papoSends, settle } = fixture();
		globalThis.fetch = (async () => new Response(Buffer.from('arquivo'), { status: 200 })) as typeof fetch;

		// 11 anexos: o Papo aceita 10 por mensagem, e o 11º (spoiler) abre a continuação
		const attachments = Array.from({ length: 11 }, (_, i) => ({
			id: `a${i}`,
			name: i === 1 || i === 10 ? `SPOILER_f${i}.png` : `f${i}.png`
		}));
		await bridge.onDiscordMessage(discordMessage(attachments) as never);
		await settle();

		expect(papoSends).toHaveLength(2);
		expect(papoSends[0]?.attachments).toHaveLength(10);
		expect(spoilerField(papoSends[0]?.attachments)).toEqual([1]);
		expect(papoSends[1]?.attachments?.map((a) => a.name)).toEqual(['f10.png']);
		expect(spoilerField(papoSends[1]?.attachments)).toEqual([0]);
	});
});
