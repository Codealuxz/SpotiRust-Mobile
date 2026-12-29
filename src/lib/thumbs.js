import { CapacitorHttp } from '@capacitor/core';
import { h, cover } from '../ui.js';
import { SPOTIFY } from './config.js';
import { coverUrl } from './cover-quality.js';
import { spotifyAuth, forgetCached } from './spotify.js';
import { ApiError, detailOf } from './api-error.js';
import { readJson, writeJson } from './prefs.js';
import { isListId, LIKED_ID } from './folders.js';
import { renderThumb, THUMB_STYLES, THUMB_TINTS, THUMB_SIZES, THUMB_BASES, THUMB_SEED_MAX } from './thumb-fx.js';

// Miniatures de playlist choisies par l'utilisateur, comme au bureau (thumbs.js, library.js).
// Les réglages tiennent dans Preferences ; les photos dans IndexedDB : trop lourdes pour un fichier
// que le système réécrit en entier à chaque enregistrement.
export const THUMBS_KEY = 'spotirust.thumbStyles';
const MAX_THUMB_STYLES = 300;
const DB_NAME = 'spotirust-thumbs';
const DB_STORE = 'images';
const IMAGE_PATTERN = /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/;
const MAX_IMAGES_KEPT = 40;
const SMOOTH_STYLES = ['aura', 'original'];
const UPLOAD_SCOPE = 'ugc-image-upload';
const UPLOAD_SIZE = 640;
// Spotify refuse une pochette de plus de 256 Ko, mesurés sur le texte base64.
const UPLOAD_MAX_LENGTH = 250000;
const UPLOAD_QUALITIES = [0.92, 0.8, 0.65, 0.5];
const VISIBLE_MARGIN = '200px';
// Les effets partent d'une image de 64 px : inutile de télécharger la plus grande.
const SOURCE_COVER = 32;

export const DEFAULT_THUMB = { style: 'original', size: 3, tint: 0, base: 'cover', seed: 0, stamp: 0 };
// L'app ne demande pas (encore) ce droit : l'envoi reste masqué tant qu'il n'est pas dans config.js.
export const canSendCovers = SPOTIFY.scopes.split(' ').includes(UPLOAD_SCOPE);

const isUntouched = (pref) => !pref || (pref.style === 'original' && pref.base === 'cover');
const inRange = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;

function cleanThumb(pref) {
  if (!THUMB_STYLES.includes(pref?.style) || !inRange(pref.size, 1, THUMB_SIZES) || !inRange(pref.tint, 0, THUMB_TINTS.length - 1)) return null;
  return {
    style: pref.style,
    size: pref.size,
    tint: pref.tint,
    base: THUMB_BASES.includes(pref.base) ? pref.base : 'cover',
    seed: inRange(pref.seed, 0, THUMB_SEED_MAX) ? pref.seed : 0,
    stamp: Number(pref.stamp) || 0,
  };
}

export function cleanThumbs(stored) {
  const entries = stored && typeof stored === 'object' ? Object.entries(stored) : [];
  return Object.fromEntries(entries.map(([id, pref]) => [id, cleanThumb(pref)]).filter(([id, pref]) => isListId(id) && pref).slice(-MAX_THUMB_STYLES));
}

let styles = new Map();
let loading = null;

export function loadThumbs() {
  loading ??= readJson(THUMBS_KEY, {}).then((stored) => {
    styles = new Map(Object.entries(cleanThumbs(stored)));
    for (const id of styles.keys()) refreshThumb(id);
  }).catch((error) => {
    loading = null;
    throw error;
  });
  return loading;
}

export const readThumb = (id) => styles.get(id) ?? null;

let database = null;

function openDb() {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(DB_STORE);
    request.onsuccess = () => {
      request.result.onclose = () => { database = null; };
      resolve(request.result);
    };
    request.onerror = () => reject(request.error);
  }).catch((error) => {
    database = null;
    throw error;
  });
  return database;
}

// WebKit coupe parfois la connexion en arrière-plan : on rouvre une fois (même parade que cache.js).
async function withImages(mode, work, retried = false) {
  const db = await openDb();
  let transaction;
  try {
    transaction = db.transaction(DB_STORE, mode);
  } catch (error) {
    if (error.name !== 'InvalidStateError' || retried) throw error;
    database = null;
    return withImages(mode, work, true);
  }
  const request = work(transaction.objectStore(DB_STORE));
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve(request.result);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error ?? new Error('Enregistrement de l’image interrompu'));
  });
}

const images = new Map();

export async function readThumbImage(id) {
  if (images.has(id)) return images.get(id);
  const url = (await withImages('readonly', (store) => store.get(id))) ?? null;
  if (images.size >= MAX_IMAGES_KEPT) images.delete(images.keys().next().value);
  images.set(id, url);
  return url;
}

// `image` : la photo choisie (data:), gardée avec le réglage ; revenir à la pochette la retire du stockage.
export async function writeThumb(id, pref, image = null) {
  if (!isListId(id)) throw new Error('Playlist non reconnue.');
  await loadThumbs();
  const next = isUntouched(pref) ? null : cleanThumb(pref);
  if (next?.base === 'image') {
    if (!IMAGE_PATTERN.test(image ?? '')) throw new Error('Image non reconnue.');
    if (image !== images.get(id)) await withImages('readwrite', (store) => store.put(image, id));
    images.set(id, image);
  } else if (styles.get(id)?.base === 'image') {
    await withImages('readwrite', (store) => store.delete(id));
    images.delete(id);
  }
  styles.delete(id);
  if (next) styles.set(id, next);
  styles = new Map([...styles].slice(-MAX_THUMB_STYLES));
  writeJson(THUMBS_KEY, Object.fromEntries(styles));
  refreshThumb(id);
}

async function sourceOf(playlist, pref) {
  const image = pref.base === 'image' ? pref.image ?? await readThumbImage(playlist.id) : null;
  if (image) return { id: playlist.id, url: image, tag: `image ${playlist.id} ${pref.stamp}` };
  return { id: playlist.id, url: playlist.cover ? coverUrl(playlist.cover, { size: SOURCE_COVER }) : null };
}

// L'adresse finale d'une miniature ; null quand la photo choisie n'est plus là et qu'aucun effet n'est posé.
async function thumbUrl(playlist, pref) {
  const source = await sourceOf(playlist, pref);
  if (pref.style === 'original' && pref.base === 'image') return source.tag ? source.url : null;
  return renderThumb(source, pref);
}

// Les effets ne sont calculés que pour les vignettes qui entrent à l'écran.
const pending = new WeakMap();
let visibility = null;

function whenVisible(node, run) {
  visibility ??= new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      visibility.unobserve(entry.target);
      pending.get(entry.target)?.();
      pending.delete(entry.target);
    }
  }, { rootMargin: VISIBLE_MARGIN });
  pending.set(node, run);
  visibility.observe(node);
}

// Vignette selon un réglage donné, enregistré ou en cours d'essai ; `original` dessine celle sans réglage.
export function styledCover(playlist, pref, { size, className = '' } = {}, original = () => cover(playlist.cover, { size, className })) {
  if (isUntouched(pref)) return original();
  const frame = h('div', { class: `cover is-processed ${SMOOTH_STYLES.includes(pref.style) ? 'is-smooth' : ''} ${className}`, style: size ? `width:${size}px;height:${size}px` : null });
  whenVisible(frame, () => thumbUrl(playlist, pref).then((url) => {
    frame.replaceChildren(url ? h('img', { src: url, alt: '' }) : original());
  }).catch((error) => {
    console.warn('Miniature indisponible, pochette d’origine à la place', error);
    frame.replaceChildren(original());
  }));
  return frame;
}

const drawn = new WeakMap();

// Vignette d'une playlist partout dans l'app : le choix de l'utilisateur, sinon sa pochette.
export function playlistCover(playlist, options, original) {
  const node = styledCover(playlist, readThumb(playlist.id), options, original);
  node.dataset.thumb = playlist.id;
  drawn.set(node, () => playlistCover(playlist, options, original));
  return node;
}

// Redessine sur place les vignettes déjà affichées, sans recharger les pages qui les portent.
function refreshThumb(id) {
  for (const node of document.querySelectorAll(`[data-thumb="${id}"]`)) {
    const redraw = drawn.get(node);
    if (redraw) node.replaceWith(redraw());
  }
}

// Le fond flouté d'une page suit la photo choisie, sinon la pochette.
export async function backdropOf(playlist) {
  if (readThumb(playlist.id)?.base !== 'image') return playlist.cover;
  return (await readThumbImage(playlist.id).catch((error) => {
    console.warn('Image de la miniature illisible', error);
    return null;
  })) ?? playlist.cover;
}

function loadImage(address) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.addEventListener('load', () => resolve(image));
    image.addEventListener('error', () => reject(new Error('Miniature illisible.')));
    image.src = address;
  });
}

async function coverJpeg(playlist, pref) {
  const url = await thumbUrl(playlist, pref);
  if (!url) throw new Error('Image de la miniature introuvable.');
  const image = await loadImage(url);
  const canvas = document.createElement('canvas');
  canvas.width = UPLOAD_SIZE;
  canvas.height = UPLOAD_SIZE;
  const context = canvas.getContext('2d');
  context.imageSmoothingEnabled = SMOOTH_STYLES.includes(pref.style);
  context.drawImage(image, 0, 0, UPLOAD_SIZE, UPLOAD_SIZE);
  for (const quality of UPLOAD_QUALITIES) {
    const encoded = canvas.toDataURL('image/jpeg', quality).split(',')[1];
    if (encoded.length <= UPLOAD_MAX_LENGTH) return encoded;
  }
  throw new Error('Miniature trop lourde pour Spotify.');
}

// Fait de la miniature la pochette de la playlist sur Spotify, qui attend un JPEG en texte base64 et non du JSON.
export async function sendCover(playlist, pref) {
  if (!canSendCovers || playlist.id === LIKED_ID) throw new Error('Envoi de pochette indisponible.');
  const path = `/playlists/${encodeURIComponent(playlist.id)}/images`;
  const data = await coverJpeg(playlist, pref);
  const res = await CapacitorHttp.request({
    method: 'PUT',
    url: SPOTIFY.api + path,
    data,
    headers: { Authorization: `Bearer ${await spotifyAuth.accessToken()}`, 'Content-Type': 'image/jpeg' },
  });
  // Une session ouverte avant l'ajout de cette autorisation ne peut pas envoyer d'image.
  if (res.status === 401 || res.status === 403) throw new Error('Spotify refuse l’envoi : reconnecte Spotify dans les réglages pour autoriser les pochettes.');
  if (res.status < 200 || res.status >= 300) throw new ApiError({ service: 'Spotify', path, status: res.status, detail: detailOf(res.data) });
  await Promise.all([forgetCached(path.replace('/images', '')), forgetCached('/me/playlists')]);
}

loadThumbs().catch((error) => console.warn('Miniatures choisies illisibles', error));
