import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/index.js';
import { Store } from '../src/db/store.js';
import { Outbox } from '../src/db/outbox.js';
import { Bridge } from '../src/bridge/bridge.js';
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
		propagateMentionsToDiscord: false,
		maxAttempts: 5,
		backoffBaseMs: 20,
		backoffMaxMs: 60
	}
};

const PAPO_USER = '68c858a1-8d68-44d1-b7a5-05d95089fb97';
const DISCORD_USER = '206552277044035584';
/** Papo user sem link com o Discord e sem cache: o bridge precisa buscar o perfil. */
const OTHER_PAPO_USER = '11111111-2222-4333-8444-555555555555';

interface DiscordSend {
	channelId: string;
	content?: string;
	embeds?: { description?: string }[];
	pingUserIds?: string[];
}

interface FakeMentions {
	users?: Map<string, { id: string; username: string; displayName?: string; avatar?: string }>;
	members?: Map<string, { user: { id: string; username: string; displayName?: string; avatar?: string }; displayName: string }>;
}

const fixture = (
	opts: {
		propagateMentions?: boolean;
		/** o padrão do env para Papo → Discord (`WORMHOLE_PROPAGATE_MENTIONS_TO_DISCORD`) */
		propagateMentionsToDiscord?: boolean;
		profilesFail?: boolean;
		/** usuários que `GET /users` devolveria (resolução por nome, item 28) */
		papoUsers?: { id: string; username: string; nickname?: string }[];
		/** alias → snowflake do membro do guild (resolução por nome, item 28) */
		members?: Record<string, string>;
	} = {}
) => {
	const db = openDb(':memory:');
	const store = new Store(db);
	const outbox = new Outbox(db, { maxAttempts: 5, baseMs: 20, maxMs: 60 });
	const sends: DiscordSend[] = [];
	const papoSent: { embeds?: { description?: string }[] }[] = [];
	const api = {
		listAllEmojis: async () => [],
		listAllUsers: async () => opts.papoUsers ?? [],
		summariesBatch: async (ids: string[]) => {
			if (opts.profilesFail) throw new Error('papo fora do ar');
			return ids.map((id) => ({ id, username: 'ana_s', nickname: 'Ana' }));
		},
		profilesBatch: async (ids: string[]) => ids.map((id) => ({ id, username: 'jenga', nickname: 'Jenga' })),
		sendMessage: async (input: { embeds?: { description?: string }[] }) => {
			papoSent.push(input);
			return { id: 'pm-new', channel_id: 'chan-1', author_id: 'bot', content: null, created_at: new Date().toISOString() };
		}
	};
	const discord = {
		isSelf: () => false,
		guildsCached: () => true,
		findGuildEmoji: () => undefined,
		channelName: () => 'geral',
		roleName: (id: string) => (id === '206552277044035590' ? 'moderação' : undefined),
		username: async (id: string) => (id === '999999' ? 'sem_link' : undefined),
		send: async (channelId: string, options: DiscordSend) => {
			sends.push(options);
			return { id: 'd1' };
		},
		...(opts.members
			? {
					ensureMemberIndex: async () => {},
					memberByName: (name: string) => {
						const id = opts.members![name.trim().toLowerCase()];
						return id ? { id } : undefined;
					}
				}
			: {})
	};
	const config = { ...cfg, bridge: { ...cfg.bridge, propagateMentionsToDiscord: opts.propagateMentionsToDiscord ?? false } };
	const bridge = new Bridge(config, store, outbox, api as never, {} as never, discord as never, {} as never);
	const link = store.upsertChannelLink({ papo_channel_id: 'chan-1', discord_channel_id: '111' });
	if (opts.propagateMentions) store.setChannelLinkFlag(link.id, 'propagate_mentions', 1);
	store.upsertPapoUser({ id: PAPO_USER, username: 'jenga', nickname: 'Jenga' });
	store.upsertDiscordUser({ id: DISCORD_USER, username: 'jenga', display_name: 'Jenga' });
	store.linkUser(PAPO_USER, DISCORD_USER);
	const settle = async (): Promise<void> => {
		await settleQueue(outbox);
	};
	return { store, outbox, bridge, link, sends, papoSent, settle };
};

const papoMessage = (content: string) => ({
	type: 'message',
	id: 'pm-1',
	channel_id: 'chan-1',
	author_id: PAPO_USER,
	content,
	created_at: '2026-10-09T18:09:00Z',
	attachments: []
});

const discordMessage = (content: string, mentions: FakeMentions = {}) => ({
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
	content,
	createdAt: new Date(),
	attachments: [],
	embeds: [],
	mentions
});

const descriptionOf = (embeds?: { description?: string }[]): string => embeds?.[0]?.description ?? '';

describe('menção propaga pelo flag do link, não só pelo env global', () => {
	it('link com propagate_mentions converte a menção do Papo em ping do Discord', async () => {
		const { bridge, sends, settle } = fixture({ propagateMentions: true });

		bridge.onPapoEvent(papoMessage(`olá @mention(<@${PAPO_USER}>)`) as never);
		await settle();

		expect(descriptionOf(sends[0]?.embeds)).toBe(`olá <@${DISCORD_USER}>`);
	});

	it('sem o flag do link a menção vira rótulo e não ping', async () => {
		const { bridge, sends, settle } = fixture();

		bridge.onPapoEvent(papoMessage(`olá @mention(<@${PAPO_USER}>)`) as never);
		await settle();

		const description = descriptionOf(sends[0]?.embeds);
		expect(description).not.toContain(`<@${DISCORD_USER}>`);
		expect(description).toContain('@Jenga');
	});

	it('link com propagate_mentions converte o ping do Discord em menção do Papo', async () => {
		const { bridge, papoSent, settle } = fixture({ propagateMentions: true });

		await bridge.onDiscordMessage(discordMessage(`olá <@${DISCORD_USER}>`) as never);
		await settle();

		expect(descriptionOf(papoSent[0]?.embeds)).toBe(`olá @mention(<@${PAPO_USER}>)`);
	});

	it('sem o flag do link o ping do Discord vira rótulo', async () => {
		const { bridge, papoSent, settle } = fixture();

		await bridge.onDiscordMessage(discordMessage(`olá <@${DISCORD_USER}>`) as never);
		await settle();

		const description = descriptionOf(papoSent[0]?.embeds);
		expect(description).not.toContain('@mention(');
		expect(description).toContain('@Jenga');
	});

	it('menção de role vira o nome da role (não o snowflake)', async () => {
		const { bridge, papoSent, settle } = fixture();

		await bridge.onDiscordMessage(discordMessage('chamem <@&206552277044035590> aqui') as never);
		await settle();

		const description = descriptionOf(papoSent[0]?.embeds);
		expect(description).toContain('chamem moderação aqui');
		expect(description).not.toContain('<@&');
	});

	it('role fora do cache do guild não some da mensagem', async () => {
		const { bridge, papoSent, settle } = fixture();

		await bridge.onDiscordMessage(discordMessage('chamem <@&999>') as never);
		await settle();

		expect(descriptionOf(papoSent[0]?.embeds)).toContain('<@&999>');
	});
});

describe('Papo → Discord pinga o mencionado por padrão (WORMHOLE_PROPAGATE_MENTIONS_TO_DISCORD)', () => {
	it('sem o flag do link, a menção do Papo vira ping de quem está ligado no Discord', async () => {
		const { bridge, sends, settle } = fixture({ propagateMentionsToDiscord: true });

		bridge.onPapoEvent(papoMessage(`olá @mention(<@${PAPO_USER}>)`) as never);
		await settle();

		expect(sends[0]?.embeds?.[0]?.description).toContain(`<@${DISCORD_USER}>`);
		// o cartão leva o texto no embed, que não pinga: a menção vai no content, liberada só para ele
		expect(sends[0]?.content).toBe(`<@${DISCORD_USER}>`);
		expect(sends[0]?.pingUserIds).toEqual([DISCORD_USER]);
	});

	it('@nome em texto puro no Papo pinga o membro do guild com esse nome', async () => {
		const { bridge, sends, settle } = fixture({ propagateMentionsToDiscord: true, members: { ana: '206552277044035599' } });

		bridge.onPapoEvent(papoMessage('oi @ana, tudo bem?') as never);
		await settle();

		expect(sends[0]?.pingUserIds).toEqual(['206552277044035599']);
	});

	it('<@id> digitado à mão no Papo não pinga ninguém', async () => {
		const { bridge, sends, settle } = fixture({ propagateMentionsToDiscord: true });

		bridge.onPapoEvent(papoMessage('olá <@206552277044035500>') as never);
		await settle();

		expect(sends[0]?.pingUserIds ?? []).toEqual([]);
		expect(sends[0]?.content).toBeUndefined();
	});

	it('desligado no env e sem o flag do link, a menção vira rótulo e não pinga', async () => {
		const { bridge, sends, settle } = fixture({ propagateMentionsToDiscord: false });

		bridge.onPapoEvent(papoMessage(`olá @mention(<@${PAPO_USER}>)`) as never);
		await settle();

		expect(sends[0]?.embeds?.[0]?.description).not.toContain(`<@${DISCORD_USER}>`);
		expect(sends[0]?.pingUserIds ?? []).toEqual([]);
	});

	it('não muda Discord → Papo: sem o flag do link o ping do Discord continua rótulo', async () => {
		const { bridge, papoSent, settle } = fixture({ propagateMentionsToDiscord: true });

		await bridge.onDiscordMessage(discordMessage(`olá <@${DISCORD_USER}>`) as never);
		await settle();

		expect(descriptionOf(papoSent[0]?.embeds)).not.toContain('@mention(');
	});
});

describe('mencionado sem link-user: rótulo, nunca snowflake', () => {
	it('usa o nome que vem no payload do Discord', async () => {
		const { bridge, papoSent, store, settle } = fixture();

		await bridge.onDiscordMessage(
			discordMessage('oi <@300>', {
				users: new Map([['300', { id: '300', username: 'ana_s', displayName: 'Ana', avatar: 'h' }]])
			}) as never
		);
		await settle();

		expect(descriptionOf(papoSent[0]?.embeds)).toContain('oi @Ana');
		expect(store.getDiscordUser('300')?.display_name).toBe('Ana');
	});

	it('apelido do guild vence o nome global da conta', async () => {
		const { bridge, papoSent, settle } = fixture();
		const user = { id: '300', username: 'ana_s', displayName: 'Ana' };

		await bridge.onDiscordMessage(
			discordMessage('oi <@300>', {
				users: new Map([['300', user]]),
				members: new Map([['300', { user, displayName: 'Ana (mod)' }]])
			}) as never
		);
		await settle();

		expect(descriptionOf(papoSent[0]?.embeds)).toContain('oi @Ana (mod)');
	});

	it('menção que o payload não traz é buscada no Discord e cacheada', async () => {
		const { bridge, papoSent, store, settle } = fixture();

		await bridge.onDiscordMessage(discordMessage('oi <@999999>') as never);
		await settle();

		expect(descriptionOf(papoSent[0]?.embeds)).toContain('oi @sem_link');
		expect(store.getDiscordUser('999999')?.username).toBe('sem_link');
	});

	it('mencionado inacessível não atravessa como snowflake', async () => {
		const { bridge, papoSent, settle } = fixture();

		await bridge.onDiscordMessage(discordMessage('oi <@1234567890>') as never);
		await settle();

		const description = descriptionOf(papoSent[0]?.embeds);
		expect(description).toContain('oi @usuário');
		expect(description).not.toContain('<@1234567890>');
	});

	it('menção do Papo sem link no Discord vira rótulo, não uuid', async () => {
		const { bridge, sends, settle } = fixture();

		bridge.onPapoEvent(papoMessage(`olá @mention(<@${OTHER_PAPO_USER}>)`) as never);
		await settle();

		const description = descriptionOf(sends[0]?.embeds);
		expect(description).toContain('olá @Ana');
		expect(description).not.toContain(OTHER_PAPO_USER);
	});

	it('perfil de mencionado indisponível não derruba a ponte', async () => {
		const { bridge, sends, settle } = fixture({ profilesFail: true });

		bridge.onPapoEvent(papoMessage(`olá @mention(<@${OTHER_PAPO_USER}>)`) as never);
		await settle();

		const description = descriptionOf(sends[0]?.embeds);
		expect(description).toContain('olá @usuário');
		expect(description).not.toContain(OTHER_PAPO_USER);
	});
});

describe('resolução de @nome no outro lado (item 28)', () => {
	it('@nome em texto puro no Discord vira menção do Papo quando o flag está ligado', async () => {
		const { bridge, papoSent, settle } = fixture({
			propagateMentions: true,
			papoUsers: [{ id: OTHER_PAPO_USER, username: 'ana_s', nickname: 'Ana' }]
		});

		await bridge.onDiscordMessage(discordMessage('fale com @ana_s') as never);
		await settle();

		expect(descriptionOf(papoSent[0]?.embeds)).toBe(`fale com @mention(<@${OTHER_PAPO_USER}>)`);
	});

	it('ping do Discord sem link de conta resolve pelo nome no Papo', async () => {
		const { bridge, papoSent, settle } = fixture({
			propagateMentions: true,
			papoUsers: [{ id: OTHER_PAPO_USER, username: 'ana_s', nickname: 'Ana' }]
		});

		await bridge.onDiscordMessage(
			discordMessage('oi <@300>', {
				users: new Map([['300', { id: '300', username: 'ana_s', displayName: 'Ana' }]])
			}) as never
		);
		await settle();

		expect(descriptionOf(papoSent[0]?.embeds)).toContain(`oi @mention(<@${OTHER_PAPO_USER}>)`);
	});

	it('@nome em texto puro no Papo vira ping do Discord quando o flag está ligado', async () => {
		const { bridge, sends, settle } = fixture({
			propagateMentions: true,
			members: { maria: '400' }
		});

		bridge.onPapoEvent(papoMessage('chame @maria') as never);
		await settle();

		expect(descriptionOf(sends[0]?.embeds)).toBe('chame <@400>');
	});

	it('sem o flag do link o @nome em texto puro permanece texto', async () => {
		const { bridge, papoSent, settle } = fixture({
			papoUsers: [{ id: OTHER_PAPO_USER, username: 'ana_s', nickname: 'Ana' }]
		});

		await bridge.onDiscordMessage(discordMessage('fale com @ana_s') as never);
		await settle();

		const description = descriptionOf(papoSent[0]?.embeds);
		expect(description).toContain('fale com @ana_s');
		expect(description).not.toContain('@mention(');
	});

	it('nickname ambíguo no Papo não vira link', async () => {
		const { bridge, papoSent, settle } = fixture({
			propagateMentions: true,
			papoUsers: [
				{ id: OTHER_PAPO_USER, username: 'um', nickname: 'Ana' },
				{ id: '22222222-3333-4444-8555-666666666666', username: 'dois', nickname: 'Ana' }
			]
		});

		await bridge.onDiscordMessage(discordMessage('oi @Ana') as never);
		await settle();

		const description = descriptionOf(papoSent[0]?.embeds);
		expect(description).toContain('oi @Ana');
		expect(description).not.toContain('@mention(');
	});

	it('e-mail e URL com @ não viram menção', async () => {
		const { bridge, papoSent, settle } = fixture({
			propagateMentions: true,
			papoUsers: [{ id: OTHER_PAPO_USER, username: 'ana_s', nickname: 'Ana' }]
		});

		await bridge.onDiscordMessage(discordMessage('email ana_s@x.com e https://x.com/@ana_s') as never);
		await settle();

		expect(descriptionOf(papoSent[0]?.embeds)).not.toContain('@mention(');
	});
});
