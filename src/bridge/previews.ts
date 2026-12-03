import type { APIEmbed } from 'discord.js';
import type { PapoEmbed, PapoEmbedInput } from '../papo/types.js';
import {
	discordEmbedMedia,
	discordEmbedsToPapo,
	discordMediaSourceUrl,
	isDiscordHostedMedia,
	preferredDiscordEmbedImage,
	isDiscordMediaUrl,
	papoEmbedsToDiscord,
	type DiscordEmbedPayload,
	type DiscordMedia,
	type DiscordToPapoOptions,
	type PreviewMedia
} from './embeds.js';

/**
 * Preview de link como embed extra da ponte.
 *
 * O cartão principal (autor, avatar, horário, conteúdo) é a mensagem bridgeada; o preview é
 * um embed **adicional**, sempre atrás do cartão, e nunca o substitui. Só o primeiro preview
 * compatível é aproveitado — mais que isso estoura o orçamento de embeds e repete a mesma URL.
 */

/**
 * Tipos de embed do Discord que funcionam como preview de link. `gifv` é o tipo histórico do
 * picker de GIF; desde 24/02/2026 o Discord indexa a mesma mídia como `gif`, e `components` é
 * o preview novo de link de mídia (Instagram e afins) — nenhum dos três está nos tipos do
 * discord-api-types instalado, mas todos aparecem nos payloads.
 */
const DISCORD_PREVIEW_TYPES = new Set(['rich', 'link', 'image', 'video', 'gifv', 'gif', 'article', 'components']);

const urlOf = (e: { url?: string | null }): string | undefined => (e.url ? e.url : undefined);

/**
 * Identidade da mídia: o caminho do URL, sem host nem query.
 * O Discord serve a mesma mídia por hosts diferentes (`cdn.discordapp.com` no anexo,
 * `media.discordapp.net` no embed) e com assinatura de proxy na query; o caminho é o que
 * permanece igual. Previews que repetem o mesmo caminho são descartados; GIF provider URLs
 * são encaminhadas ao backend para crawl, enquanto o re-hospedamento de mídia do Discord segue separado.
 */
export const mediaKey = (url?: string | null): string | undefined => {
	if (!url) return undefined;
	try {
		return new URL(url).pathname.toLowerCase();
	} catch {
		return undefined;
	}
};

/**
 * Embeds do Discord na forma crua da API. A classe `Embed` do discord.js reescreve a mídia em
 * camelCase (`proxyURL`) e não expõe `components` — o conversor precisa dos campos da API:
 * é o `proxy_url` que sobrevive à origem e são os componentes que carregam o preview novo.
 */
export function rawDiscordEmbeds(embeds: readonly APIEmbed[] | undefined): APIEmbed[] {
	return (embeds ?? []).map((e) => (e as { data?: APIEmbed }).data ?? e);
}

/**
 * Primeiro preview do Discord convertível para o Papo.
 * `attachmentUrls`: mídia que já sai como anexo da mensagem bridgeada. Preview que representa
 * a mesma mídia (mesmo caminho, ainda que em outro host) é descartado: o GIF ou a imagem já
 * vai no destino como arquivo, e um embed atrás dele seria a mesma coisa duplicada.
 * `rehostDiscordMedia`: mídia hospedada pelo Discord sai do embed (vai como anexo baixado).
 */
export interface DiscordPreviewSelection {
	preview: PapoEmbedInput;
	image?: DiscordMedia;
}

/** Primeiro preview convertível e a imagem escolhida (thumbnail; image só como fallback). */
export function firstDiscordPreviewWithMedia(
	embeds: readonly APIEmbed[] | undefined,
	attachmentUrls: readonly string[] = [],
	opts: DiscordToPapoOptions = {}
): DiscordPreviewSelection | undefined {
	const bridged = new Set(attachmentUrls.map(mediaKey).filter(Boolean));
	for (const e of embeds ?? []) {
		if (e.type && !DISCORD_PREVIEW_TYPES.has(e.type)) continue;
		const payload = e as unknown as DiscordEmbedPayload;
		const media = discordEmbedMedia(payload);
		const keys = [urlOf(e), ...media.images, ...media.videos]
			.flatMap((m) => (typeof m === 'string' ? [m] : m ? [m.url, m.origin] : []))
			.map(mediaKey);
		if (keys.some((key) => key && bridged.has(key))) continue;
		const [converted] = discordEmbedsToPapo([payload], opts);
		if (!converted || !Object.keys(converted).length) continue;
		if (
			opts.rehostDiscordMedia &&
			!converted.thumbnail &&
			!converted.image &&
			!converted.video &&
			isDiscordMediaUrl(converted.url)
		)
			continue;
		return {
			preview: converted,
			image: opts.rehostDiscordMedia ? undefined : preferredDiscordEmbedImage(payload)
		};
	}
	return undefined;
}

export function firstDiscordPreview(
	embeds: readonly APIEmbed[] | undefined,
	attachmentUrls: readonly string[] = [],
	opts: DiscordToPapoOptions = {}
): PapoEmbedInput | undefined {
	return firstDiscordPreviewWithMedia(embeds, attachmentUrls, opts)?.preview;
}

/**
 * Toda mídia que o Discord hospeda nos embeds da mensagem (imagem de anexo, preview de
 * imagem, vídeo do picker). O bridge baixa cada uma e reenvia como anexo da mensagem no Papo:
 * a URL do CDN expira junto com a mensagem original.
 */
export function discordHostedMedia(embeds: readonly APIEmbed[] | undefined): DiscordMedia[] {
	const out: DiscordMedia[] = [];
	const seen = new Set<string>();
	for (const e of embeds ?? []) {
		const { images, videos } = discordEmbedMedia(e as unknown as DiscordEmbedPayload);
		for (const m of [...images, ...videos]) {
			if (!isDiscordHostedMedia(m)) continue;
			const key = mediaKey(discordMediaSourceUrl(m));
			if (!key || seen.has(key)) continue;
			seen.add(key);
			out.push(m);
		}
	}
	return out;
}

const CONTENT_URL_RE = /https?:\/\/[^\s<>"'`)\]]+/g;


/** Detecta URLs no texto do autor; URLs dentro de blocos de código não contam. */
export function hasHyperlinkInContent(content?: string | null): boolean {
	if (!content) return false;
	const prose = content.replace(/\x60{3}[\s\S]*?\x60{3}/g, ' ').replace(/\x60[^\x60\n]*\x60/g, ' ');
	return [...prose.matchAll(CONTENT_URL_RE)].length > 0;
}

/** URL de página de um embed, para deixar o backend do Papo gerar o preview nativo. */
export function firstDiscordLinkUrl(embeds: readonly APIEmbed[] | undefined): string | undefined {
	for (const e of embeds ?? []) {
		if (e.type && !DISCORD_PREVIEW_TYPES.has(e.type)) continue;
		const url = urlOf(e);
		if (url && /^https?:\/\//i.test(url)) return url;
	}
	return undefined;
}

/**
 * Links de arquivo do Discord escritos no texto da mensagem. Quem cola
 * `https://cdn.discordapp.com/attachments/…` no Discord quer a mídia, não o link: o bridge
 * baixa e reenvia como anexo no Papo. Cerca de código não é link.
 */
export function discordMediaLinksInContent(content?: string | null): string[] {
	if (!content) return [];
	const prose = content.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
	const out: string[] = [];
	for (const m of prose.matchAll(CONTENT_URL_RE)) {
		// `|` final é o fecho de um `||spoiler||` colado no link, não parte dele
		const url = m[0]?.replace(/[.,;:!?|]+$/, '');
		if (url && isDiscordMediaUrl(url)) out.push(url);
	}
	return out;
}

/** Spoiler `||x||` do Discord: a mesma regra de `discordToPapoContent`. */
const DISCORD_SPOILER_RE = /\|\|([\s\S]{1,2000}?)\|\|/g;

/**
 * Identidade (`mediaKey`) dos links de arquivo do Discord escritos dentro de `||spoiler||`. A
 * mídia que o bridge re-hospeda a partir deles vai ao Papo como anexo spoiler.
 */
export function discordSpoilerMediaKeys(content?: string | null): Set<string> {
	const keys = new Set<string>();
	if (!content) return keys;
	const prose = content.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
	for (const spoiler of prose.matchAll(DISCORD_SPOILER_RE)) {
		for (const url of discordMediaLinksInContent(spoiler[1])) {
			const key = mediaKey(url);
			if (key) keys.add(key);
		}
	}
	return keys;
}

/**
 * Tira as barras do `||spoiler||` que só contém links de arquivo do Discord. Esses links saem do
 * texto (`stripDiscordMediaLinks`) e o spoiler segue na flag do anexo re-hospedado
 * (`discordSpoilerMediaKeys`); com as barras, o tradutor deixaria um rótulo de spoiler vazio.
 * Roda no texto do Discord, antes da tradução. Cerca de código não é tocada.
 */
export function unwrapDiscordSpoilerMediaLinks(content: string): string {
	if (!content) return content;
	return outsideCode(content, (prose) =>
		prose.replace(DISCORD_SPOILER_RE, (raw, inner: string) =>
			inner
				.trim()
				.split(/\s+/)
				.every((word) => isDiscordMediaUrl(word.replace(/^<(.*)>$/, '$1')))
				? inner
				: raw
		)
	);
}

/** Aplica `fn` ao texto fora de cerca de código: o que está no código é o que a pessoa escreveu. */
function outsideCode(content: string, fn: (prose: string) => string): string {
	const code: string[] = [];
	const guarded = content.replace(/```[\s\S]*?```|`[^`\n]*`/g, (block) => {
		code.push(block);
		return `\u0000${code.length - 1}\u0000`;
	});
	return fn(guarded).replace(/\u0000(\d+)\u0000/g, (_m, index: string) => code[Number(index)] ?? '');
}

const MARKDOWN_LINK_RE = /\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g;

/**
 * Tira do texto os links de arquivo do Discord que o bridge re-hospeda como anexo da mensagem.
 * Quem cola `https://cdn.discordapp.com/attachments/…` quer a mídia, e a URL não funciona fora do
 * Discord (assinatura vencida): manter as duas é mostrar um link quebrado embaixo do arquivo que
 * chegou. `[rótulo](link)` conserva o rótulo; `<link>` some junto com os colchetes. Cerca de código
 * não é link — é o texto que a pessoa escreveu, e não virou anexo (`discordMediaLinksInContent`).
 */
export function stripDiscordMediaLinks(content: string): string {
	if (!content) return content;
	// limpeza antes de devolver o código: o que a pessoa escreveu dentro do cerca não é tocado,
	// e a indentação de lista também não
	return outsideCode(content, (prose) =>
		prose
			.replace(MARKDOWN_LINK_RE, (raw, label: string, url: string) => (isDiscordMediaUrl(url) ? label.trim() : raw))
			.replace(CONTENT_URL_RE, (url) => (isDiscordMediaUrl(url) ? '' : url))
			.replace(/<\s*>/g, '')
			.replace(/(?<=\S)[ \t]{2,}/g, ' ')
			.replace(/[ \t]+$/gm, '')
			.replace(/\n{3,}/g, '\n\n')
	).trim();
}

/**
 * Primeiro preview do Papo convertível para o Discord.
 * `thumbnailUrlFor`: o Papo não expõe a imagem do embed por URL; quem tem os bytes é
 * `GET /embeds/{id}` e o bridge re-hospeda (media server ou anexo da mensagem).
 * `mediaFor`: mídia já baixada pelo bridge — a thumbnail pode vir como `attachment://` e o
 * vídeo entra como anexo, porque o Discord não grava `video` em embed criado por bot.
 */
export function firstPapoPreview(
	embeds: readonly PapoEmbed[] | null | undefined,
	opts: {
		thumbnailUrlFor?: (embed: PapoEmbed) => string | undefined;
		mediaFor?: (embed: PapoEmbed) => PreviewMedia | undefined;
	} = {}
): DiscordEmbedPayload | undefined {
	for (const e of embeds ?? []) {
		const [converted] = papoEmbedsToDiscord([e], opts);
		if (converted && Object.keys(converted).length) return converted;
	}
	return undefined;
}
