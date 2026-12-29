import { CapacitorHttp } from '@capacitor/core';
import { ApiError } from './api-error.js';
import { readJson, writeJson } from './prefs.js';

// Le son d'un épisode vient du flux RSS public de l'émission, trouvé par l'API iTunes Search. Jamais de Spotify.
const ITUNES_SEARCH = 'https://itunes.apple.com/search';
const SERVICE = 'Podcasts';
const FALLBACK_COUNTRY = 'US';
const ITUNES_LIMIT = 25;
const FEEDS_TRIED = 3;
const CONNECT_TIMEOUT_MS = 8000;
const READ_TIMEOUT_MS = 15000;
const TOTAL_TIMEOUT_MS = 30000;
const MB = 1024 * 1024;
const SEARCH_MAX_BYTES = 2 * MB;
const FEED_MAX_BYTES = 30 * MB;
// Les épisodes récents sont en tête : au-delà, la fin du flux est ignorée plutôt que de geler l'analyse.
const FEED_MAX_PARSED = 12 * MB;
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

const FEEDS_KEY = 'podcasts.feeds';
const SOURCES_KEY = 'podcasts.sources';
const POSITIONS_KEY = 'podcasts.positions';
const FEED_KEEP_MS = 30 * DAY;
const SOURCE_KEEP_MS = 7 * DAY;
const MISS_KEEP_MS = 30 * MINUTE;
const PARSED_KEEP_MS = 30 * MINUTE;
const PARSED_KEPT = 4;
const STORED_MAX = 500;

const SAVE_EVERY_MS = 10000;
const RESUME_MIN_MS = 5000;
const DONE_MARGIN_MS = 30000;
const DONE_RATIO = 0.98;

/* Correspondance : fonctions pures. */

const words = (text) => String(text ?? '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const keyOf = (text) => words(text).join(' ');
const numbersOf = (list) => list.filter((word) => /^\d+$/.test(word)).map(Number).sort((a, b) => a - b).join(' ');

function similarity(a, b) {
  const left = new Set(a);
  const right = new Set(b);
  if (!left.size || !right.size) return 0;
  const common = [...left].filter((word) => right.has(word)).length;
  return common / (left.size + right.size - common);
}

const NAME_MIN = 0.5;
const PUBLISHER_MIN = 0.5;

// Les flux plausibles, du plus sûr au moins sûr. L'épisode retrouvé dedans tranche ensuite.
export function rankShows(show, results) {
  const name = words(show.name);
  const publisher = words(show.publisher);
  return (results ?? [])
    .map((entry) => {
      const url = secureUrl(entry?.feedUrl);
      const title = words(entry?.collectionName ?? entry?.trackName);
      const exact = title.length > 0 && title.join(' ') === name.join(' ');
      const author = similarity(publisher, words(entry?.artistName));
      return { url, exact, author, score: (exact ? 2 : similarity(name, title)) + author };
    })
    .filter((entry) => entry.url && (entry.exact || (entry.score - entry.author >= NAME_MIN && (!publisher.length || entry.author >= PUBLISHER_MIN))))
    .sort((a, b) => b.score - a.score)
    .filter((entry, index, all) => all.findIndex((other) => other.url === entry.url) === index);
}

const DATE_CLOSE_DAYS = 1.5;
const DATE_LOOSE_DAYS = 3.5;
const TITLE_MIN = 0.6;
const TIE_MARGIN = 0.05;

// Titre identique : la date ou la durée doit suivre. Titre seulement proche : il faut les deux.
export function matchEpisode(track, items) {
  const title = words(track.name);
  const key = title.join(' ');
  const numbers = numbersOf(title);
  const seconds = (track.durationMs ?? 0) / 1000;
  // Spotify ne donne que le jour : on compare à midi pour absorber les fuseaux.
  const released = /^\d{4}-\d{2}-\d{2}$/.test(track.released ?? '') ? Date.parse(`${track.released}T12:00:00Z`) : NaN;
  const accepted = [];
  for (const item of items) {
    const other = words(item.title);
    const exact = key.length > 0 && other.join(' ') === key;
    const close = exact ? 1 : similarity(title, other);
    if (close < TITLE_MIN) continue;
    const otherNumbers = numbersOf(other);
    if (!exact && numbers && otherNumbers && numbers !== otherNumbers) continue;
    const days = Number.isFinite(released) && Number.isFinite(item.time) ? Math.abs(item.time - released) / DAY : null;
    const gap = seconds > 0 && item.seconds > 0 ? Math.abs(item.seconds - seconds) : null;
    // Les publicités insérées à la volée changent la durée d'un flux à l'autre.
    const tight = gap !== null && gap <= Math.max(90, seconds * 0.05);
    const loose = gap !== null && gap <= Math.max(300, seconds * 0.15);
    const fits = exact
      ? (days === null && gap === null) || (days !== null && days <= DATE_LOOSE_DAYS) || loose
      : days !== null && days <= DATE_CLOSE_DAYS && tight;
    if (!fits) continue;
    accepted.push({ item, exact, score: (exact ? 2 : close) - Math.min(days ?? 15, 30) / 30 - Math.min(gap === null ? 0.5 : gap / seconds, 1) });
  }
  accepted.sort((a, b) => b.score - a.score);
  const [best, second] = accepted;
  if (!best) return null;
  // Deux titres proches à égalité : mieux vaut ne rien jouer que le mauvais épisode.
  if (!best.exact && second && best.score - second.score < TIE_MARGIN) return null;
  return best.item;
}

function secureUrl(raw) {
  try {
    const url = new URL(String(raw ?? '').trim());
    if (url.protocol === 'http:') {
      url.protocol = 'https:';
      if (url.port) return null;
    }
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

function parseSeconds(raw) {
  const parts = String(raw ?? '').trim().split(':').map(Number);
  if (!parts.length || parts.length > 3 || parts.some((part) => !Number.isFinite(part) || part < 0)) return 0;
  return parts.reduce((total, part) => total * 60 + part, 0);
}

const AUDIO_FILE = /\.(mp3|m4a|m4b|aac|wav)$/i;

function audioAddress(node) {
  const url = secureUrl(node?.getAttribute('url'));
  if (!url) return null;
  const type = (node.getAttribute('type') ?? '').toLowerCase();
  return type.startsWith('audio/') || (!type.startsWith('video/') && AUDIO_FILE.test(new URL(url).pathname)) ? url : null;
}

export function parseFeed(xml, Parser = globalThis.DOMParser) {
  let source = xml.replace(/^[\uFEFF\s]+/, '');
  if (source.length > FEED_MAX_PARSED) {
    const end = source.lastIndexOf('</item>', FEED_MAX_PARSED);
    if (end < 0) throw new Error('flux trop lourd');
    source = `${source.slice(0, end)}</item></channel></rss>`;
  }
  const doc = new Parser().parseFromString(source, 'text/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('flux illisible');
  return Array.from(doc.getElementsByTagName('item')).map((item) => {
    const child = (name) => Array.from(item.childNodes).find((node) => node.nodeName === name) ?? null;
    return {
      title: child('title')?.textContent?.trim() || child('itunes:title')?.textContent?.trim() || '',
      time: Date.parse(child('pubDate')?.textContent?.trim() ?? ''),
      seconds: parseSeconds(child('itunes:duration')?.textContent),
      url: audioAddress(child('enclosure')),
    };
  }).filter((item) => item.url && item.title);
}

/* Réseau : requêtes natives, https seulement, taille et délai bornés. */

function limited(job, action) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new ApiError({ service: SERVICE, action, status: 0, detail: 'délai dépassé' })), TOTAL_TIMEOUT_MS);
  });
  return Promise.race([job, timeout]).finally(() => clearTimeout(timer));
}

const lengthOf = (headers) => Number(Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === 'content-length')?.[1]) || 0;

async function request(options, action, maxBytes) {
  const tooBig = () => new ApiError({ service: SERVICE, action, status: 413, detail: 'réponse trop lourde' });
  let res;
  try {
    res = await limited(CapacitorHttp.request({ connectTimeout: CONNECT_TIMEOUT_MS, readTimeout: READ_TIMEOUT_MS, ...options }), action);
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError({ service: SERVICE, action, status: 0, detail: error.message });
  }
  if (res.status < 200 || res.status >= 300) throw new ApiError({ service: SERVICE, action, status: res.status });
  if (lengthOf(res.headers) > maxBytes || (typeof res.data === 'string' && res.data.length > maxBytes * (4 / 3) + 4)) throw tooBig();
  return res;
}

async function searchItunes(term, country) {
  const action = 'recherche de l’émission';
  const { data } = await request({ method: 'GET', url: ITUNES_SEARCH, params: { media: 'podcast', entity: 'podcast', limit: String(ITUNES_LIMIT), country, term } }, action, SEARCH_MAX_BYTES);
  try {
    const body = typeof data === 'string' ? JSON.parse(data) : data;
    return Array.isArray(body?.results) ? body.results : [];
  } catch (error) {
    throw new ApiError({ service: SERVICE, action, status: 502, detail: error.message });
  }
}

function decodeXml(base64) {
  const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 200));
  const charset = head.match(/encoding=["']([\w-]+)["']/i)?.[1] ?? 'utf-8';
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch (error) {
    console.warn(`Encodage ${charset} inconnu, lu en UTF-8`, error);
    return new TextDecoder().decode(bytes);
  }
}

const parsed = new Map();

async function readFeed(url) {
  const kept = parsed.get(url);
  if (kept && Date.now() - kept.at < PARSED_KEEP_MS) return kept.items;
  const action = 'lecture du flux de l’émission';
  // La requête native ne sait pas s'arrêter en route : un flux qui s'annonce trop lourd n'est pas téléchargé.
  // Certains serveurs refusent HEAD : seul le poids compte ici, la vraie requête dira le reste.
  await request({ method: 'HEAD', url }, action, FEED_MAX_BYTES).catch((error) => {
    if (error.status === 413) throw error;
  });
  const { data } = await request({ method: 'GET', url, responseType: 'arraybuffer', headers: { Accept: 'application/rss+xml, application/xml, text/xml' } }, action, FEED_MAX_BYTES);
  let items;
  try {
    items = parseFeed(decodeXml(data));
  } catch (error) {
    throw new ApiError({ service: SERVICE, action, status: 422, detail: error.message });
  }
  parsed.delete(url);
  parsed.set(url, { at: Date.now(), items });
  if (parsed.size > PARSED_KEPT) parsed.delete(parsed.keys().next().value);
  return items;
}

/* Mémoire locale. */

const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function createStore(key) {
  let entries = {};
  const ready = readJson(key, {}).then((stored) => { entries = { ...(isRecord(stored) ? stored : {}), ...entries }; }, (error) => console.warn(`Donnée ${key} illisible`, error));
  return {
    ready,
    get: (id) => (Object.hasOwn(entries, id) ? entries[id] : null),
    put(id, value) { entries[id] = { ...value, at: Date.now() }; },
    drop(id) { delete entries[id]; },
    async save() {
      await ready;
      const kept = Object.entries(entries).sort(([, a], [, b]) => (b.at ?? 0) - (a.at ?? 0)).slice(0, STORED_MAX);
      entries = Object.fromEntries(kept);
      await writeJson(key, entries);
    },
  };
}

const feeds = createStore(FEEDS_KEY);
const sources = createStore(SOURCES_KEY);
const positions = createStore(POSITIONS_KEY);
export const podcastsReady = Promise.all([feeds.ready, sources.ready, positions.ready]);

/* Source du son. */

function deviceCountry() {
  const region = String(globalThis.navigator?.language ?? '').split('-')[1];
  return /^[A-Za-z]{2}$/.test(region ?? '') ? region.toUpperCase() : 'FR';
}

async function candidateFeeds(show) {
  const country = deviceCountry();
  const searches = [[show.name, country]];
  if (show.publisher) searches.push([`${show.name} ${show.publisher}`, country]);
  if (country !== FALLBACK_COUNTRY) searches.push([show.name, FALLBACK_COUNTRY]);
  let results = [];
  for (const [term, store] of searches) {
    results = results.concat(await searchItunes(term, store));
    const ranked = rankShows(show, results);
    if (ranked.some((entry) => entry.exact)) return ranked;
  }
  return rankShows(show, results);
}

const isFresh = (entry, keep) => Boolean(entry && Date.now() - entry.at < keep);
const pending = new Map();
const misses = new Map();

async function findSource(track) {
  const show = { id: track.showId || keyOf(track.album), name: track.album, publisher: track.publisher ?? '' };
  if (!keyOf(show.name)) return { reason: 'show' };
  const known = feeds.get(show.id);
  const candidates = isFresh(known, FEED_KEEP_MS) && secureUrl(known.url) ? [{ url: known.url }] : await candidateFeeds(show);
  let failure = null;
  let read = 0;
  for (const { url } of candidates.slice(0, FEEDS_TRIED)) {
    try {
      const found = matchEpisode(track, await readFeed(url));
      read++;
      if (!found) continue;
      feeds.put(show.id, { url });
      return { url: found.url };
    } catch (error) {
      console.warn(`Flux ${url} indisponible`, error);
      failure = error;
      // Flux déplacé : la prochaine demande refera la recherche.
      if (known?.url === url && error.status >= 400) {
        feeds.drop(show.id);
        feeds.save();
      }
      if (error.status === 0) break;
    }
  }
  // Flux supprimé ou illisible : l'émission n'est plus publique. Panne ou réseau : à retenter.
  if (!read && failure && (failure.status === 0 || failure.status >= 500)) throw failure;
  return { reason: read ? 'episode' : 'show' };
}

export const isEpisode = (track) => track?.kind === 'episode' || String(track?.uri ?? '').startsWith('spotify:episode:');

// { id, url } du fichier audio public, ou null si l'épisode n'existe pas hors de Spotify. Lève une ApiError si le réseau manque.
export async function episodeSource(track) {
  const safe = String(track?.id ?? '').replace(/[^A-Za-z0-9_-]/g, '');
  if (!safe || !isEpisode(track)) return null;
  await podcastsReady;
  const id = `ep_${safe}`;
  const known = sources.get(safe);
  if (isFresh(known, SOURCE_KEEP_MS) && secureUrl(known.url)) return { id, url: known.url };
  if (isFresh(misses.get(safe), MISS_KEEP_MS)) return null;
  if (!pending.has(safe)) pending.set(safe, findSource(track).finally(() => pending.delete(safe)));
  const { url, reason } = await pending.get(safe);
  if (!url) {
    misses.set(safe, { reason, at: Date.now() });
    return null;
  }
  misses.delete(safe);
  sources.put(safe, { url });
  sources.save();
  feeds.save();
  return { id, url };
}

// 'show' : émission sans flux public ; 'episode' : flux trouvé, mais sans cet épisode.
export const missReason = (track) => misses.get(track?.id)?.reason ?? null;

/* Reprise : la position gardée ici, sauf si Spotify en connaît une nouvelle depuis (écoute sur un autre appareil). */

const listeners = new Set();
export function onPositions(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
const notify = () => { for (const listener of listeners) listener(); };

const spotifyMark = (track) => (track.played ? -1 : track.resumeMs ?? 0);

export function resumeOf(track) {
  const local = positions.get(track.id);
  const total = track.durationMs || 0;
  const { ms, done } = local && local.seen === spotifyMark(track) ? local : { ms: track.resumeMs ?? 0, done: Boolean(track.played) };
  if (done) return { ms: 0, done: true, ratio: 1 };
  const at = Number.isFinite(ms) && ms >= RESUME_MIN_MS && (!total || ms < total) ? ms : 0;
  return { ms: at, done: false, ratio: total ? at / total : 0 };
}

export const resumeSeconds = (track) => (isEpisode(track) ? resumeOf(track).ms / 1000 : 0);

function remember(track, ms, totalMs) {
  const total = totalMs || track.durationMs || 0;
  const done = total > 0 && ms >= Math.min(total * DONE_RATIO, Math.max(0, total - DONE_MARGIN_MS));
  positions.put(track.id, { ms: Math.round(ms), done, seen: spotifyMark(track) });
}

export async function setPlayed(track, played) {
  await podcastsReady;
  positions.put(track.id, { ms: 0, done: played, seen: spotifyMark(track) });
  notify();
  await positions.save();
}

let followed = null;

// Suit le lecteur pour retenir où chaque épisode s'arrête. Sans effet au deuxième appel.
export function initPodcasts(player) {
  if (followed) return;
  followed = player;
  let active = null;
  let savedAt = 0;
  let dirty = false;
  const flush = () => {
    if (!dirty) return;
    dirty = false;
    savedAt = Date.now();
    positions.save();
    notify();
  };
  player.addEventListener('track', ({ detail }) => {
    // Pendant le chargement, la position lue est encore celle du titre d'avant.
    active = detail.status === 'playing' && isEpisode(detail.track) ? detail.track : null;
    flush();
  });
  player.addEventListener('state', () => {
    if (!active || player.current?.id !== active.id) return;
    const { currentTime, duration, paused } = player.audio;
    const ms = (currentTime || 0) * 1000;
    if (ms < RESUME_MIN_MS) return;
    remember(active, ms, Number.isFinite(duration) ? duration * 1000 : 0);
    dirty = true;
    if (paused || Date.now() - savedAt >= SAVE_EVERY_MS) flush();
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); });
}
