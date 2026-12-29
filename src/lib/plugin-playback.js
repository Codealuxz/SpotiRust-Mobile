import { fetchTrack, fetchAlbum, fetchPlaylistTracks, fetchLikedTracks } from './spotify.js';

// Lecture vue par les plugins : l'état du bureau (forme Spotify, millisecondes) construit depuis le lecteur du téléphone.
const TICK_MS = 250;
const LOOKUPS = 5;
const REPEAT = { off: 'off', all: 'context', one: 'track' };

function rawTrack(track) {
  return {
    uri: track.uri, id: track.id, name: track.name, duration_ms: track.durationMs, explicit: Boolean(track.explicit),
    artists: track.artists.map((name, index) => ({ name, id: track.artistIds?.[index] ?? null })),
    album: { name: track.album ?? '', id: track.albumId ?? null, images: track.cover ? [{ url: track.cover }] : [] },
  };
}

async function tracksOf(uri) {
  const [, kind, id] = String(uri).split(':');
  if (kind === 'album') return (await fetchAlbum(id)).tracks;
  if (kind === 'playlist') return fetchPlaylistTracks(id);
  if (kind === 'collection' || kind === 'user') return fetchLikedTracks();
  throw new Error('cette source ne se lit pas depuis un plugin');
}

async function inBatches(items, action) {
  const results = [];
  for (let at = 0; at < items.length; at += LOOKUPS) results.push(...await Promise.all(items.slice(at, at + LOOKUPS).map(action)));
  return results;
}

export function createPlayback({ player, connect, play }) {
  const listeners = new Set();
  let volume = 1;
  let volumeOwner = null;
  let lastKey = '';
  let shown = null;

  function state() {
    const { remote } = connect;
    const track = connect.nowTrack;
    if (shown?.id !== track?.id) shown = track ? { id: track.id, raw: rawTrack(track) } : null;
    return {
      track: shown?.raw ?? null, paused: connect.isPaused(), position: Math.round(connect.position() * 1000), duration: Math.round(connect.duration() * 1000),
      volume: remote ? remote.volume : volume, shuffle: remote ? remote.shuffle : player.shuffle, repeat: remote ? remote.repeat : REPEAT[player.repeat], remote: Boolean(remote),
    };
  }

  function changed() {
    const now = state();
    const key = [now.track?.uri, now.paused, now.volume, now.shuffle, now.repeat, now.remote].join('|');
    if (key === lastKey) return;
    lastKey = key;
    for (const listener of listeners) listener(now);
  }
  for (const type of ['track', 'state', 'queue']) player.addEventListener(type, changed);
  connect.addEventListener('change', changed);

  function applyVolume(value) {
    volume = value;
    player.setVolume(value);
    changed();
  }

  return {
    state,
    position: () => connect.position() * 1000,
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onTick(listener) {
      const timer = setInterval(() => { if (!document.hidden) listener(state()); }, TICK_MS);
      return () => clearInterval(timer);
    },
    async play({ uris = null, contextUri = null, offsetUri = null, offset = null, positionMs = 0 } = {}) {
      const known = new Map([...player.queue, ...player.original].map((track) => [track.uri, track]));
      const tracks = uris
        ? (await inBatches(uris, (uri) => known.get(uri) ?? fetchTrack(String(uri).split(':').pop()).catch(() => null))).filter(Boolean)
        : await tracksOf(contextUri);
      if (!tracks.length) throw new Error('aucun titre lisible');
      const wanted = offsetUri ?? offset?.uri ?? null;
      const index = wanted ? tracks.findIndex((track) => track.uri === wanted) : offset?.position ?? 0;
      await play(tracks, Math.max(0, Math.min(tracks.length - 1, index)), 'Plugin');
      if (positionMs > 0) await connect.seek(positionMs / 1000);
    },
    toggle: () => connect.toggle(),
    next: () => connect.next(),
    previous: () => connect.previous(),
    seek: (milliseconds) => connect.seek(milliseconds / 1000),
    setVolume(value, owner) {
      const clean = Math.min(1, Math.max(0, Number(value) || 0));
      if (connect.remote) return connect.setVolume(clean);
      volumeOwner = owner;
      return applyVolume(clean);
    },
    // Le téléphone n'a pas de réglage de volume à lui : un plugin arrêté ne doit pas laisser la musique baissée.
    releaseVolume(owner) {
      if (volumeOwner !== owner) return;
      volumeOwner = null;
      applyVolume(1);
    },
  };
}
