import '../styles/playlists.css';
import { h, icon, toast } from '../ui.js';
import { fetchPlaylists, fetchSavedAlbums, fetchFollowedArtists, fetchRecent } from '../lib/spotify.js';
import { LIKED_ID, loadFolders, readFolders, readArchives, setCollapsed, setArchived, isArchived, onLibraryChange } from '../lib/folders.js';
import { listRow, progressive, stagger, longPress, skeletonRows, errorState, emptyState, pageHeader } from './common.js';
import { menu } from './sheet.js';
import { createMenu, folderMenu } from './menus.js';

const FILTERS = [
  { id: 'playlists', label: 'Playlists', load: fetchPlaylists },
  { id: 'albums', label: 'Albums', load: fetchSavedAlbums },
  { id: 'artists', label: 'Artistes', load: fetchFollowedArtists },
];
const SORTS = {
  recent: { label: 'Écoutés récemment' },
  added: { label: 'Ajout récent' },
  name: { label: 'Ordre alphabétique' },
  owner: { label: 'Créateur', only: 'playlists' },
};
const SORT_KEY = 'spotirust.librarySort';
const LIKED_TITLE = 'Titres likés';
const FOLDER_ICON = 24;

function subtitleOf(item) {
  if (item.kind === 'playlist') return `Playlist · ${item.owner}`;
  if (item.kind === 'album') return `Album · ${item.artists.join(', ')}`;
  return 'Artiste';
}

const countLabel = (count) => `${count} playlist${count > 1 ? 's' : ''}`;
const matches = (text, query) => text.toLowerCase().includes(query);

const byName = (a, b) => a.name.localeCompare(b.name, 'fr', { sensitivity: 'base' });

// Ordre « écoutés récemment » : ce qui a été lancé dernièrement d'abord, le reste dans l'ordre de Spotify.
async function recentOrder(items) {
  const recent = await fetchRecent().catch((error) => {
    console.warn('Écoutes récentes indisponibles', error);
    return [];
  });
  const rank = new Map();
  for (const entry of recent) {
    const albumUri = entry.track.albumId ? `spotify:album:${entry.track.albumId}` : null;
    const artistUris = (entry.track.artistIds ?? []).map((id) => `spotify:artist:${id}`);
    for (const key of [entry.context?.uri, albumUri, ...artistUris]) if (key && !rank.has(key)) rank.set(key, rank.size);
  }
  const uriOf = (item) => `spotify:${item.kind}:${item.id}`;
  return [...items].sort((a, b) => (rank.get(uriOf(a)) ?? Infinity) - (rank.get(uriOf(b)) ?? Infinity));
}

function readSort() {
  try {
    const stored = localStorage.getItem(SORT_KEY);
    return SORTS[stored] ? stored : 'recent';
  } catch {
    return 'recent';
  }
}

function filterField(label, onInput) {
  const input = h('input', { class: 'list-filter-input', type: 'search', placeholder: 'Rechercher', 'aria-label': label, autocomplete: 'off', spellcheck: false, oninput: () => onInput(input.value.trim().toLowerCase()) });
  return h('label', { class: 'list-filter' }, icon('search', 16), input);
}

const likedRow = (ctx, index) => listRow({ title: LIKED_TITLE, subtitle: 'Playlist · tes likes', liked: true, onclick: () => ctx.open({ kind: 'liked' }), onmenu: () => ctx.itemMenu({ kind: 'liked' }) }, index);

const episodesRow = (ctx, index) => listRow({ title: 'Vos épisodes', subtitle: 'Podcasts', onclick: () => ctx.open({ kind: 'episodes' }) }, index);

function itemRow(ctx, item, index, { archived = false } = {}) {
  return listRow({
    image: item.cover,
    playlist: item.kind === 'playlist' ? item : null,
    title: item.name,
    subtitle: archived ? `Archivée · ${subtitleOf(item)}` : subtitleOf(item),
    round: item.kind === 'artist',
    onclick: () => ctx.open(item),
    onmenu: () => ctx.itemMenu(item),
  }, index);
}

function headRow({ iconName, title, subtitle, onclick, onmenu = null, trailing = null }) {
  const art = h('span', { class: 'folder-art' }, icon(iconName, FOLDER_ICON));
  const main = h('button', { class: 'row-main pressable', onclick }, art, h('span', { class: 'row-text' }, h('span', { class: 'row-title' }, title), h('span', { class: 'row-sub' }, subtitle)), h('span', { class: 'folder-chevron' }, icon('chevron', 18)));
  return { art, main, node: longPress(h('div', { class: 'row folder-head' }, main, trailing), onmenu) };
}

// Un dossier se plie sur place : redessiner toute la liste ferait sauter le défilement.
function folderBlock(ctx, folder, content, index) {
  let open = !folder.collapsed;
  const { art, main, node } = headRow({
    iconName: 'folder',
    title: folder.name,
    subtitle: `Dossier · ${countLabel(content.length)}`,
    onclick: () => {
      open = !open;
      paint();
      setCollapsed(folder.id, !open).catch((error) => console.warn('État du dossier non gardé', error));
    },
    onmenu: () => folderMenu(folder),
    trailing: h('button', { class: 'icon-btn row-more', 'aria-label': `Actions pour le dossier ${folder.name}`, onclick: () => folderMenu(folder) }, icon('more', 20)),
  });
  const body = h('div', { class: 'folder-body' });
  function paint() {
    node.classList.toggle('is-open', open);
    main.setAttribute('aria-expanded', String(open));
    art.replaceChildren(icon(folder.icon ?? (open ? 'folderOpen' : 'folder'), FOLDER_ICON));
    body.hidden = !open;
    if (!open) body.replaceChildren();
    else if (content.length) body.replaceChildren(progressive(h('div', { class: 'list' }), content, (item, i) => (item.kind === 'liked' ? likedRow(ctx, i) : itemRow(ctx, item, i))));
    else body.replaceChildren(h('p', { class: 'folder-empty' }, 'Dossier vide. Appuie longuement sur une playlist, puis « Déplacer vers un dossier ».'));
  }
  paint();
  return stagger(h('div', { class: 'folder' }, node, body), index);
}

export function renderLibrary(container, ctx) {
  let seq = 0;
  let current = ctx.state.libraryFilter ?? 'playlists';
  let sort = readSort();
  let query = '';
  let items = [];
  let ready = false;
  const holder = h('div');
  const chips = FILTERS.map((f) => h('button', { class: `chip ${f.id === current ? 'is-on' : ''}`, onclick: () => select(f.id) }, f.label));
  const sortLabel = h('span', {}, SORTS[sort].label);
  const sortButton = h('button', { class: 'chip list-sort', onclick: openSort }, icon('sort', 16), sortLabel);
  const filter = filterField('Rechercher dans la bibliothèque', (value) => { query = value; if (ready) paint(); });
  const create = h('button', { class: 'icon-btn pressable', 'aria-label': 'Créer une playlist ou un dossier', onclick: () => createMenu(ctx, { onCreated: () => select('playlists', true) }) }, icon('plus', 24));

  function openSort() {
    menu('Trier par', Object.entries(SORTS)
      .filter(([, def]) => !def.only || def.only === current)
      .map(([key, def]) => ({ label: def.label, icon: 'sort', checked: sort === key, run: () => setSort(key) })));
  }

  function setSort(key, reload = true) {
    sort = key;
    sortLabel.textContent = SORTS[key].label;
    try {
      localStorage.setItem(SORT_KEY, key);
    } catch (error) {
      console.warn('Tri non gardé', error);
    }
    if (reload) select(current, true);
  }

  // Titres likés, dossiers, archives, puis les playlists non rangées.
  function playlistRows() {
    const shown = items.filter((item) => !isArchived(item.id));
    const folders = readFolders();
    const filed = new Set(folders.flatMap((folder) => folder.playlists));
    const contentOf = (folder) => {
      const inside = new Set(folder.playlists);
      return [...(inside.has(LIKED_ID) ? [{ kind: 'liked' }] : []), ...shown.filter((item) => inside.has(item.id))];
    };
    const archives = readArchives();
    return [
      ...(filed.has(LIKED_ID) ? [] : [(i) => likedRow(ctx, i)]),
      (i) => episodesRow(ctx, i),
      ...folders.map((folder) => (i) => folderBlock(ctx, folder, contentOf(folder), i)),
      ...(archives.length ? [(i) => stagger(headRow({ iconName: 'archive', title: 'Archives', subtitle: countLabel(archives.length), onclick: () => ctx.push(renderArchives) }).node, i)] : []),
      ...shown.filter((item) => !filed.has(item.id)).map((item) => (i) => itemRow(ctx, item, i)),
    ];
  }

  // Une recherche ignore les dossiers et montre aussi les playlists archivées, signalées.
  function foundRows() {
    const found = items.filter((item) => matches(`${item.name} ${subtitleOf(item)}`, query));
    const isPlaylists = current === 'playlists';
    return [
      ...(isPlaylists && matches(LIKED_TITLE, query) ? [(i) => likedRow(ctx, i)] : []),
      ...found.map((item) => (i) => itemRow(ctx, item, i, { archived: isPlaylists && isArchived(item.id) })),
    ];
  }

  function paint() {
    const rows = query ? foundRows() : current === 'playlists' ? playlistRows() : items.map((item) => (i) => itemRow(ctx, item, i));
    holder.replaceChildren(rows.length ? progressive(h('div', { class: 'list' }), rows, (row, i) => row(i)) : emptyState(query ? `Rien ne correspond à « ${query} ».` : 'Rien ici pour le moment.'));
  }

  async function select(id, force = false) {
    if (id === current && !force) return;
    current = id;
    ctx.state.libraryFilter = id;
    if (SORTS[sort].only && SORTS[sort].only !== id) setSort('recent', false);
    chips.forEach((chip, i) => chip.classList.toggle('is-on', FILTERS[i].id === id));
    create.hidden = id !== 'playlists';
    const mine = ++seq;
    ready = false;
    holder.replaceChildren(skeletonRows());
    try {
      const local = loadFolders().catch((error) => { console.error('Dossiers illisibles', error); toast('Dossiers indisponibles pour l’instant', 'error'); });
      let loaded = await FILTERS.find((f) => f.id === id).load();
      if (sort === 'recent') loaded = await recentOrder(loaded);
      else if (sort === 'name') loaded = [...loaded].sort(byName);
      else if (sort === 'owner') loaded = [...loaded].sort((a, b) => (a.owner ?? '').localeCompare(b.owner ?? '', 'fr') || byName(a, b));
      await local;
      if (mine !== seq) return;
      items = loaded;
      ready = true;
      paint();
    } catch (error) {
      if (mine === seq) holder.replaceChildren(errorState(error, () => select(id, true)));
    }
  }

  container.append(
    pageHeader('Bibliothèque', { aside: create }),
    h('div', { class: 'chips chips-page' }, chips),
    h('div', { class: 'list-tools' }, filter, sortButton),
    holder);
  select(current, true);
  const unsubscribe = onLibraryChange(() => { if (ready && current === 'playlists') paint(); });
  return () => {
    seq++;
    unsubscribe();
  };
}

// Playlists archivées : cachées de la bibliothèque de l'app, toujours présentes sur Spotify.
export function renderArchives(container, ctx) {
  let alive = true;
  let query = '';
  let byId = null;
  const holder = h('div', {}, skeletonRows());

  function row(entry, index) {
    const item = byId.get(entry.id) ?? { kind: 'playlist', id: entry.id, name: entry.name || 'Playlist', owner: '', cover: null };
    const restore = h('button', { class: 'chip row-restore', onclick: () => setArchived(item, false).then(() => toast(`« ${item.name} » revient dans la bibliothèque`), (error) => toast(error.message, 'error')) }, 'Désarchiver');
    return listRow({ image: item.cover, playlist: item, title: item.name, subtitle: item.owner ? `Playlist · ${item.owner}` : 'Playlist', onclick: () => ctx.open(item), onmenu: () => ctx.itemMenu(item), trailing: restore }, index);
  }

  function paint() {
    const archives = readArchives();
    const shown = archives.filter((entry) => matches(byId.get(entry.id)?.name ?? entry.name, query));
    if (shown.length) holder.replaceChildren(progressive(h('div', { class: 'list' }), shown, row));
    else holder.replaceChildren(archives.length ? emptyState(`Aucune archive pour « ${query} ».`, 'search') : emptyState('Aucune playlist archivée. Appuie longuement sur une playlist, puis Archiver, pour la ranger ici.', 'archive'));
  }

  function load() {
    holder.replaceChildren(skeletonRows());
    Promise.all([fetchPlaylists(), loadFolders()]).then(([playlists]) => {
      if (!alive) return;
      byId = new Map(playlists.map((playlist) => [playlist.id, playlist]));
      paint();
    }, (error) => {
      if (alive) holder.replaceChildren(errorState(error, load));
    });
  }

  container.append(
    pageHeader('Archives', { onBack: () => ctx.back() }),
    h('div', { class: 'list-tools' }, filterField('Rechercher une archive', (value) => { query = value; if (byId) paint(); })),
    holder);
  load();
  const unsubscribe = onLibraryChange(() => { if (byId) paint(); });
  return () => {
    alive = false;
    unsubscribe();
  };
}
