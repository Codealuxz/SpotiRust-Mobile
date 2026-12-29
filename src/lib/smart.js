import { fetchLikedTracks, replacePlaylist } from './spotify.js';
import { STYLES, stylesOf, knownFamilies, fetchGenres } from './genres.js';
import { historyReady, lastPlayed, dayOf } from './history.js';
import { listenbrainzReady } from './listenbrainz.js';
import { readJson, writeJson, plain, shuffled, wait } from './prefs.js';

// Playlists intelligentes du bureau (smart.js) : de vraies playlists Spotify, remplies selon des règles tirées
// des titres likés (copie déjà lue par l'app) et remises à jour une fois par jour.
const STORE_KEY = 'smart.playlists';
const DAY_MS = 24 * 60 * 60 * 1000;
const SYNC_AFTER_MS = 20 * 60 * 60 * 1000;
const SYNC_DELAY_MS = 45000;
// Une mise à jour refusée n'est pas retentée à chaque retour dans l'app.
const RETRY_AFTER_MS = 60 * 60 * 1000;
const SYNC_GAP_MS = 2000;
const GENRE_BATCH = 20;
const ID_PATTERN = /^[0-9A-Za-z]{22}$/;
const TRACK_URI_PATTERN = /^spotify:track:[0-9A-Za-z]{22}$/;
const MAX_ARTIST = 80;
const YEAR_MIN = 1900;
const YEAR_MAX = 2100;
const DEFAULT_LIMIT = 100;
// Titres oubliés : likés depuis plus de deux mois, sans écoute depuis trois mois.
const FORGOTTEN_LIKED_MS = 60 * DAY_MS;
const FORGOTTEN_QUIET_MS = 90 * DAY_MS;

export const SMART_DESCRIPTION = 'Playlist intelligente SpotiRust, mise à jour chaque jour.';
export const FORGOTTEN_NAME = 'Titres oubliés';
export const LIMITS = [25, 50, 100, 250, 500];
export const ADDED_WITHIN = [
  { days: 0, label: 'Peu importe' },
  { days: 30, label: 'Le dernier mois' },
  { days: 90, label: 'Les 3 derniers mois' },
  { days: 365, label: 'La dernière année' },
];
export const ORDERS = [
  { id: 'added', label: 'Les plus récents d’abord' },
  { id: 'random', label: 'Au hasard, renouvelé chaque jour' },
];

export const defaultRules = () => ({ forgotten: false, style: '', artist: '', yearFrom: 0, yearTo: 0, addedDays: 0, order: 'added', limit: DEFAULT_LIMIT });
export const forgottenRules = () => ({ ...defaultRules(), forgotten: true, order: 'random', limit: 50 });

function yearIn(value) {
  const year = Number.parseInt(value, 10);
  return year >= YEAR_MIN && year <= YEAR_MAX ? year : 0;
}

// Valeurs d'un formulaire ou du stockage, ramenées à des règles valides. Des années inversées sont remises dans l'ordre.
export function cleanRules(raw) {
  let [yearFrom, yearTo] = [yearIn(raw?.yearFrom), yearIn(raw?.yearTo)];
  if (yearFrom && yearTo && yearFrom > yearTo) [yearFrom, yearTo] = [yearTo, yearFrom];
  return {
    forgotten: Boolean(raw?.forgotten),
    style: STYLES.some((style) => style.id === raw?.style) ? raw.style : '',
    artist: String(raw?.artist ?? '').trim().slice(0, MAX_ARTIST),
    yearFrom,
    yearTo,
    addedDays: ADDED_WITHIN.some((entry) => entry.days === Number(raw?.addedDays)) ? Number(raw.addedDays) : 0,
    order: ORDERS.some((entry) => entry.id === raw?.order) ? raw.order : 'added',
    limit: LIMITS.includes(Number(raw?.limit)) ? Number(raw.limit) : DEFAULT_LIMIT,
  };
}

const yearOf = (track) => Number.parseInt(track.released?.slice(0, 4) ?? '', 10);
const addedOf = (track) => Date.parse(track.addedAt ?? '') || 0;

// Un nom fait seulement de signes (« !!! ») n'a plus rien une fois simplifié : il est alors comparé tel quel.
function artistMatcher(text) {
  const wanted = plain(text);
  const raw = text.trim().toLowerCase();
  if (!raw) return () => true;
  return (track) => track.artists.some((name) => (wanted ? plain(name).includes(wanted) : name.toLowerCase().includes(raw)));
}

// Tout sauf le style : lui seul demande des appels à Deezer, réservés aux titres qui passent le reste.
export function candidates(tracks, rules, now = Date.now()) {
  const byArtist = artistMatcher(rules.artist);
  const seen = new Set();
  return tracks.filter((track) => {
    if (!TRACK_URI_PATTERN.test(track?.uri ?? '') || seen.has(track.uri)) return false;
    seen.add(track.uri);
    if (!byArtist(track)) return false;
    const year = yearOf(track);
    if (rules.yearFrom && !(year >= rules.yearFrom)) return false;
    if (rules.yearTo && !(year <= rules.yearTo)) return false;
    if (rules.addedDays && now - addedOf(track) > rules.addedDays * DAY_MS) return false;
    return !rules.forgotten || (now - addedOf(track) >= FORGOTTEN_LIKED_MS && now - lastPlayed(track) >= FORGOTTEN_QUIET_MS);
  });
}

export function pick(tracks, rules, now = Date.now()) {
  const kept = candidates(tracks, rules, now).filter((track) => !rules.style || stylesOf(track).has(rules.style));
  const ordered = rules.order === 'random' ? shuffled(kept) : kept.sort((a, b) => addedOf(b) - addedOf(a));
  return ordered.slice(0, rules.limit).map((track) => track.uri);
}

let definitions = [];
let loading = null;

export function loadSmart() {
  loading ??= readJson(STORE_KEY, []).then((stored) => {
    definitions = (Array.isArray(stored) ? stored : [])
      .filter((entry) => ID_PATTERN.test(entry?.id ?? '') && entry.rules)
      .map((entry) => ({ id: entry.id, rules: cleanRules(entry.rules), syncedAt: Number(entry.syncedAt) || 0, triedAt: Number(entry.triedAt) || 0 }));
  }).catch((error) => {
    loading = null;
    throw error;
  });
  return loading;
}

const save = () => writeJson(STORE_KEY, definitions);
export const smartOf = (id) => definitions.find((entry) => entry.id === id) ?? null;

// Gardée avant le premier remplissage : s'il échoue, les règles restent et la mise à jour peut être relancée.
export async function defineSmart(id, rules) {
  await loadSmart();
  const entry = smartOf(id);
  if (entry) entry.rules = cleanRules(rules);
  else definitions.push({ id, rules: cleanRules(rules), syncedAt: 0, triedAt: Date.now() });
  save();
}

export async function forgetSmart(id) {
  await loadSmart();
  definitions = definitions.filter((entry) => entry.id !== id);
  save();
}

// Remplissages en cours : la page de la playlist en montre l'avancée.
const builds = new Map();
const buildListeners = new Set();

export const buildOf = (id) => builds.get(id) ?? null;

export function onBuild(listener) {
  buildListeners.add(listener);
  return () => buildListeners.delete(listener);
}

function setBuild(id, build) {
  if (build) builds.set(id, build);
  else builds.delete(id);
  for (const listener of [...buildListeners]) listener(id, build);
}

async function urisFor(rules, step) {
  step('Lecture de tes titres likés');
  await historyReady;
  if (rules.forgotten) await listenbrainzReady.catch((error) => console.warn('Titres oubliés : écoutes ListenBrainz indisponibles', error));
  const tracks = candidates(await fetchLikedTracks(), rules);
  if (!rules.style) return { uris: pick(tracks, rules), partial: false };
  const artists = [...new Set(tracks.flatMap((track) => track.artists))].filter(plain);
  for (let start = 0; start < artists.length; start += GENRE_BATCH) {
    step('Lecture des styles', start, artists.length);
    await fetchGenres(artists.slice(start, start + GENRE_BATCH));
  }
  const partial = artists.some((name) => knownFamilies(name) === null);
  const uris = pick(tracks, rules);
  // Deezer muet : vider la playlist ferait croire qu'aucun titre ne correspond.
  if (partial && !uris.length) throw new Error('Styles des artistes indisponibles pour l’instant, réessaie plus tard.');
  return { uris, partial };
}

let queue = Promise.resolve();
const filling = new Map();

// Un remplissage à la fois : Spotify limite les rafales. Renvoie { count, partial }.
export function fillSmart(id) {
  if (filling.has(id)) return filling.get(id);
  setBuild(id, { text: 'Préparation', done: 0, total: 0 });
  const job = queue.then(async () => {
    await loadSmart();
    const entry = smartOf(id);
    if (!entry) throw new Error('Cette playlist n’est plus mise à jour.');
    const { rules } = entry;
    const { uris, partial } = await urisFor(rules, (text, done = 0, total = 0) => setBuild(id, { text, done, total }));
    setBuild(id, { text: 'Remplissage de la playlist', done: 0, total: 0 });
    await replacePlaylist(id, uris);
    // Seul son horodatage change : une playlist oubliée pendant le remplissage ne revient pas.
    entry.syncedAt = Date.now();
    save();
    return { count: uris.length, partial };
  }).finally(() => {
    filling.delete(id);
    setBuild(id, null);
  });
  filling.set(id, job);
  queue = job.catch(() => {});
  return job;
}

// Une fois par jour : 20 h au moins depuis la dernière, et jamais deux fois à la même date.
export function isDue(entry, now = Date.now()) {
  if (entry.triedAt <= now && now - entry.triedAt < RETRY_AFTER_MS) return false;
  if (entry.syncedAt > now) return true;
  return now - entry.syncedAt >= SYNC_AFTER_MS && dayOf(new Date(entry.syncedAt)) !== dayOf(new Date(now));
}

let syncing = null;

export function syncAllSmart() {
  syncing ??= (async () => {
    await loadSmart();
    for (const entry of [...definitions]) {
      if (!smartOf(entry.id) || filling.has(entry.id) || !isDue(entry)) continue;
      entry.triedAt = Date.now();
      save();
      try {
        await fillSmart(entry.id);
      } catch (error) {
        console.warn('Playlist intelligente : mise à jour refusée', error);
        if (error.status === 404) await forgetSmart(entry.id);
        // Réseau coupé, session expirée ou quota atteint : les suivantes échoueraient aussi.
        else if (error.status !== 403) break;
      }
      await wait(SYNC_GAP_MS);
    }
  })().finally(() => { syncing = null; });
  return syncing;
}

let timer = null;
let started = false;

// À appeler une fois l'app connectée à Spotify. iOS garde l'app en mémoire des jours : un retour dans l'app
// compte comme un lancement, `isDue` empêche d'en faire plus d'une par jour.
export function initSmart() {
  if (started) return;
  started = true;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(() => syncAllSmart().catch((error) => console.warn('Playlists intelligentes indisponibles', error)), SYNC_DELAY_MS);
  };
  schedule();
  document.addEventListener('visibilitychange', () => { if (!document.hidden) schedule(); });
}
