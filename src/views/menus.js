import { h, toast } from '../ui.js';
import { fetchMe, fetchPlaylists, createPlaylist, updatePlaylist, isEditable, fetchPlaylistTracks, fetchLikedTracks, fetchAlbum, fetchArtist } from '../lib/spotify.js';
import { radioFor } from '../lib/recommend.js';
import { isExcluded, setExcluded } from '../lib/excluded.js';
import { SLEEP_MINUTES, durationLabel, sleepActive, remainingLabel, startSleep, stopSleep } from '../lib/sleep-timer.js';
import { addTracks, removeTracks, readVersions, restoreVersion, versionLabel, playlistCsv, tracksInText, importTracks, describePlaylist, unavailableTracks, playableVersion, replaceTrack } from '../lib/playlist-tools.js';
import { shuffled } from '../lib/prefs.js';
import { isEpisode } from '../lib/podcasts.js';
import { loadSmart, smartOf, FORGOTTEN_NAME } from '../lib/smart.js';
import { LIKED_ID, FOLDER_ICONS, MAX_FOLDER_NAME, loadFolders, readFolders, folderOf, createFolder, renameFolder, setFolderIcon, deleteFolder, moveToFolder, isArchived, setArchived } from '../lib/folders.js';
import { menu, promptSheet, confirmSheet, openSheet } from './sheet.js';
import { renderRadio } from './pages.js';
import { openVersionPicker } from './versions.js';
import { createSmart, refreshSmart, editSmart, stopSmart } from './smart-rules.js';
import { openThumbPicker } from './thumb-picker.js';

// Menus contextuels du bureau (actions.js), posés en feuilles : titre, playlist, album, artiste, titres likés.
const OPEN_URL = 'https://open.spotify.com';
const NEW_PLAYLIST = 'Nouvelle playlist';
const NEW_FOLDER = 'Nouveau dossier';
const IMPORT_MAX_BYTES = 5 * 1024 * 1024;

const report = (error) => {
  console.error(error);
  toast(error.message, 'error');
};

// Menus longs regroupés en sections titrées ; une section sans entrée disparaît avec son titre.
function grouped(...sections) {
  return sections.filter(Boolean).flatMap(([heading, ...items]) => {
    const kept = items.filter(Boolean);
    return kept.length ? [{ heading }, ...kept] : [];
  });
}

export function wrongTrackItem(player, track) {
  return { icon: 'refresh', label: 'Ce n’est pas le bon titre', run: () => openVersionPicker(player, track) };
}

export function copyText(text, done) {
  navigator.clipboard.writeText(text).then(() => toast(done), () => toast('Copie refusée par le système', 'error'));
}

function shareItem(kind, id) {
  return {
    label: 'Partager',
    icon: 'share',
    disabled: !id,
    children: [
      { label: 'Copier le lien', icon: 'link', run: () => copyText(`${OPEN_URL}/${kind}/${id}`, 'Lien copié') },
      { label: 'Copier l’URI Spotify', icon: 'copy', run: () => copyText(`spotify:${kind}:${id}`, 'URI Spotify copié') },
    ],
  };
}

export function sleepItem() {
  const active = sleepActive();
  return {
    label: active ? `Minuteur de sommeil (${remainingLabel()})` : 'Minuteur de sommeil',
    icon: 'moon',
    children: () => [
      ...(active ? [{ label: 'Désactiver le minuteur', icon: 'close', run: () => { stopSleep(); toast('Minuteur désactivé'); } }] : []),
      ...SLEEP_MINUTES.map((minutes) => ({ label: durationLabel(minutes), icon: 'clock', run: () => toast(startSleep({ minutes })) })),
      { label: 'Fin du titre', icon: 'music', run: () => toast(startSleep({ trackEnd: true })) },
    ],
  };
}

export function openSleepMenu() {
  const item = sleepItem();
  menu(item.label, item.children());
}

async function editablePlaylists(ctx, exceptId) {
  const [me, playlists] = await Promise.all([ctx.state.me ?? fetchMe(), fetchPlaylists()]);
  ctx.state.me = me;
  return playlists.filter((playlist) => playlist.id !== exceptId && isEditable(playlist, me));
}

export async function createWith(ctx, uris = []) {
  const values = await promptSheet({
    title: NEW_PLAYLIST,
    fields: [{ name: 'name', label: 'Nom', required: true, maxLength: 100, value: '' }, { name: 'description', label: 'Description (facultative)', maxLength: 300, multiline: true }],
    confirmLabel: 'Créer',
  });
  if (!values) return null;
  try {
    const playlist = await createPlaylist({ name: values.name, description: values.description });
    if (uris.length) await addTracks(playlist, uris);
    toast(uris.length ? `Playlist « ${playlist.name} » créée avec ${uris.length} titre${uris.length > 1 ? 's' : ''}` : `Playlist « ${playlist.name} » créée`);
    return playlist;
  } catch (error) {
    report(error);
    return null;
  }
}

async function addTo(playlist, uris) {
  try {
    await addTracks(playlist, uris);
    toast(uris.length > 1 ? `${uris.length} titres ajoutés à « ${playlist.name} »` : `Ajouté à « ${playlist.name} »`);
  } catch (error) {
    report(error);
  }
}

// Sous-menu d'ajout : « Nouvelle playlist » en tête, puis les playlists modifiables.
function addItem(ctx, label, getUris, exceptId = null) {
  return {
    label,
    icon: 'playlistAdd',
    children: async () => {
      let targets;
      try {
        targets = await editablePlaylists(ctx, exceptId);
      } catch (error) {
        return [{ label: 'Playlists indisponibles pour l’instant', icon: 'alert', disabled: true }];
      }
      const run = (action) => () => Promise.resolve(getUris()).then(action, report);
      return [
        { label: NEW_PLAYLIST, icon: 'plus', run: run((uris) => createWith(ctx, uris)) },
        ...(targets.length
          ? targets.map((playlist) => ({ label: playlist.name, thumb: playlist.cover, run: run((uris) => addTo(playlist, uris)) }))
          : [{ label: 'Aucune playlist modifiable', icon: 'info', disabled: true }]),
      ];
    },
  };
}

function artistItem(ctx, track) {
  const artists = track.artists.map((name, index) => ({ name, id: track.artistIds?.[index] })).filter((artist) => artist.id);
  const open = (artist) => () => ctx.open({ kind: 'artist', id: artist.id });
  if (artists.length > 1) return { label: 'Aller à l’artiste', icon: 'user', children: artists.map((artist) => ({ label: artist.name, icon: 'user', run: open(artist) })) };
  return { label: 'Aller à l’artiste', icon: 'user', disabled: !artists.length, run: artists[0] && open(artists[0]) };
}

export async function startRadio(ctx, track) {
  toast(`Radio de ${track.name} en préparation`);
  try {
    const radio = await radioFor(track);
    await ctx.play(radio.tracks, 0, `Radio · ${track.name}`);
    ctx.push(renderRadio);
  } catch (error) {
    report(error);
  }
}

function excludeItem(track) {
  const excluded = isExcluded(track.uri);
  return {
    label: excluded ? 'Remettre dans mes recommandations' : 'Exclure de mes recommandations',
    icon: 'eyeOff',
    run: async () => {
      const heard = await setExcluded(track, !excluded);
      toast(excluded ? 'Titre remis dans tes recommandations' : `Titre exclu de tes recommandations${heard ? ', ListenBrainz prévenu' : ''}`);
    },
  };
}

// `context` : la playlist ouverte quand elle est modifiable, { playlist, onRemoved }.
export function trackMenu(ctx, track, context = null) {
  const liked = ctx.isLiked(track);
  const episode = isEpisode(track);
  menu(`${track.name} · ${track.artists.join(', ')}`, grouped(
    ['Lecture',
      { icon: 'playNext', label: 'Lire ensuite', run: () => { ctx.player.playNext(track); toast('Lu juste après'); } },
      { icon: 'queue', label: 'Ajouter à la file d’attente', run: () => { ctx.player.addToQueue(track); toast('Ajouté à la file'); } },
      episode ? null : { icon: 'radio', label: 'Lancer la radio', run: () => startRadio(ctx, track) }],
    ['Bibliothèque',
      episode ? null : { icon: liked ? 'checkCircle' : 'plusCircle', label: liked ? 'Retirer des Titres likés' : 'Enregistrer dans Titres likés', run: () => ctx.toggleLike(track) },
      addItem(ctx, 'Ajouter à une playlist', () => [track.uri], context?.playlist?.id),
      context ? { icon: 'trash', label: 'Retirer de cette playlist', run: () => removeTracks(context.playlist, [track.uri]).then(() => { toast(`Retiré de « ${context.playlist.name} »`); context.onRemoved?.(); }, report) } : null],
    episode ? null : ['Aller à',
      artistItem(ctx, track),
      { icon: 'disc', label: 'Aller à l’album', disabled: !track.albumId, run: () => ctx.open({ kind: 'album', id: track.albumId }) }],
    ['Plus',
      episode ? null : wrongTrackItem(ctx.player, track),
      episode ? null : excludeItem(track),
      shareItem(episode ? 'episode' : 'track', track.id),
      sleepItem()],
  ));
}

async function exportCsv(playlist) {
  try {
    const { content, count } = await playlistCsv(playlist);
    const file = new File([content], `${playlist.name || 'Playlist'}.csv`, { type: 'text/csv' });
    if (navigator.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file], title: playlist.name });
      return;
    }
    await navigator.clipboard.writeText(content);
    toast(`${count} titres copiés en CSV dans le presse-papiers`);
  } catch (error) {
    if (error.name !== 'AbortError') report(error);
  }
}

function chooseFile(target) {
  const input = h('input', { type: 'file', accept: '.csv,.txt,text/csv,text/plain', hidden: true });
  input.addEventListener('change', async () => {
    const file = input.files?.[0];
    input.remove();
    if (!file) return;
    if (file.size > IMPORT_MAX_BYTES) return toast('Fichier trop gros (5 Mo au plus)', 'error');
    target.value = await file.text();
  });
  document.body.append(input);
  input.click();
}

async function importInto(playlist, reload) {
  const pick = h('button', { class: 'chip sheet-file', type: 'button', onclick: (event) => chooseFile(event.currentTarget.closest('form').querySelector('textarea')) }, 'Choisir un fichier…');
  const values = await promptSheet({
    title: 'Importer dans la playlist',
    message: 'Colle des liens ou des URI Spotify, ou le contenu d’un export CSV. Les titres déjà présents sont ignorés.',
    fields: [{ name: 'text', label: 'Titres', multiline: true, required: true, maxLength: IMPORT_MAX_BYTES }],
    extra: pick,
    confirmLabel: 'Importer',
  });
  if (!values) return;
  const uris = tracksInText(values.text);
  if (!uris.length) return toast('Aucun titre Spotify trouvé dans ce texte', 'error');
  try {
    const { added, skipped } = await importTracks(playlist, uris);
    toast(added ? `${added} titre${added > 1 ? 's' : ''} ajouté${added > 1 ? 's' : ''}${skipped ? `, ${skipped} déjà présent${skipped > 1 ? 's' : ''}` : ''}` : 'Tous ces titres sont déjà dans la playlist');
    reload?.();
  } catch (error) {
    report(error);
  }
}

async function editDetails(playlist, reload) {
  const values = await promptSheet({
    title: 'Modifier les détails',
    fields: [{ name: 'name', label: 'Nom', required: true, maxLength: 100, value: playlist.name }, { name: 'description', label: 'Description', multiline: true, maxLength: 300, value: playlist.description }],
    confirmLabel: 'Enregistrer',
  });
  if (!values) return;
  try {
    await updatePlaylist(playlist.id, { name: values.name, description: values.description });
    toast('Playlist mise à jour');
    reload?.();
  } catch (error) {
    report(error);
  }
}

async function writeDescription(playlist, reload) {
  toast('Description en préparation');
  try {
    const text = await describePlaylist(playlist);
    if (!text) return toast('Playlist vide : rien à décrire', 'error');
    if (!(await confirmSheet({ title: 'Écrire la description', message: text, confirmLabel: 'Écrire sur Spotify' }))) return;
    await updatePlaylist(playlist.id, { description: text });
    toast('Description écrite');
    reload?.();
  } catch (error) {
    report(error);
  }
}

async function repairPlaylist(playlist, reload) {
  const list = h('div', { class: 'sheet-list' }, h('p', { class: 'sheet-message' }, 'Recherche des titres indisponibles…'));
  openSheet('Titres indisponibles', list);
  let entries;
  try {
    entries = await unavailableTracks(playlist);
  } catch (error) {
    list.replaceChildren(h('p', { class: 'sheet-error' }, error.message));
    return;
  }
  if (!entries.length) {
    list.replaceChildren(h('p', { class: 'sheet-message' }, 'Tous les titres sont disponibles dans ton pays.'));
    return;
  }
  list.replaceChildren(h('p', { class: 'sheet-message' }, `${entries.length} titre${entries.length > 1 ? 's' : ''} grisé${entries.length > 1 ? 's' : ''} dans ton pays. Une version jouable peut le remplacer à la même place.`),
    ...entries.map((entry) => {
      const button = h('button', { class: 'chip', type: 'button' }, 'Remplacer');
      button.addEventListener('click', async () => {
        button.disabled = true;
        button.textContent = 'Recherche…';
        try {
          const replacement = await playableVersion(entry.track);
          if (!replacement) {
            button.textContent = 'Aucune version';
            return;
          }
          await replaceTrack(playlist, entry, replacement);
          button.textContent = 'Remplacé';
          reload?.();
        } catch (error) {
          button.disabled = false;
          button.textContent = 'Remplacer';
          report(error);
        }
      });
      return h('div', { class: 'sheet-row' }, h('span', { class: 'sheet-row-text' }, h('span', { class: 'sheet-row-title' }, entry.track.name), h('span', { class: 'sheet-row-sub' }, entry.track.artists.join(', '))), button);
    }));
}

function versionsItem(playlist, reload) {
  return {
    label: 'Restaurer une version',
    icon: 'reset',
    children: async () => {
      const versions = await readVersions(playlist.id);
      if (!versions.length) return [{ label: 'Aucune version gardée pour l’instant', icon: 'info', disabled: true }];
      return [
        { heading: 'Gardées avant chaque modification' },
        ...versions.map((version) => ({ label: versionLabel(version), icon: 'reset', run: async () => {
          if (!(await confirmSheet({ title: 'Restaurer cette version ?', message: `La playlist reprendra les ${version.uris.length} titres du ${versionLabel(version).split(' · ')[0]}. L’état actuel est gardé comme version.`, confirmLabel: 'Restaurer' }))) return;
          try {
            await restoreVersion(playlist, version);
            toast('Version restaurée');
            reload?.();
          } catch (error) {
            report(error);
          }
        } })),
      ];
    },
  };
}

async function askFolderName(title, confirmLabel, name) {
  const values = await promptSheet({ title, fields: [{ name: 'name', label: 'Nom du dossier', value: name, required: true, maxLength: MAX_FOLDER_NAME }], confirmLabel });
  return values?.name ?? null;
}

async function newFolder(itemId = null) {
  const name = await askFolderName(NEW_FOLDER, 'Créer', NEW_FOLDER);
  if (!name) return;
  try {
    const folder = await createFolder(name);
    if (itemId) await moveToFolder(itemId, folder.id);
    toast(itemId ? `Rangée dans « ${folder.name} »` : 'Dossier créé');
  } catch (error) {
    report(error);
  }
}

const moveTo = (itemId, folder) => moveToFolder(itemId, folder?.id ?? null).then(() => toast(folder ? `Rangée dans « ${folder.name} »` : 'Sortie du dossier'), report);

function folderItem(itemId) {
  return {
    label: 'Déplacer vers un dossier',
    icon: 'folder',
    children: () => {
      const current = folderOf(itemId);
      return [
        ...readFolders().map((folder) => ({ label: folder.name, icon: folder.icon ?? 'folder', checked: folder === current, run: () => moveTo(itemId, folder) })),
        ...(current ? [{ label: 'Retirer du dossier', icon: 'close', run: () => moveTo(itemId, null) }] : []),
        { label: `${NEW_FOLDER}…`, icon: 'plus', run: () => newFolder(itemId) },
      ];
    },
  };
}

function archiveItem(playlist) {
  const archived = isArchived(playlist.id);
  return {
    label: archived ? 'Désarchiver' : 'Archiver',
    icon: 'archive',
    run: () => setArchived(playlist, !archived).then(() => toast(archived ? `« ${playlist.name} » revient dans la bibliothèque` : `« ${playlist.name} » archivée : elle reste dans Archives`), report),
  };
}

export function folderMenu(folder) {
  const chooseIcon = (name) => () => setFolderIcon(folder.id, name).catch(report);
  menu(folder.name, [
    { label: 'Renommer', icon: 'edit', run: async () => {
      const name = await askFolderName('Renommer le dossier', 'Renommer', folder.name);
      if (name) await renameFolder(folder.id, name).catch(report);
    } },
    { label: 'Changer l’icône', icon: folder.icon ?? 'folder', children: [
      { label: 'Dossier', icon: 'folder', checked: !folder.icon, run: chooseIcon(null) },
      ...FOLDER_ICONS.map(([name, label]) => ({ label, icon: name, checked: folder.icon === name, run: chooseIcon(name) })),
    ] },
    { label: 'Supprimer le dossier', icon: 'trash', run: async () => {
      const confirmed = await confirmSheet({ title: 'Supprimer ce dossier ?', message: `« ${folder.name} » disparaît, ses playlists restent dans ta bibliothèque.`, confirmLabel: 'Supprimer le dossier' });
      if (confirmed) await deleteFolder(folder.id).then(() => toast('Dossier supprimé, ses playlists restent dans la liste'), report);
    } },
  ]);
}

// Le « + » de la bibliothèque ; `onCreated` recharge la liste quand une playlist vient de naître.
export function createMenu(ctx, { onCreated } = {}) {
  menu('Créer', [
    { label: NEW_PLAYLIST, icon: 'playlistAdd', run: async () => { if (await createWith(ctx)) onCreated?.(); } },
    { label: 'Playlist intelligente', icon: 'sparkle', run: () => createSmart(ctx, { onCreated }) },
    { label: FORGOTTEN_NAME, icon: 'reset', run: () => createSmart(ctx, { forgotten: true, onCreated }) },
    { label: NEW_FOLDER, icon: 'folder', run: () => newFolder() },
  ]);
}

// Dossiers et archives ne rangent que la bibliothèque. Dans le doute (hors ligne), l'entrée reste proposée.
async function inLibrary(ctx, id) {
  if (ctx.state.playlists?.some((playlist) => playlist.id === id)) return true;
  try {
    return (await fetchPlaylists()).some((playlist) => playlist.id === id);
  } catch (error) {
    console.warn('Bibliothèque indisponible pour ce menu', error);
    return true;
  }
}

const localReady = () => Promise.all([loadFolders(), loadSmart()]).catch(report);

const playAll = (ctx, tracks, source, shuffle) => ctx.play(shuffle ? shuffled(tracks) : tracks, 0, source);

export async function playlistMenu(ctx, playlist, tracks, { reload } = {}) {
  const source = `Playlist · ${playlist.name}`;
  const [me, filed] = await Promise.all([ctx.state.me ?? fetchMe().catch(() => null), inLibrary(ctx, playlist.id), localReady()]);
  const own = Boolean(me && playlist.ownerId === me.id);
  const editable = isEditable(playlist, me);
  menu(playlist.name, grouped(
    ['Lecture',
      { label: 'Lire', icon: 'play', disabled: !tracks.length, run: () => playAll(ctx, tracks, source, false) },
      { label: 'Lecture aléatoire', icon: 'shuffle', disabled: !tracks.length, run: () => playAll(ctx, tracks, source, true) },
      { label: 'Ajouter à la file d’attente', icon: 'queue', disabled: !tracks.length, run: () => { tracks.forEach((track) => ctx.player.addToQueue(track)); toast(`${tracks.length} titres ajoutés à la file`); } }],
    ['Playlist intelligente',
      ...(smartOf(playlist.id) ? [
        { label: 'Mettre à jour maintenant', icon: 'refresh', run: () => refreshSmart(playlist) },
        { label: 'Modifier les règles', icon: 'sliders', run: () => editSmart(playlist) },
        { label: 'Ne plus mettre à jour', icon: 'close', run: () => stopSmart(playlist) },
      ] : [])],
    ['Bibliothèque',
      filed ? folderItem(playlist.id) : null,
      filed || isArchived(playlist.id) ? archiveItem(playlist) : null,
      addItem(ctx, 'Ajouter à une autre playlist', () => tracks.map((track) => track.uri), playlist.id),
      {
        label: 'Sauvegarde',
        icon: 'download',
        children: [
          { label: 'Exporter en CSV', icon: 'download', run: () => exportCsv(playlist) },
          ...(editable ? [{ label: 'Importer des titres…', icon: 'plus', run: () => importInto(playlist, reload) }, versionsItem(playlist, reload)] : []),
        ],
      }],
    ['Modifier',
      { label: 'Changer la miniature…', icon: 'image', run: () => openThumbPicker(playlist, { own }) },
      own ? { label: 'Modifier les détails', icon: 'edit', run: () => editDetails(playlist, reload) } : null,
      own ? { label: 'Écrire la description', icon: 'sparkle', run: () => writeDescription(playlist, reload) } : null,
      own ? { label: 'Titres indisponibles…', icon: 'refresh', run: () => repairPlaylist(playlist, reload) } : null,
      own && !playlist.collaborative ? (playlist.public === false
        ? { label: 'Rendre publique', icon: 'globe', run: () => updatePlaylist(playlist.id, { public: true }).then(() => { toast('Playlist publique'); reload?.(); }, report) }
        : { label: 'Rendre privée', icon: 'lock', run: () => updatePlaylist(playlist.id, { public: false }).then(() => { toast('Playlist privée'); reload?.(); }, report) }) : null],
    ['Plus',
      shareItem('playlist', playlist.id),
      sleepItem()],
  ));
}

export async function likedMenu(ctx, tracks, { reload } = {}) {
  await localReady();
  menu('Titres likés', grouped(
    ['Lecture',
      { label: 'Lire', icon: 'play', disabled: !tracks.length, run: () => playAll(ctx, tracks, 'Titres likés', false) },
      { label: 'Lecture aléatoire', icon: 'shuffle', disabled: !tracks.length, run: () => playAll(ctx, tracks, 'Titres likés', true) }],
    ['Bibliothèque',
      folderItem(LIKED_ID),
      addItem(ctx, 'Ajouter à une playlist', () => tracks.map((track) => track.uri)),
      { label: 'Changer la miniature…', icon: 'image', run: () => openThumbPicker({ id: LIKED_ID, name: 'Titres likés', cover: null }) },
      { label: 'Actualiser', icon: 'refresh', run: () => reload?.() }],
    ['Plus',
      sleepItem()],
  ));
}

export function albumMenu(ctx, album) {
  const source = `Album · ${album.name}`;
  menu(album.name, grouped(
    ['Lecture',
      { label: 'Lire', icon: 'play', run: () => ctx.play(album.tracks, 0, source) },
      { label: 'Ajouter à la file d’attente', icon: 'queue', run: () => { album.tracks.forEach((track) => ctx.player.addToQueue(track)); toast(`${album.tracks.length} titres ajoutés à la file`); } }],
    ['Bibliothèque',
      addItem(ctx, 'Ajouter à une playlist', () => album.tracks.map((track) => track.uri))],
    ['Aller à',
      album.tracks[0] ? artistItem(ctx, album.tracks[0]) : null],
    ['Plus',
      shareItem('album', album.id),
      sleepItem()],
  ));
}

export function artistMenu(ctx, artist) {
  menu(artist.name, grouped(
    ['Lecture',
      { label: 'Lire', icon: 'play', disabled: !artist.tracks.length, run: () => ctx.play(artist.tracks, 0, `Artiste · ${artist.name}`) },
      { label: 'Lancer la radio', icon: 'radio', disabled: !artist.tracks.length, run: () => startRadio(ctx, artist.tracks[0]) }],
    ['Plus',
      shareItem('artist', artist.id),
      sleepItem()],
  ));
}

// Appui long sur une carte ou une ligne : même menu que sa page, les titres sont chargés à la demande.
export async function itemMenu(ctx, item) {
  if (!item) return;
  try {
    // Titres refusés (playlist d'un autre compte, réseau) : le menu s'ouvre quand même, pour ranger ou désarchiver.
    const orNone = (loading) => loading.catch((error) => { report(error); return []; });
    if (item.kind === 'liked') return await likedMenu(ctx, await orNone(fetchLikedTracks()));
    if (item.kind === 'playlist') return await playlistMenu(ctx, item, await orNone(fetchPlaylistTracks(item.id)));
    if (item.kind === 'album') return albumMenu(ctx, item.tracks?.length ? item : await fetchAlbum(item.id));
    if (item.kind === 'artist') return artistMenu(ctx, item.tracks ? item : await fetchArtist(item.id));
    if (item.uri?.startsWith('spotify:track:') || item.durationMs != null) return trackMenu(ctx, item);
  } catch (error) {
    report(error);
  }
}
