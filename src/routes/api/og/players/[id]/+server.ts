import type { RequestHandler } from './$types';
import { SITE_CANONICAL_HOST } from '$lib/consts';
import { getPlayer, getPlayerStats } from '$lib/server/data/players';
import { processImageURL } from '$lib/server/storage';
import { html } from 'satori-html';
import { m } from '$lib/paraglide/messages';
import { assertIsLocale, isLocale, type Locale } from '$lib/paraglide/runtime';
import { db } from '$lib/server/db';
import * as schema from '$lib/server/db/schema';
import { sql } from 'drizzle-orm';
import placeholderAvatar from '$assets/placeholder_avatar.png';

const OG_CACHE_CONTROL = 'public, max-age=3600, s-maxage=86400, stale-while-revalidate=86400';
const OG_NOT_FOUND_CACHE_CONTROL = 'public, max-age=300';

type EdgeCache = {
	match(request: Request): Promise<Response | undefined>;
	put(request: Request, response: Response): Promise<void>;
};

const edgeCache = (): EdgeCache | null =>
	(globalThis as unknown as { caches?: { default?: EdgeCache } }).caches?.default ?? null;

const assetDataUriCache = new Map<string, string>();

/**
 * Load a static asset as a data URI. Static files must come from the ASSETS
 * binding — SvelteKit's fetch falls through to the network for them, and the
 * worker cannot reach its own hostname (HTTP 522) — while satori needs a
 * resolvable image source.
 */
async function loadAssetDataUri(fetchFn: typeof fetch, path: string): Promise<string> {
	const cached = assetDataUriCache.get(path);
	if (cached) return cached;
	const res = await fetchFn(path);
	if (!res.ok) throw new Error(`Failed to load asset ${path}: HTTP ${res.status}`);
	const type = res.headers.get('content-type') ?? 'image/png';
	const uri = `data:${type};base64,${Buffer.from(await res.arrayBuffer()).toString('base64')}`;
	assetDataUriCache.set(path, uri);
	return uri;
}

async function loadGoogleFont(font: string, text: string) {
	const url = `https://fonts.googleapis.com/css2?family=${font}&text=${encodeURIComponent(text)}`;
	const css = await (await fetch(url)).text();
	const resource = css.match(/src: url\(([^)]+)\) format\('(opentype|truetype|woff)'\)/);

	if (resource) {
		const response = await fetch(resource[1]);
		if (response.status == 200) {
			return await response.arrayBuffer();
		}
	}

	throw new Error('failed to load font data');
}

export const GET: RequestHandler = async ({ params, url, fetch, platform }) => {
	const assetFetch: typeof fetch = platform?.env?.ASSETS
		? (input, init) =>
				platform.env.ASSETS.fetch(
					new Request(new URL(input instanceof Request ? input.url : input, url.origin), init)
				)
		: fetch;
	try {
		const searchParams = url.searchParams;
		const locale: Locale = isLocale(searchParams.get('locale'))
			? assertIsLocale(searchParams.get('locale'))
			: 'en';

		const cache = edgeCache();
		const cacheKey = new Request(`${SITE_CANONICAL_HOST}${url.pathname}?locale=${locale}`);
		const waitUntil = (work: Promise<unknown>) => {
			const ctx = platform?.ctx ?? platform?.context;
			if (ctx) ctx.waitUntil(work);
		};
		if (cache) {
			const cached = await cache.match(cacheKey).catch(() => undefined);
			if (cached) return cached;
		}

		console.info(`[API][OG][Players] Incoming request`, {
			id: params.id,
			q: Object.fromEntries(url.searchParams.entries())
		});

		console.info(`[API][OG][Players] Fetching player by id/slug`);
		const id = params.id;
		const player = await getPlayer(id);
		if (!player) {
			console.info(`[API][OG][Players] Player not found`);
			const missing = new Response('Player not found', {
				status: 404,
				headers: { 'Cache-Control': OG_NOT_FOUND_CACHE_CONTROL }
			});
			if (cache) waitUntil(cache.put(cacheKey, missing.clone()).catch(() => {}));
			return missing;
		}
		console.info(`[API][OG][Players] Player found: ${player.name}`);

		console.info(`[API][OG][Players] Fetching aggregated stats`);
		const stats = await getPlayerStats(player.id);

		console.info(`[API][OG][Players] Fetching materialized rating/events`);
		const mat = await db.query.playerStats.findFirst({
			where: (t, { eq }) => eq(t.playerId, player.id)
		});
		const rating = mat?.playerRating ?? 0;
		const eventsCount = mat?.eventsCount ?? (stats.events?.length || 0);

		console.info(`[API][OG][Players] Calculating approximate global rank by rating`);
		const [{ better }] = await db
			.select({ better: sql<number>`count(*)` })
			.from(schema.playerStats)
			.where(sql`${schema.playerStats.playerRating} > ${rating}`);
		const rank = (better ?? 0) + 1;

		// Rank color mapping (cf. TeamMember.svelte threshold colors)
		let rankColor = '#9ca3af'; // gray-400 default
		if (rank === 1)
			rankColor = '#facc15'; // yellow-400
		else if (rank === 2)
			rankColor = '#d1d5db'; // gray-300
		else if (rank === 3)
			rankColor = '#d97706'; // amber-600
		else if (rank <= 10)
			rankColor = '#60a5fa'; // blue-400
		else if (rank <= 25)
			rankColor = '#34d399'; // emerald-400
		else if (rank <= 50) rankColor = '#22d3ee'; // cyan-400

		console.info(`[API][OG][Players] Deriving current teams and latest event`);
		const currentTeams = (player.teams || []).filter((t) => t.role === 'active');
		const currentTeamLabel = currentTeams.map((t) => t.name).join(' / ');
		let latestEventName: string | null = null;
		if (stats.events && stats.events.length > 0) {
			const sorted = [...stats.events].sort(
				(a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()
			);
			const latestEvents = sorted
				.slice(0, 2)
				.map((e) => e.name)
				.join(' / ');
			latestEventName = latestEvents || null;
		}

		console.info(`[API][OG][Players] Processing avatar`);
		// Vite resolves the asset import to a root-relative path; satori and
		// fetch() both need an absolute URL.
		let avatarURL: string = new URL(placeholderAvatar, url.origin).href; // fallback
		if (player.avatar) {
			const processed = await processImageURL(player.avatar);
			if (processed) avatarURL = processed;
		}

		let avatarImageBase64: string | null = null;
		let avatarImageType = 'image/png';
		try {
			const fetchedAvatarImage = await fetch(avatarURL);
			if (!fetchedAvatarImage.ok) throw new Error(`HTTP ${fetchedAvatarImage.status}`);
			avatarImageType = fetchedAvatarImage.headers.get('content-type') ?? avatarImageType;
			const avatarImage = await fetchedAvatarImage.blob();
			avatarImageBase64 = Buffer.from(await avatarImage.arrayBuffer()).toString('base64');
		} catch (error) {
			console.error(`[API][OG][Players] Failed to fetch avatar image: ${error}`);
		}

		// Nationality names from country codes
		const nationalityNames = (player.nationalities || []).join(', ');

		const [bgImage, logo] = await Promise.all([
			loadAssetDataUri(assetFetch, '/blurred.jpg'),
			loadAssetDataUri(assetFetch, '/favicon-96x96.png')
		]);
		const labelTeam = m['content.players.current_teams']
			? m['content.players.current_teams']({ count: currentTeams.length }, { locale })
			: 'Team';
		const labelLatestEvent = m.attended_events(undefined, { locale });
		const profileLabel = 'Player Profile • LemonTV';
		const canonicalUrl = `${SITE_CANONICAL_HOST}/players/${player.slug || player.id}`;

		console.info(`[API][OG][Players] Building markup`);
		const statBoxStyle =
			'display: flex; flex-direction: column; background: rgba(29,41,61,0.65); border-radius: 14px; padding: 20px 22px; min-width: 180px; align-items: flex-start; box-shadow: inset 0 0 8px 1px rgba(0,0,0,0.05);';
		const statBoxLabelStyle = 'display: flex; font-size: 20px; color: #cbd5e1';
		const statBoxValueStyle = 'display: flex; font-size: 36px; font-weight: 800';
		const ratingValueStyle = `${statBoxValueStyle}; color: #fde047`; // yellow-300
		const kdValueStyle = `${statBoxValueStyle}; color: #93c5fd`; // blue-300
		const winRateValueStyle = `${statBoxValueStyle}; color: #86efac`; // green-300
		const winsValueStyle = `${statBoxValueStyle}; color: #ffffff`; // white

		const markup = html`
			<div
				style="display: flex; flex-direction: column; width: 1200px; height: 630px; position: relative; font-family: Saira, 'Noto Sans JP', sans-serif; background: black;"
			>
				<!-- Background image -->
				<img
					src="${bgImage}"
					style="display: flex; position: absolute; top: 0; left: 0; width: 1200px; height: 630px; object-fit: cover; filter: blur(18px); opacity: 0.45;"
				/>
				<!-- Branding header -->
				<div
					style="display: flex; flex-direction: row; align-items: center; gap: 12px; opacity: 0.95; padding: 12px 52px; margin-top: 12px;"
				>
					<img
						src="${logo}"
						style="display: flex; width: 58px; height: 58px; border-radius: 10px;"
					/>
					<div
						style="display: flex; font-size: 46px; font-weight: 700; letter-spacing: 0.5px; color: white;"
					>
						LemonTV
					</div>
				</div>
				<!-- Main content -->
				<div
					style="display: flex; position: relative; flex-direction: row; align-items: center; justify-content: center; padding: 12px 48px 24px; width: 100%"
				>
					<!-- Card -->
					<div
						style="display: flex; flex-direction: row; gap: 32px; align-items: center; background: linear-gradient(135deg, rgba(71,85,105,0.68), rgba(30,41,59,0.90)); border: 1px solid rgba(255,255,255,0.30); border-radius: 24px; padding: 32px 36px; box-shadow: 0 12px 42px rgba(0,0,0,0.5); width: 1120px;"
					>
						<!-- Left: Avatar inside card -->
						<div style="display: flex; flex-direction: column; gap: 24px;">
							<div
								style="display: flex; flex-direction: column; width: 240px; height: 240px; border-radius: 100%; overflow: hidden; box-shadow: 0 10px 36px rgba(0,0,0,0.4)"
							>
								<img
									src="${avatarImageBase64
										? `data:${avatarImageType};base64,${avatarImageBase64}`
										: avatarURL}"
									width="240"
									height="240"
									style="display: flex; object-fit: cover; width: 240px; height: 240px; background: black;"
								/>
							</div>
							<div
								style="display: flex; gap: 8px; align-items: center; text-center; justify-content: center; color: #e5e7eb; font-weight: 600; font-size: 30px;"
							>
								${nationalityNames || '—'}
							</div>
						</div>
						<!-- Right: name, meta, stats, footer -->
						<div
							style="display: flex; flex-direction: column; gap: 18px; color: #f8fafc; flex: 1; min-width: 0;"
						>
							<!-- Title row with name and rank badge -->
							<div
								style="display: flex; flex-direction: row; align-items: baseline; gap: 16px; justify-content: space-between;"
							>
								<div
									style="display: flex; font-size: 68px; font-weight: 800; line-height: 1.1; text-shadow: 0 2px 6px rgba(0,0,0,0.4); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;"
								>
									${player.name}
								</div>
								<!-- Player rank with color -->
								<div style="display: flex; font-size: 36px; font-weight: 700; color: ${rankColor};">
									${m.rank(undefined, { locale })} #${rank}
								</div>
							</div>
							<!-- Meta row for team and latest event (no events count here) -->
							<div
								style="display: flex; flex-direction: row; flex-wrap: wrap; gap: 22px; color: #e2e8f0; font-size: 22px;"
							>
								<div style="display: flex; flex-direction: row; align-items: center; gap: 8px;">
									<span>${labelTeam}</span>
									<span style="color: #fff; font-weight: 600; font-size: 32px;"
										>${currentTeamLabel || '—'}</span
									>
								</div>
							</div>
							<!-- Stats row: larger and consistent boxes with colored values -->
							<div style="display: flex; flex-direction: row; gap: 18px; margin-top: 10px;">
								<div style="${statBoxStyle}">
									<div style="${statBoxLabelStyle}">${m.wins(undefined, { locale })}</div>
									<div style="${winsValueStyle}">${String(stats.wins)}</div>
								</div>
								<div style="${statBoxStyle}">
									<div style="${statBoxLabelStyle}">${m.win_rate(undefined, { locale })}</div>
									<div style="${winRateValueStyle}">
										${((stats.winRate ?? 0) * 100).toFixed(1)}%
									</div>
								</div>
								<div style="${statBoxStyle}">
									<div style="${statBoxLabelStyle}">${m.kd_ratio(undefined, { locale })}</div>
									<div style="${kdValueStyle}">${(stats.kd || 0).toFixed(2)}</div>
								</div>
								<div style="${statBoxStyle}">
									<div style="${statBoxLabelStyle}">${m.rating(undefined, { locale })}</div>
									<div style="${ratingValueStyle}">${rating.toFixed(2)}</div>
								</div>
							</div>
							<!-- Events count under stats -->
							<div
								style="display: flex; flex-direction: row; gap: 12px; color: #cbd5e1; font-size: 20px; margin-top: 12px; justify-content: space-between; align-items: center;"
							>
								<div style="display: flex;">
									${labelLatestEvent}:
									<span style="color: #fff; font-weight: 600; margin-left: 8px;"
										>${String(eventsCount)}</span
									>
								</div>
								<div style="display: flex;">
									<span style="color: #fff; font-weight: 600; margin-left: 8px;"
										>${latestEventName || '—'}</span
									>
								</div>
							</div>
						</div>
					</div>
				</div>
				<!-- Footer row: nationality • profile label • canonical URL -->
				<div
					style="display: flex; flex-direction: row; gap: 16px; color: #cbd5e1; font-size: 20px; margin-top: 12px; justify-content: space-between; align-items: center; padding: 0 56px 12px;"
				>
					<div style="display: flex; color: white;">${profileLabel}</div>
					<div style="display: flex; color: #94a3b8;">${canonicalUrl}</div>
				</div>
			</div>
		`;

		// Deferred import: workers-og pulls in a .wasm ES module, which only the
		// workerd runtime can load at module scope.
		const { ImageResponse } = await import('workers-og');

		console.info(`[API][OG][Players] Loading fonts`);
		// Every string the markup renders must be present here: the fonts are
		// fetched as glyph subsets, and characters outside the subset render as
		// tofu boxes.
		const asciiGlyphs =
			'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 .,:;/#%()-–—•?';
		const textForFont = `${player.name} ${currentTeamLabel} ${latestEventName ?? ''} ${labelTeam} ${labelLatestEvent} ${nationalityNames} ${canonicalUrl} ${profileLabel} ${asciiGlyphs} ${m.wins(undefined, { locale })} ${m.win_rate(undefined, { locale })} ${m.kd_ratio(undefined, { locale })} ${m.rating(undefined, { locale })}`;
		const [sairaData, notoData] = await Promise.all([
			loadGoogleFont('Saira', textForFont),
			loadGoogleFont('Noto+Sans+JP', textForFont)
		]);
		const res = new ImageResponse(markup as any, {
			width: 1200,
			height: 630,
			fonts: [
				{ name: 'Saira', data: sairaData },
				{ name: 'Noto Sans JP', data: notoData }
			]
		});
		console.info(`[API][OG][Players] Rendering image (awaiting blob)`);
		const blob = await res.blob();
		console.info(`[API][OG][Players] Image ready, sending response (${blob.size} bytes)`);
		const response = new Response(blob, {
			headers: {
				'Content-Type': 'image/png',
				'Cache-Control': OG_CACHE_CONTROL
			}
		});
		if (cache) waitUntil(cache.put(cacheKey, response.clone()).catch(() => {}));
		return response;
	} catch (error) {
		console.error('[API][OG][Players] Failed to generate image:', error);
		return new Response('Failed to generate player OG image', { status: 500 });
	}
};
