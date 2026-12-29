import { readJson, writeJson } from './prefs.js';

// Dossiers et archives de la bibliothèque, propres à SpotiRust : l'API Spotify n'expose pas les dossiers du compte.
// Une playlist n'est rangée que dans un seul dossier. Gardés dans Preferences : iOS peut vider le localStorage.
// Mêmes clés et même forme qu'au bureau, pour que la sauvegarde des réglages passe de l'un à l'autre.
export const FOLDERS_KEY = 'spotirust.folders';
export const ARCHIVES_KEY = 'spotirust-archives';
const MAX_FOLDERS = 40;
const MAX_FOLDER_ITEMS = 300;
const FOLDER_ID_PATTERN = /^f[0-9a-f]{12}$/;
const FOLDER_ID_BYTES = 6;
const PLAYLIST_ID_PATTERN = /^[0-9A-Za-z]{22}$/;
export const MAX_FOLDER_NAME = 80;
export const LIKED_ID = 'liked';

export const FOLDER_ICONS = [
  ['disc', 'Disque'], ['heartFilled', 'Cœur'], ['headphones', 'Casque'], ['radio', 'Radio'], ['mix', 'Mix'], ['sparkle', 'Étincelle'],
  ['moon', 'Lune'], ['podcast', 'Podcast'], ['globe', 'Monde'], ['home', 'Maison'], ['user', 'Personne'], ['chart', 'Graphique'],
  ['lyrics', 'Paroles'], ['speaker', 'Enceinte'], ['dice', 'Dé'],
];

export const isListId = (id) => id === LIKED_ID || (typeof id === 'string' && PLAYLIST_ID_PATTERN.test(id));
const isFolderIcon = (name) => FOLDER_ICONS.some(([id]) => id === name);

let folders = [];
let archives = [];
let loading = null;
const listeners = new Set();

function cleanName(name) {
  const cleaned = String(name ?? '').trim().slice(0, MAX_FOLDER_NAME);
  if (!cleaned) throw new Error('Donne un nom au dossier.');
  return cleaned;
}

export function cleanFolders(stored) {
  if (!Array.isArray(stored)) return [];
  const known = new Set();
  const placed = new Set();
  return stored
    .filter((entry) => FOLDER_ID_PATTERN.test(entry?.id ?? '') && typeof entry.name === 'string' && entry.name.trim() && Array.isArray(entry.playlists) && !known.has(entry.id) && known.add(entry.id))
    .slice(0, MAX_FOLDERS)
    .map((entry) => ({
      id: entry.id,
      name: entry.name.trim().slice(0, MAX_FOLDER_NAME),
      collapsed: entry.collapsed === true,
      icon: isFolderIcon(entry.icon) ? entry.icon : null,
      playlists: entry.playlists.filter((id) => isListId(id) && !placed.has(id) && placed.add(id)).slice(0, MAX_FOLDER_ITEMS),
    }));
}

export function cleanArchives(stored) {
  if (!Array.isArray(stored)) return [];
  const known = new Set();
  return stored
    .filter((entry) => PLAYLIST_ID_PATTERN.test(entry?.id ?? '') && !known.has(entry.id) && known.add(entry.id))
    .map((entry) => ({ id: entry.id, name: typeof entry.name === 'string' ? entry.name : '', at: Number(entry.at) || 0 }));
}

// Rien ne s'écrit avant une lecture réussie : une lecture ratée prise pour une liste vide effacerait les dossiers.
export function loadFolders() {
  loading ??= Promise.all([readJson(FOLDERS_KEY, []), readJson(ARCHIVES_KEY, [])]).then(([storedFolders, storedArchives]) => {
    folders = cleanFolders(storedFolders);
    archives = cleanArchives(storedArchives);
  }).catch((error) => {
    loading = null;
    throw error;
  });
  return loading;
}

export function onLibraryChange(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const emit = () => { for (const listener of listeners) listener(); };

export const readFolders = () => folders;
export const readArchives = () => archives;
export const folderOf = (itemId) => folders.find((folder) => folder.playlists.includes(itemId)) ?? null;
export const isArchived = (id) => archives.some((entry) => entry.id === id);

async function changeFolders(change, { silent = false } = {}) {
  await loadFolders();
  const result = change();
  writeJson(FOLDERS_KEY, folders);
  if (!silent) emit();
  return result;
}

function requireFolder(id) {
  const folder = folders.find((entry) => entry.id === id);
  if (!folder) throw new Error('Dossier introuvable.');
  return folder;
}

function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(FOLDER_ID_BYTES));
  return `f${[...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

export const createFolder = (name) => changeFolders(() => {
  if (folders.length >= MAX_FOLDERS) throw new Error(`Limite de ${MAX_FOLDERS} dossiers atteinte.`);
  const folder = { id: newId(), name: cleanName(name), collapsed: false, icon: null, playlists: [] };
  folders = [...folders, folder];
  return folder;
});

export const renameFolder = (id, name) => changeFolders(() => { requireFolder(id).name = cleanName(name); });

export const setFolderIcon = (id, name) => changeFolders(() => { requireFolder(id).icon = isFolderIcon(name) ? name : null; });

// Sans signal : la bibliothèque plie le dossier sur place, sans se redessiner.
export const setCollapsed = (id, collapsed) => changeFolders(() => { requireFolder(id).collapsed = collapsed; }, { silent: true });

// Seul le dossier disparaît : ses playlists reviennent dans la liste.
export const deleteFolder = (id) => changeFolders(() => { folders = folders.filter((folder) => folder.id !== id); });

// « folderId » à null sort la playlist de son dossier.
export const moveToFolder = (itemId, folderId) => changeFolders(() => {
  if (!isListId(itemId)) throw new Error('Playlist non reconnue.');
  const target = folderId === null ? null : requireFolder(folderId);
  if (target?.playlists.includes(itemId)) return;
  if (target && target.playlists.length >= MAX_FOLDER_ITEMS) throw new Error('Ce dossier est plein.');
  for (const folder of folders) folder.playlists = folder.playlists.filter((id) => id !== itemId);
  if (!target) return;
  target.playlists.push(itemId);
  target.collapsed = false;
});

// Archives : playlists cachées de la bibliothèque de l'app, jamais supprimées ni retirées de Spotify.
export async function setArchived(playlist, archived) {
  if (!PLAYLIST_ID_PATTERN.test(playlist?.id ?? '')) throw new Error('Playlist non reconnue.');
  await loadFolders();
  const rest = archives.filter((entry) => entry.id !== playlist.id);
  archives = archived ? [{ id: playlist.id, name: playlist.name ?? '', at: Date.now() }, ...rest] : rest;
  writeJson(ARCHIVES_KEY, archives);
  emit();
}
