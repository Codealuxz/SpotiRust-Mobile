import '../styles/podcasts.css';
import { h, icon, cover, toast } from '../ui.js';
import { fetchSavedEpisodes, fetchSavedShows, fetchShow, fetchShowEpisodes, likedStates, setLiked, playerRequest } from '../lib/spotify.js';
import { episodeSource, missReason, resumeOf, setPlayed, onPositions, initPodcasts, podcastsReady } from '../lib/podcasts.js';
import { section, shelf, card, longPress, stagger, backdrop, pageHeader, skeletonRows, skeletonShelves, skeletonCollection, emptyState, errorState } from './common.js';
import { menu, openSheet } from './sheet.js';
import { copyText } from './menus.js';
import { deviceKind } from './devices.js';

const OPEN_URL = 'https://open.spotify.com';
const HERO_COVER = 200;
const ROW_COVER = 52;
const SEEK_TOLERANCE_S = 3;
const DEVICE_SETTLE_MS = 1500;
const DATE_FORMAT = new Intl.DateTimeFormat('fr-FR', { day: 'numeric', month: 'short', year: 'numeric' });
const FOLLOW = 'Suivre l’émission';
const UNFOLLOW = 'Ne plus suivre l’émission';
const ELSEWHERE = 'Écouter sur un autre appareil';

const report = (error) => {
  console.error(error);
  toast(error.message, 'error');
};

const plural = (count, word) => `${count} ${word}${count > 1 ? 's' : ''}`;

function duration(ms) {
  const minutes = Math.max(1, Math.round(ms / 60000));
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return rest ? `${Math.floor(minutes / 60)} h ${rest} min` : `${Math.floor(minutes / 60)} h`;
}

function releaseDate(released) {
  const parts = released.split('-').map(Number);
  if (parts.length < 3 || parts.some((part) => !Number.isFinite(part))) return released;
  return DATE_FORMAT.format(new Date(parts[0], parts[1] - 1, parts[2]));
}

function statusOf(episode) {
  const { ms, done } = resumeOf(episode);
  if (done) return 'Écouté';
  if (!episode.durationMs) return '';
  return ms ? `Encore ${duration(episode.durationMs - ms)}` : duration(episode.durationMs);
}

/* Lecture */

// Spotify lit lui-même l'épisode sur l'appareil choisi : le téléphone ne fait que le demander.
async function playOnDevice(ctx, episode, device, startMs = resumeOf(episode).ms) {
  try {
    await playerRequest('PUT', '/me/player/play', { params: device.id ? { device_id: device.id } : undefined, data: { uris: [episode.uri], position_ms: Math.round(startMs) } });
    if (!ctx.player.audio.paused) ctx.player.audio.pause();
    toast(`Lecture sur ${device.name}`);
    setTimeout(() => ctx.connect.poll({ force: true }), DEVICE_SETTLE_MS);
  } catch (error) {
    report(error);
  }
}

async function deviceItems(ctx, episode) {
  const devices = (await ctx.connect.fetchDevices()).filter((device) => device.id && !device.is_restricted);
  if (!devices.length) return [{ label: 'Aucun appareil : ouvre Spotify ailleurs', icon: 'info', disabled: true }];
  return devices.map((device) => ({ label: device.name || 'Appareil', icon: deviceKind(device.type).icon, run: () => playOnDevice(ctx, episode, device) }));
}

const openDevices = (ctx, episode) => deviceItems(ctx, episode).then((items) => menu(ELSEWHERE, items), report);

function offerElsewhere(ctx, episode) {
  const message = missReason(episode) === 'episode'
    ? 'Cet épisode n’est pas dans le flux public de l’émission : il est réservé à Spotify, ou trop ancien pour y figurer encore.'
    : 'Cette émission n’a pas de flux public trouvé avec certitude : elle est sans doute réservée à Spotify.';
  const sheet = openSheet(episode.name, h('div', { class: 'sheet-form' },
    h('p', { class: 'sheet-message' }, `${message} SpotiRust ne peut pas la lire ici, mais Spotify peut la jouer sur un de tes appareils.`),
    h('button', { class: 'btn', type: 'button', onclick: () => { sheet.close(); openDevices(ctx, episode); } }, icon('devices', 20), 'Choisir un appareil')));
}

let request = 0;

async function playEpisode(ctx, queue, episode, source, { fromStart = false } = {}) {
  const mine = ++request;
  const startMs = fromStart ? 0 : resumeOf(episode).ms;
  if (ctx.connect.remote) return playOnDevice(ctx, episode, ctx.connect.remote, startMs);
  // Le contexte audio veut le geste de l'utilisateur : il est créé avant la recherche réseau.
  ctx.player.ensureGraph().catch((error) => console.warn('Contexte audio non créé', error));
  let found;
  try {
    found = await episodeSource(episode);
  } catch (error) {
    if (mine === request) report(error);
    return;
  }
  if (mine !== request) return;
  if (!found) return offerElsewhere(ctx, episode);
  if (fromStart) await setPlayed(episode, false);
  await ctx.play(queue, queue.indexOf(episode), source);
  const { player } = ctx;
  const at = startMs / 1000;
  if (mine === request && at && player.current?.id === episode.id && player.audio.src && player.audio.currentTime < at - SEEK_TOLERANCE_S) player.seek(at);
}

/* Menus */

async function savedState(ctx, item) {
  if (!ctx.state.liked.has(item.id)) {
    for (const [id, value] of await likedStates([item])) ctx.state.liked.set(id, value);
  }
  return ctx.state.liked.get(item.id) === true;
}

async function changeSaved(ctx, item, saved, message) {
  try {
    await setLiked(item, saved);
    ctx.state.liked.set(item.id, saved);
    toast(message);
    return true;
  } catch (error) {
    report(error);
    return false;
  }
}

const linkItem = (kind, id) => ({ label: 'Copier le lien', icon: 'link', run: () => copyText(`${OPEN_URL}/${kind}/${id}`, 'Lien copié') });

async function episodeMenu(ctx, episode, { play, onSaved = null, showLink = true }) {
  const saved = await savedState(ctx, episode).catch((error) => {
    console.warn('État de l’épisode indisponible', error);
    return false;
  });
  const { ms, done } = resumeOf(episode);
  menu(episode.name, [
    { label: ms ? 'Reprendre' : 'Lire', icon: 'play', run: () => play() },
    ms ? { label: 'Reprendre du début', icon: 'reset', run: () => play({ fromStart: true }) } : null,
    { label: ELSEWHERE, icon: 'devices', children: () => deviceItems(ctx, episode) },
    { label: done ? 'Marquer comme non écouté' : 'Marquer comme écouté', icon: done ? 'refresh' : 'check', run: () => setPlayed(episode, !done).catch(report) },
    { label: saved ? 'Retirer de Vos épisodes' : 'Enregistrer dans Vos épisodes', icon: saved ? 'checkCircle' : 'plusCircle',
      run: async () => { if (await changeSaved(ctx, episode, !saved, saved ? 'Retiré de Vos épisodes' : 'Ajouté à Vos épisodes')) onSaved?.(!saved); } },
    showLink && episode.showId ? { label: 'Aller à l’émission', icon: 'podcast', run: () => ctx.push(renderShow, { id: episode.showId }) } : null,
    linkItem('episode', episode.id),
  ]);
}

export async function showMenu(ctx, show, { onSaved = null } = {}) {
  const saved = await savedState(ctx, show).catch((error) => {
    console.warn('État de l’émission indisponible', error);
    return false;
  });
  menu(show.name, [
    { label: saved ? UNFOLLOW : FOLLOW, icon: saved ? 'checkCircle' : 'plusCircle',
      run: async () => { if (await changeSaved(ctx, show, !saved, saved ? 'Émission retirée' : 'Émission suivie')) onSaved?.(!saved); } },
    linkItem('show', show.id),
  ]);
}

/* Liste d'épisodes */

function episodeRow(ctx, episode, { play, withShow = false, onSaved = null }, index) {
  const status = h('span', { class: 'episode-status' });
  const fill = h('i');
  const bar = h('span', { class: 'episode-progress', 'aria-hidden': 'true' }, fill);
  const openMenu = () => episodeMenu(ctx, episode, { play: run, onSaved, showLink: withShow });
  const row = h('div', { class: 'row track-row episode', 'data-track': episode.id },
    h('button', { class: 'row-main pressable', type: 'button', onclick: () => run() },
      withShow ? cover(episode.cover, { size: ROW_COVER, className: 'row-cover' }) : h('span', { class: 'episode-play', 'aria-hidden': 'true' }, icon('play', 18)),
      h('span', { class: 'row-text' },
        h('span', { class: 'row-title episode-name' }, episode.name),
        episode.summary ? h('span', { class: 'episode-summary' }, episode.summary) : null,
        h('span', { class: 'episode-meta' }, h('span', { class: 'episode-origin' }, [withShow ? episode.album : null, releaseDate(episode.released)].filter(Boolean).join(' · ')), status),
        bar)),
    h('button', { class: 'icon-btn row-more', type: 'button', 'aria-label': `Actions pour ${episode.name}`, onclick: openMenu }, icon('more', 20)));

  async function run(options) {
    row.classList.add('is-searching');
    try {
      await play(episode, options);
    } finally {
      row.classList.remove('is-searching');
    }
  }
  row.refresh = () => {
    const { ms, done, ratio } = resumeOf(episode);
    status.textContent = statusOf(episode);
    status.classList.toggle('is-done', done);
    bar.hidden = !ms;
    fill.style.transform = `scaleX(${ratio.toFixed(3)})`;
  };
  row.refresh();
  return stagger(longPress(row, openMenu), index);
}

// Pages de 50, à la demande : une émission peut compter des milliers d'épisodes et Spotify limite les appels.
function episodeList(ctx, first, loadPage, source, { empty, ...options }) {
  const episodes = [];
  const list = h('div', { class: 'list' });
  const more = h('button', { class: 'btn btn-ghost search-more', type: 'button', onclick: () => load().catch(report) }, 'Épisodes plus anciens');
  let next = null;
  const play = (episode, extra) => playEpisode(ctx, episodes, episode, source, extra);
  function append(page) {
    const from = episodes.length;
    episodes.push(...page.items);
    list.append(...page.items.map((episode, i) => episodeRow(ctx, episode, { ...options, play }, from ? i : from + i)));
    next = page.next;
    more.hidden = next === null;
    ctx.markCurrent();
  }
  async function load() {
    more.disabled = true;
    try {
      append(await loadPage(next));
    } finally {
      more.disabled = false;
    }
  }
  append(first);
  if (!episodes.length && next === null) list.append(emptyState(empty, 'podcast'));
  const stop = onPositions(() => { for (const row of list.children) row.refresh?.(); });
  return { node: h('div', {}, list, more), episodes, play, stop };
}

/* Pages */

export function renderShow(container, ctx, target) {
  initPodcasts(ctx.player);
  let alive = true;
  let stop = null;
  const body = h('div', { class: 'collection' }, skeletonCollection());
  container.append(h('button', { class: 'icon-btn page-back floating-back', 'aria-label': 'Retour', onclick: () => ctx.back() }, icon('back')), body);

  function followButton(show) {
    const button = h('button', { class: 'bar-button', type: 'button', disabled: true, onclick: async () => {
      button.disabled = true;
      const saved = ctx.state.liked.get(show.id) === true;
      await changeSaved(ctx, show, !saved, saved ? 'Émission retirée' : 'Émission suivie');
      button.disabled = false;
      paint();
    } });
    const paint = () => {
      const saved = ctx.state.liked.get(show.id) === true;
      button.classList.toggle('is-on', saved);
      button.setAttribute('aria-pressed', String(saved));
      button.setAttribute('aria-label', saved ? UNFOLLOW : FOLLOW);
      button.replaceChildren(icon(saved ? 'checkCircle' : 'plusCircle', 24));
    };
    paint();
    savedState(ctx, show).then(() => { button.disabled = false; paint(); }, (error) => console.warn('État de l’émission indisponible', error));
    return { button, paint };
  }

  async function load() {
    stop?.();
    stop = null;
    container.querySelector(':scope > .view-backdrop')?.remove();
    body.replaceChildren(skeletonCollection());
    try {
      const [{ show, page }] = await Promise.all([fetchShow(target.id), podcastsReady]);
      if (!alive) return;
      const list = episodeList(ctx, page, (offset) => fetchShowEpisodes(show, offset), `Podcast · ${show.name}`, { empty: 'Aucun épisode disponible.' });
      stop = list.stop;
      // Le plus récent épisode non fini : c'est lui que le bouton Lire reprend.
      const resume = () => list.episodes.find((episode) => !resumeOf(episode).done) ?? list.episodes[0];
      const playButton = h('button', { class: 'bar-play', type: 'button', 'aria-label': `Lire ${show.name}`, disabled: !list.episodes.length, onclick: async () => {
        playButton.disabled = true;
        await list.play(resume());
        playButton.disabled = false;
      } }, icon('play', 26));
      const follow = followButton(show);
      const layer = backdrop(show.cover);
      if (layer) container.prepend(layer);
      const about = show.description ? h('button', { class: 'show-about', type: 'button', 'aria-expanded': 'false', onclick: () => {
        about.setAttribute('aria-expanded', String(about.classList.toggle('is-open')));
      } }, show.description) : null;
      body.replaceChildren(
        h('header', { class: 'hero' },
          cover(show.cover, { size: HERO_COVER, className: 'hero-cover' }),
          h('div', { class: 'hero-text' },
            h('div', { class: 'view-kind' }, 'Podcast'),
            h('h1', { class: 'view-title' }, show.name),
            h('div', { class: 'view-meta show-meta' }, [show.publisher, show.count === null ? null : plural(show.count, 'épisode')].filter(Boolean).join(' · '))),
          h('div', { class: 'view-bar' }, playButton, follow.button,
            h('button', { class: 'bar-button', type: 'button', 'aria-label': 'Plus d’options', onclick: () => showMenu(ctx, show, { onSaved: follow.paint }) }, icon('more', 22)))),
        ...(about ? [about] : []),
        section('Épisodes', list.node));
      ctx.markCurrent();
    } catch (error) {
      if (alive) body.replaceChildren(errorState(error, load));
    }
  }
  load();
  return () => {
    alive = false;
    stop?.();
  };
}

export function renderEpisodes(container, ctx) {
  initPodcasts(ctx.player);
  let alive = true;
  let stop = null;
  const shows = h('div', {}, skeletonShelves(1));
  const saved = h('div', {}, section('Épisodes enregistrés', skeletonRows()));
  container.append(pageHeader('Vos épisodes', { onBack: () => ctx.back() }), shows, saved);

  async function loadShows() {
    shows.replaceChildren(skeletonShelves(1));
    try {
      const followed = await fetchSavedShows();
      if (!alive) return;
      for (const show of followed) ctx.state.liked.set(show.id, true);
      const content = followed.length
        ? shelf(followed.map((show, i) => card({ image: show.cover, title: show.name, subtitle: show.publisher || 'Podcast', onclick: () => ctx.push(renderShow, show), onmenu: () => showMenu(ctx, show, { onSaved: loadShows }) }, i)))
        : emptyState('Aucune émission suivie. Cherche un podcast, puis touche « Suivre l’émission ».', 'podcast');
      shows.replaceChildren(section('Émissions suivies', content));
    } catch (error) {
      if (alive) shows.replaceChildren(section('Émissions suivies', errorState(error, loadShows)));
    }
  }

  async function loadEpisodes() {
    stop?.();
    stop = null;
    saved.replaceChildren(section('Épisodes enregistrés', skeletonRows()));
    try {
      const [page] = await Promise.all([fetchSavedEpisodes(), podcastsReady]);
      if (!alive) return;
      const known = (result) => {
        for (const episode of result.items) ctx.state.liked.set(episode.id, true);
        return result;
      };
      const list = episodeList(ctx, known(page), async (offset) => known(await fetchSavedEpisodes(offset)), 'Vos épisodes', {
        withShow: true,
        onSaved: loadEpisodes,
        empty: 'Aucun épisode enregistré. Sur un épisode, choisis « Enregistrer dans Vos épisodes ».',
      });
      stop = list.stop;
      const count = page.total ? h('span', { class: 'episode-count' }, plural(page.total, 'épisode')) : null;
      saved.replaceChildren(section('Épisodes enregistrés', list.node, { aside: count }));
      ctx.markCurrent();
    } catch (error) {
      if (alive) saved.replaceChildren(section('Épisodes enregistrés', errorState(error, loadEpisodes)));
    }
  }
  loadShows();
  loadEpisodes();
  return () => {
    alive = false;
    stop?.();
  };
}
