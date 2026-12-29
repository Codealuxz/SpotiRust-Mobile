import { icon } from '../ui.js';

// L'objet « spotirust » donné aux plugins, au même contrat que le bureau (app/ui/js/plugins.js) :
// un plugin de la Boutique tourne ici sans être modifié.
const STORAGE_PREFIX = 'spotirust.plugin.';
const PARAM_SEND_MS = 30;
const SVG = 'http://www.w3.org/2000/svg';
const MUTATIONS = { put: 'PUT', post: 'POST', del: 'DELETE' };

export function el(tag, options = {}, children = []) {
  const node = document.createElement(tag);
  if (options.class) node.className = options.class;
  if (options.text !== undefined) node.textContent = options.text;
  for (const [name, value] of Object.entries(options.attrs ?? {})) {
    if (value !== null && value !== undefined && value !== false) node.setAttribute(name, value === true ? '' : value);
  }
  for (const [name, handler] of Object.entries(options.on ?? {})) node.addEventListener(name, handler);
  for (const child of [].concat(children)) if (child) node.append(child);
  return node;
}

export function svgIcon(markup, size) {
  const holder = el('span', { class: 'plugin-icon' });
  holder.style.setProperty('--size', `${size}px`);
  const source = /<svg[^>]*\sxmlns=/i.test(markup) ? String(markup) : String(markup).replace(/<svg\b/i, `<svg xmlns="${SVG}"`);
  const parsed = new DOMParser().parseFromString(source, 'image/svg+xml').documentElement;
  if (parsed.namespaceURI !== SVG || parsed.localName !== 'svg') return holder;
  if (!parsed.hasAttribute('fill')) parsed.setAttribute('fill', 'currentColor');
  for (const node of parsed.querySelectorAll('script, foreignObject')) node.remove();
  for (const node of [parsed, ...parsed.querySelectorAll('*')]) {
    for (const attribute of [...node.attributes]) if (/^on/i.test(attribute.name) || /javascript:/i.test(attribute.value)) node.removeAttribute(attribute.name);
  }
  parsed.setAttribute('width', size);
  parsed.setAttribute('height', size);
  holder.append(document.importNode(parsed, true));
  return holder;
}

function storageFor(id) {
  const key = (name) => `${STORAGE_PREFIX}${id}.${name}`;
  return Object.freeze({
    get(name, fallback = null) {
      try {
        const raw = localStorage.getItem(key(name));
        return raw === null ? fallback : JSON.parse(raw);
      } catch (error) {
        console.warn(`[plugin ${id}] donnée « ${name} » illisible`, error);
        return fallback;
      }
    },
    set: (name, value) => localStorage.setItem(key(name), JSON.stringify(value)),
    remove: (name) => localStorage.removeItem(key(name)),
  });
}

// Les plugins écrivent les chemins de la documentation Spotify, avec ou sans « /v1 ».
function spotifyPath(path) {
  const clean = String(path).startsWith('/') ? String(path) : `/${path}`;
  if (/^\/{2}|\.\.|:\/\//.test(clean)) throw new Error('chemin Spotify refusé');
  return clean.startsWith('/v1/') ? clean.slice(3) : clean;
}

export function buildPluginApi(plugin, cleanups, registry, host) {
  const prefix = `[plugin ${plugin.id}]`;
  const later = (dispose) => { cleanups.push(dispose); return dispose; };
  const safely = (action) => (...args) => {
    try {
      const result = action(...args);
      if (typeof result?.catch === 'function') result.catch((error) => console.error(prefix, error));
    } catch (error) {
      console.error(prefix, error);
    }
  };
  const { playback, spotify, shell } = host;

  const indexOf = (paramId) => plugin.params.findIndex((param) => param.id === paramId);
  async function outputs() {
    const values = await registry.engine.outputs(plugin.id);
    return { values, byId: Object.fromEntries(plugin.outputs.map((output, index) => [output.id, values[index] ?? 0])) };
  }
  const pending = new Map();
  function setParam(paramId, value) {
    const index = indexOf(paramId);
    if (index < 0) throw new Error(`${prefix} réglage « ${paramId} » inconnu`);
    plugin.values[index] = Number(value);
    const waiting = pending.has(index);
    pending.set(index, Number(value));
    if (waiting) return;
    setTimeout(() => {
      const latest = pending.get(index);
      pending.delete(index);
      registry.setParam(plugin.id, index, latest);
    }, PARAM_SEND_MS);
  }

  const mutate = (method) => (path, { query, body } = {}) => spotify.request(MUTATIONS[method], spotifyPath(path), { params: query, data: body });

  return Object.freeze({
    id: plugin.id,
    manifest: Object.freeze({ name: plugin.name, version: plugin.version, author: plugin.author, description: plugin.description }),
    log: (...parts) => console.log(prefix, ...parts),
    onDispose: (dispose) => later(dispose),
    storage: storageFor(plugin.id),

    player: Object.freeze({
      state: () => playback.state(),
      position: () => playback.position(),
      onChange: (listener) => later(playback.onChange(safely(listener))),
      onTrack(listener) {
        let uri = playback.state().track?.uri ?? null;
        return later(playback.onChange(safely((state) => {
          const next = state.track?.uri ?? null;
          if (next === uri) return undefined;
          uri = next;
          return listener(state.track, state);
        })));
      },
      onTick: (listener) => later(playback.onTick(safely(listener))),
      play: (options) => playback.play(options),
      toggle: () => playback.toggle(),
      next: () => playback.next(),
      previous: () => playback.previous(),
      seek: (milliseconds) => playback.seek(milliseconds),
      setVolume: (volume) => playback.setVolume(volume, plugin.id),
      // Le bureau s'en sert pour les titres que Spotify refuse ; ici tout passe déjà par Crossfade.
      registerFallback: () => later(() => {}),
    }),

    spotify: Object.freeze({
      get: (path, query) => spotify.request('GET', spotifyPath(path), { params: query }),
      put: mutate('put'),
      post: mutate('post'),
      del: mutate('del'),
      onResponse: (listener) => later(spotify.onResponse(safely(listener))),
    }),

    effect: Object.freeze({
      params: () => plugin.params,
      get: (paramId) => plugin.values[indexOf(paramId)],
      set: setParam,
      reset: async () => registry.resetParams(plugin.id),
      clear: () => registry.engine.clear(plugin.id).catch((error) => console.error(prefix, error)),
      outputs,
      watch(listener, { fps = 30 } = {}) {
        let stopped = false;
        let waiting = false;
        const timer = setInterval(async () => {
          if (waiting || document.hidden) return;
          waiting = true;
          try {
            const { byId, values } = await outputs();
            if (!stopped) listener(byId, values);
          } catch (error) {
            console.error(prefix, error);
          } finally {
            waiting = false;
          }
        }, 1000 / Math.min(60, Math.max(1, fps)));
        return later(() => {
          stopped = true;
          clearInterval(timer);
        });
      },
    }),

    ui: Object.freeze({
      el,
      icon: (name, size = 18) => icon(name, size),
      toast: (message) => host.toast(String(message)),
      dialog: (options) => shell.dialog(options),
      copy: (value) => navigator.clipboard.writeText(String(value)),
      navigate: (route) => shell.navigate(route),
      style(css) {
        const node = el('style', { attrs: { 'data-plugin': plugin.id } });
        node.textContent = String(css);
        document.head.append(node);
        return later(() => node.remove());
      },
      addButton({ label, icon: iconName = null, svg = null, onClick }) {
        const node = el('button', { class: 'icon-btn control plugin-button', attrs: { type: 'button', 'aria-label': label, title: label, 'data-plugin': plugin.id } }, [svg ? svgIcon(svg, 22) : icon(iconName ?? 'sparkle', 22)]);
        if (onClick) node.addEventListener('click', safely(onClick));
        return later(shell.addButton(node));
      },
      slots: shell.slotNames,
      slot: (name) => document.querySelector(`[data-slot="${CSS.escape(name)}"]`),
      inject(slot, node, { position = 'append' } = {}) {
        if (!shell.slotNames.includes(slot)) throw new Error(`${prefix} point d'ancrage « ${slot} » inconnu (${shell.slotNames.join(', ')})`);
        node.dataset.plugin = plugin.id;
        return later(shell.inject({ slot, node, position }));
      },
      onPage: (listener) => later(shell.onPage(safely(listener))),
      addTab: ({ title, icon: iconName = null, svg = null, render }) => later(shell.addTab({
        plugin: plugin.id, title: String(title), render, iconNode: (size = 20) => (svg ? svgIcon(svg, size) : icon(iconName ?? 'sparkle', size)),
      })),
      addSettingsPage: ({ title, intro = '', render, replacesControls = false }) => later(shell.addSettingsPage({
        plugin: plugin.id, title: String(title), intro: String(intro), render, replacesControls: Boolean(replacesControls),
      })),
    }),
  });
}
