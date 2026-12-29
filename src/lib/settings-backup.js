import { Preferences } from '@capacitor/preferences';
import { cleanFolders, cleanArchives, FOLDERS_KEY, ARCHIVES_KEY } from './folders.js';
import { cleanThumbs, THUMBS_KEY } from './thumbs.js';
import { MIX_KEY, isMixFade } from './mix.js';
import { STATE_KEY as PLUGINS_KEY } from './plugins.js';

// Sauvegarde des réglages, au même format que SpotiRust bureau. Seules les clés de cette liste sortent ou entrent :
// ni jeton, ni compte, ni historique, ni correspondance de titres, ni position d'écoute.
const FORMAT = 'spotirust-settings';
const VERSION = 1;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_VALUE = 512 * 1024;
const FILE_NAME = 'Réglages SpotiRust.json';
export const FX_KEY = 'fx.settings.v2';
export const CROSSFADE_KEY = 'crossfade';

const NAME_MAX = 32;
const LISTS_MAX = 64;
const FX_FIELDS_MAX = 80;
const GAINS_MAX = 32;
const EXCLUDED_MAX = 5000;
const TEXT_MAX = 300;
const HEX = /^#[0-9a-f]{6}$/i;
const WORD = /^[\w.-]{1,40}$/;
const TRACK_URI = /^spotify:(track|episode):[0-9A-Za-z]{1,40}$/;

const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isBool = (value) => typeof value === 'boolean';
const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const isWord = (value) => typeof value === 'string' && WORD.test(value);
const isGains = (value) => Array.isArray(value) && value.length <= GAINS_MAX && value.every(isNumber);
const isCurve = (value) => Array.isArray(value) && value.length <= GAINS_MAX && value.every((point) => isGains(point) && point.length === 2);

// Garde les champs connus et valides ; null si aucun ne l'est.
function pick(raw, fields) {
  if (!isRecord(raw)) return null;
  const kept = Object.entries(fields).filter(([name, valid]) => Object.hasOwn(raw, name) && valid(raw[name])).map(([name]) => [name, raw[name]]);
  return kept.length ? Object.fromEntries(kept) : null;
}

const simple = (value) => isNumber(value) || isBool(value) || isWord(value);
const effects = (raw) => Object.fromEntries(Object.entries(raw).filter(([name, value]) => isWord(name) && simple(value)).slice(0, FX_FIELDS_MAX));

// Les noms d'effets changent d'une version à l'autre : la forme est vérifiée ici, les bornes par fx.js au démarrage.
function cleanFx(raw) {
  if (!isRecord(raw)) return null;
  const kept = effects(raw);
  if (isRecord(raw.gains)) kept.gains = Object.fromEntries(Object.entries(raw.gains).filter(([count, gains]) => /^\d{1,2}$/.test(count) && isGains(gains)));
  return Object.keys(kept).length ? kept : null;
}

function cleanNamed(raw, extra) {
  if (!Array.isArray(raw)) return null;
  return raw
    .filter((entry) => isRecord(entry) && isWord(entry.id) && typeof entry.name === 'string' && entry.name.trim())
    .slice(0, LISTS_MAX)
    .map((entry) => ({ id: entry.id, name: entry.name.slice(0, NAME_MAX), ...extra(entry) }));
}

function cleanExcluded(raw) {
  if (!isRecord(raw)) return null;
  const text = (value) => (typeof value === 'string' ? value.slice(0, TEXT_MAX) : '');
  return Object.fromEntries(Object.entries(raw)
    .filter(([uri, entry]) => TRACK_URI.test(uri) && isRecord(entry))
    .slice(0, EXCLUDED_MAX)
    .map(([uri, entry]) => [uri, { artist: text(entry.artist), title: text(entry.title), at: isNumber(entry.at) ? entry.at : 0 }]));
}

const PARAMS_MAX = 64;
function cleanPlugins(raw) {
  if (!isRecord(raw)) return null;
  const ids = (list) => (Array.isArray(list) ? list.filter(isWord).slice(0, LISTS_MAX) : []);
  const values = isRecord(raw.values) ? Object.entries(raw.values).filter(([id, params]) => isWord(id) && isRecord(params)).slice(0, LISTS_MAX) : [];
  return {
    enabled: ids(raw.enabled), order: ids(raw.order),
    values: Object.fromEntries(values.map(([id, params]) => [id, Object.fromEntries(Object.entries(params).filter(([name, value]) => name.length <= NAME_MAX * 2 && isNumber(value)).slice(0, PARAMS_MAX))])),
  };
}

function cleanOutputs(raw) {
  if (!isRecord(raw) || !isRecord(raw.curves)) return null;
  const curves = Object.entries(raw.curves).filter(([uid, entry]) => uid.length <= TEXT_MAX && isRecord(entry) && typeof entry.name === 'string' && isCurve(entry.curve));
  return { enabled: raw.enabled === true, curves: Object.fromEntries(curves.slice(0, LISTS_MAX).map(([uid, entry]) => [uid, { name: entry.name.slice(0, TEXT_MAX), curve: entry.curve }])) };
}

const json = (clean) => (text) => {
  const value = clean(JSON.parse(text));
  return value === null ? null : JSON.stringify(value);
};
const plainText = (pattern) => (text) => (pattern.test(text) ? text : null);

// store : « prefs » pour Preferences (natif), « local » pour localStorage.
const KEYS = {
  [FX_KEY]: { store: 'prefs', label: 'effets et égaliseur', clean: json(cleanFx) },
  [CROSSFADE_KEY]: { store: 'prefs', label: 'fondu enchaîné', clean: json((raw) => pick(raw, { on: isBool, length: isNumber })) },
  [MIX_KEY]: { store: 'prefs', label: 'Mix', clean: json((raw) => pick(raw, { on: isBool, fade: isMixFade })) },
  [FOLDERS_KEY]: { store: 'prefs', label: 'dossiers', clean: json(cleanFolders) },
  [ARCHIVES_KEY]: { store: 'prefs', label: 'archives', clean: json(cleanArchives) },
  [THUMBS_KEY]: { store: 'prefs', label: 'miniatures', clean: json(cleanThumbs) },
  [PLUGINS_KEY]: { store: 'local', label: 'réglages des plugins', clean: json(cleanPlugins) },
  'spotirust.theme': { store: 'prefs', label: 'couleurs', clean: json((raw) => pick(raw, { accent: (v) => HEX.test(v), base: isWord, baseColor: (v) => v === null || HEX.test(v), fromCover: isBool })) },
  'spotirust.stage': { store: 'prefs', label: 'lecteur', clean: json((raw) => pick(raw, { backdrop: isWord, dim: isNumber, textSize: isWord })) },
  'recommend.excluded': { store: 'prefs', label: 'titres exclus', clean: json(cleanExcluded) },
  'shuffle.smart': { store: 'prefs', label: 'aléatoire intelligent', clean: json((raw) => (isBool(raw) ? raw : null)) },
  'rewind.period': { store: 'prefs', label: 'Rewind Machine', clean: json((raw) => (isRecord(raw) && Number.isInteger(raw.year) && raw.year >= 2000 && raw.year <= 2100 && Number.isInteger(raw.month) && raw.month >= 0 && raw.month <= 11 ? { year: raw.year, month: raw.month } : null)) },
  'spotirust.mixes': { store: 'local', label: 'mix enregistrés', clean: json((raw) => cleanNamed(raw, (mix) => ({ values: isRecord(mix.values) ? effects(mix.values) : {}, ...(isCurve(mix.eq) ? { eq: mix.eq } : {}) }))) },
  'spotirust.eq-presets': { store: 'local', label: 'courbes', clean: json((raw) => cleanNamed(raw, (preset) => ({ curve: isCurve(preset.curve) ? preset.curve : [] }))) },
  'spotirust.output-eq': { store: 'local', label: 'égaliseur par sortie audio', clean: json(cleanOutputs) },
  'spotirust.haptics': { store: 'local', label: 'haptique', clean: json((raw) => pick(raw, { enabled: isBool, sliders: isBool, strength: isWord, music: isBool, musicDetail: isWord, musicDelay: isNumber })) },
  'spotirust.librarySort': { store: 'local', label: 'tri de la bibliothèque', clean: plainText(/^[a-z]{1,20}$/) },
  'spotirust.hdCovers': { store: 'local', label: 'pochettes', clean: plainText(/^[01]$/) },
};

const STORES = {
  prefs: { read: async (key) => (await Preferences.get({ key })).value, write: (key, value) => Preferences.set({ key, value }) },
  local: { read: async (key) => localStorage.getItem(key), write: async (key, value) => localStorage.setItem(key, value) },
};

function cleanValue(key, text) {
  if (typeof text !== 'string' || text.length > MAX_VALUE) return null;
  try {
    return KEYS[key].clean(text);
  } catch (error) {
    console.warn(`Réglage ${key} illisible, ignoré`, error);
    return null;
  }
}

export async function buildBackup() {
  const values = {};
  for (const [key, { store }] of Object.entries(KEYS)) {
    const value = cleanValue(key, await STORES[store].read(key));
    if (value !== null) values[key] = value;
  }
  return { content: JSON.stringify({ format: FORMAT, version: VERSION, savedAt: new Date().toISOString(), values }, null, 2), count: Object.keys(values).length };
}

// Le fichier peut venir de n'importe où : seules les clés connues, à la bonne forme, sont reprises.
export function parseBackup(text) {
  const wrong = () => new Error('Ce fichier n’est pas une sauvegarde SpotiRust.');
  if (typeof text !== 'string' || text.length > MAX_BYTES) throw new Error('Fichier trop lourd pour une sauvegarde de réglages.');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw wrong();
  }
  if (parsed?.format !== FORMAT || !isRecord(parsed.values)) throw wrong();
  if (!Number.isInteger(parsed.version) || parsed.version < 1) throw wrong();
  if (parsed.version > VERSION) throw new Error('Sauvegarde faite par une version plus récente de SpotiRust.');
  const values = {};
  for (const key of Object.keys(KEYS)) {
    const value = Object.hasOwn(parsed.values, key) ? cleanValue(key, parsed.values[key]) : null;
    if (value !== null) values[key] = value;
  }
  if (!Object.keys(values).length) throw new Error('Aucun réglage reconnu dans cette sauvegarde.');
  const savedAt = new Date(parsed.savedAt);
  return { values, labels: Object.keys(values).map((key) => KEYS[key].label), savedAt: Number.isNaN(savedAt.getTime()) ? null : savedAt };
}

export async function applyBackup(values) {
  for (const [key, value] of Object.entries(values)) await STORES[KEYS[key].store].write(key, value);
}

// Partage du système si possible, sinon téléchargement ; la WebView Android ne sait faire ni l'un ni l'autre : presse-papiers.
export async function exportSettings({ native = false } = {}) {
  const { content, count } = await buildBackup();
  const file = new File([content], FILE_NAME, { type: 'application/json' });
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: 'Réglages SpotiRust' });
      return { count, how: 'share' };
    } catch (error) {
      if (error.name === 'AbortError') return { count, how: 'cancelled' };
      throw error;
    }
  }
  if (native) {
    await navigator.clipboard.writeText(content);
    return { count, how: 'copy' };
  }
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = FILE_NAME;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
  return { count, how: 'download' };
}

// Texte du fichier choisi, ou null si rien n'est choisi.
export function chooseBackup() {
  return new Promise((resolve, reject) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json,text/plain';
    input.hidden = true;
    input.addEventListener('change', () => {
      const file = input.files?.[0];
      input.remove();
      if (!file) return resolve(null);
      if (file.size > MAX_BYTES) return reject(new Error('Fichier trop lourd pour une sauvegarde de réglages.'));
      file.text().then(resolve, reject);
    });
    input.addEventListener('cancel', () => {
      input.remove();
      resolve(null);
    });
    document.body.append(input);
    input.click();
  });
}
