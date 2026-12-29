import { createEngine } from './plugin-engine.js';
import { buildPluginApi } from './plugin-api.js';

// Plugins de la Boutique SpotiRust : téléchargés, vérifiés, gardés ici, puis lancés comme au bureau.
const CATALOG = 'https://raw.githubusercontent.com/Codealuxz/SpotiRust-Plugins/dist';
const FORMAT = 1;
const INDEX_MAX = 2 * 1024 * 1024;
const FILE_MAX = 16 * 1024 * 1024;
const FILES_MAX = 40;
const CATALOG_KEEP_MS = 10 * 60 * 1000;
const FETCH_TIMEOUT_MS = 30000;
export const STATE_KEY = 'spotirust.plugins';
const DB_NAME = 'spotirust-plugins';
const STORE = 'plugins';
const SAVE_MS = 300;
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const FILE_PATH = /^[A-Za-z0-9_-][A-Za-z0-9._-]*(\/[A-Za-z0-9_-][A-Za-z0-9._-]*)*$/;
const TYPES = { js: 'text/javascript', css: 'text/css', json: 'application/json', wasm: 'application/wasm', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };
const SHA256 = /^[0-9a-f]{64}$/;
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const ART_TYPES = new Set(['svg', 'png', 'jpg', 'webp']);
const ART_MAX = { icon: 64 * 1024, image: 512 * 1024 };
const PLATFORMS = ['desktop', 'mobile'];
// Publiés avant le champ « platforms » : l'un gère la fenêtre du bureau, l'autre l'ancien compte SB'Music, déjà intégré ici.
const DESKTOP_ONLY = new Set(['focus', 'sb-music']);

const extension = (path) => path.split('.').pop().toLowerCase();
// Image d'un plugin : seulement un fichier livré avec lui, jamais une adresse extérieure.
const artPath = (path, has) => (typeof path === 'string' && ART_TYPES.has(extension(path)) && has(path) ? path : null);
// Où le plugin fonctionne. Sans le champ : partout.
const platformsOf = (raw) => (raw?.platforms == null
  ? (DESKTOP_ONLY.has(raw?.id) ? ['desktop'] : PLATFORMS)
  : PLATFORMS.filter((name) => Array.isArray(raw.platforms) && raw.platforms.includes(name)));
export const worksHere = (plugin) => plugin.platforms.includes('mobile');
const NOT_HERE = 'Ce plugin fonctionne seulement sur PC.';
const text = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '');

/* Fichiers installés : IndexedDB à part, le cache audio peut être vidé sans toucher aux plugins. */

let opening = null;
function database() {
  opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { opening = null; reject(request.error); };
  });
  return opening;
}

async function store(mode, action) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE, mode);
    const request = action(transaction.objectStore(STORE));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

/* Boutique */

export function parseCatalog(raw) {
  if (raw?.format !== FORMAT) throw new Error('Catalogue d’un format plus récent : mets SpotiRust à jour.');
  return (Array.isArray(raw.plugins) ? raw.plugins : []).flatMap((entry) => {
    const files = Array.isArray(entry?.files) ? entry.files : [];
    const valid = ID.test(entry?.id ?? '') && files.length <= FILES_MAX
      && files.every((file) => FILE_PATH.test(file?.path ?? '') && TYPES[extension(file.path)] && SHA256.test(file.sha256 ?? '') && file.size <= FILE_MAX)
      && files.some((file) => file.path === 'plugin.json');
    if (!valid) return [];
    return [{
      id: entry.id, name: text(entry.name, 80) || entry.id, version: text(entry.version, 30), author: text(entry.author, 80), description: text(entry.description, 500),
      kinds: (Array.isArray(entry.kinds) ? entry.kinds : []).filter((kind) => kind === 'effet' || kind === 'interface'),
      icon: artPath(entry.icon, (path) => files.some((file) => file.path === path)),
      image: artPath(entry.image, (path) => files.some((file) => file.path === path)),
      platforms: platformsOf(entry),
      publisher: GITHUB_LOGIN.test(entry.publisher ?? '') ? entry.publisher : null,
      files: files.map(({ path, size, sha256 }) => ({ path, size, sha256 })),
    }];
  });
}

async function download(url, max) {
  let response;
  try {
    response = await fetch(url, { cache: 'no-cache', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (error) {
    throw new Error(error.name === 'TimeoutError' ? 'La Boutique met trop de temps à répondre.' : 'Boutique injoignable : vérifie ta connexion.', { cause: error });
  }
  if (!response.ok) throw new Error(`La Boutique a répondu ${response.status}.`);
  if (Number(response.headers.get('content-length')) > max) throw new Error('Fichier trop lourd.');
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > max) throw new Error('Fichier trop lourd.');
  return bytes;
}

async function sha256(bytes) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function parseManifest(bytes, id, files) {
  const raw = JSON.parse(new TextDecoder().decode(bytes));
  if (raw?.id !== id) throw new Error('Ce plugin ne porte pas le bon identifiant.');
  const file = (name, ext) => {
    const path = raw[name];
    if (path == null) return null;
    if (typeof path !== 'string' || extension(path) !== ext || !files.has(path)) throw new Error(`Fichier « ${name} » manquant dans le plugin.`);
    return path;
  };
  return {
    id, name: text(raw.name, 80) || id, version: text(raw.version, 30), author: text(raw.author, 80), description: text(raw.description, 500),
    effect: file('effect', 'wasm'), script: file('script', 'js'), style: file('style', 'css'),
    platforms: platformsOf(raw),
    icon: artPath(raw.icon, (path) => files.has(path)), image: artPath(raw.image, (path) => files.has(path)),
  };
}

/* Réglages d'effet */

const finite = (value, fallback) => (Number.isFinite(value) ? value : fallback);

export function cleanEffect(description) {
  const params = (Array.isArray(description?.params) ? description.params : []).map((param) => {
    const kind = ['slider', 'toggle', 'choice'].includes(param?.kind) ? param.kind : 'slider';
    const options = Array.isArray(param?.options) ? param.options.map((option) => text(option, 60)) : [];
    const min = kind === 'slider' ? finite(param?.min, 0) : 0;
    const max = kind === 'slider' ? Math.max(min, finite(param?.max, 1)) : kind === 'toggle' ? 1 : Math.max(0, options.length - 1);
    return {
      id: text(param?.id, 60), name: text(param?.name, 80), kind, min, max, options,
      default: Math.min(max, Math.max(min, finite(param?.default, min))), step: Math.max(0, finite(param?.step, 0)), log: Boolean(param?.log) && min > 0, unit: text(param?.unit, 12), hint: text(param?.hint, 300),
    };
  });
  const outputs = (Array.isArray(description?.outputs) ? description.outputs : []).map((output) => ({ id: text(output?.id, 60), name: text(output?.name, 80) }));
  return { params, outputs };
}

export const clampParam = (param, value) => {
  const bounded = Math.min(param.max, Math.max(param.min, finite(value, param.default)));
  return param.kind === 'slider' ? bounded : Math.round(bounded);
};

/* Registre */

export class Plugins extends EventTarget {
  constructor(host) {
    super();
    this.host = host;
    this.engine = createEngine((id, reason) => this.failed(id, reason));
    this.items = new Map();
    this.running = new Map();
    this.catalog = null;
    this.saveTimer = null;
    this.arts = new Map();
    this.state = this.readState();
    // Une opération à la fois : deux appuis rapides ne lancent pas deux fois le même plugin.
    this.queue = Promise.resolve();
  }

  readState() {
    let raw = null;
    try {
      raw = JSON.parse(localStorage.getItem(STATE_KEY));
    } catch (error) {
      console.warn('Réglages des plugins illisibles', error);
    }
    const ids = (value) => (Array.isArray(value) ? value.filter((id) => typeof id === 'string' && ID.test(id)) : []);
    return { enabled: ids(raw?.enabled), order: ids(raw?.order), values: raw?.values && typeof raw.values === 'object' ? raw.values : {} };
  }

  saveState() {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => localStorage.setItem(STATE_KEY, JSON.stringify(this.state)), SAVE_MS);
  }

  emit() { this.dispatchEvent(new Event('change')); }

  serial(action) {
    const result = this.queue.then(action);
    this.queue = result.catch(() => {});
    return result;
  }

  list() {
    const rank = (id) => { const at = this.state.order.indexOf(id); return at < 0 ? Infinity : at; };
    return [...this.items.values()].sort((a, b) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name, 'fr'));
  }

  get(id) { return this.items.get(id) ?? null; }

  start() {
    return this.serial(async () => {
      for (const record of await store('readonly', (files) => files.getAll())) {
        try {
          this.adopt(record);
        } catch (error) {
          console.warn(`Plugin ${record?.id} illisible`, error);
        }
      }
      for (const plugin of this.list()) if (plugin.enabled) await this.launch(plugin);
      await this.syncChain();
      this.emit();
    });
  }

  adopt(record) {
    const files = new Map(record.files.map(({ path, bytes }) => [path, bytes]));
    const manifest = parseManifest(files.get('plugin.json'), record.id, files);
    const plugin = { ...manifest, files, enabled: this.state.enabled.includes(record.id), error: null, params: [], outputs: [], values: [], hasEffect: Boolean(manifest.effect), loaded: false };
    this.items.set(plugin.id, plugin);
    return plugin;
  }

  async fetchCatalog(fresh = false) {
    if (!fresh && this.catalog && Date.now() - this.catalog.at < CATALOG_KEEP_MS) return this.catalog.plugins;
    const bytes = await download(`${CATALOG}/index.json`, INDEX_MAX);
    let raw;
    try {
      raw = JSON.parse(new TextDecoder().decode(bytes));
    } catch (error) {
      throw new Error('Catalogue illisible.', { cause: error });
    }
    const plugins = parseCatalog(raw);
    this.catalog = { at: Date.now(), plugins };
    this.emit();
    return plugins;
  }

  listing(id) { return this.catalog?.plugins.find((plugin) => plugin.id === id) ?? null; }

  // Adresse locale de l'icône ou de l'image : { url } si elle est déjà prête, sinon { load } pour aller la chercher.
  // GitHub sert les SVG comme du texte, qu'une balise <img> refuse : les octets sont pris, vérifiés, puis typés ici.
  art(id, kind) {
    const mine = this.items.get(id);
    const entry = this.listing(id);
    const local = mine?.[kind] ? mine.files.get(mine[kind]) : null;
    const file = local ? null : entry?.files.find(({ path }) => path === entry[kind]);
    if (!local && !file) return null;
    const key = local ? `${id}/${mine.version}/${kind}` : file.sha256;
    const known = this.arts.get(key);
    if (known) return known;
    const type = TYPES[extension(local ? mine[kind] : file.path)];
    const art = { url: null, load: null };
    const keep = (bytes) => { art.url = URL.createObjectURL(new Blob([bytes], { type })); return art.url; };
    let loading = null;
    art.load = () => {
      loading ??= (async () => {
        const bytes = await download(`${CATALOG}/${id}/${file.path}`, ART_MAX[kind]);
        if ((await sha256(bytes)) !== file.sha256) throw new Error('Image de plugin modifiée.');
        return keep(bytes);
      })().catch((error) => { loading = null; throw error; });
      return loading;
    };
    if (local) keep(local);
    this.arts.set(key, art);
    return art;
  }

  updateFor(id) {
    const entry = this.listing(id);
    const mine = this.items.get(id);
    return entry && mine && worksHere(entry) && entry.version !== mine.version ? entry : null;
  }

  install(entry) {
    return this.serial(async () => {
      if (!worksHere(entry)) throw new Error(NOT_HERE);
      const files = await Promise.all(entry.files.map(async ({ path, sha256: expected }) => {
        const bytes = await download(`${CATALOG}/${entry.id}/${path}`, FILE_MAX);
        if ((await sha256(bytes)) !== expected) throw new Error('Fichier abîmé ou modifié : installation annulée.');
        return { path, bytes };
      }));
      // Vérifié avant d'écrire : une mauvaise mise à jour ne remplace pas la version qui marche.
      parseManifest(files.find((file) => file.path === 'plugin.json').bytes, entry.id, new Map(files.map((file) => [file.path, true])));
      await this.halt(entry.id);
      const known = this.items.get(entry.id);
      if (known?.loaded) await this.engine.unload(entry.id);
      const record = { id: entry.id, files, installedAt: Date.now() };
      await store('readwrite', (target) => target.put(record));
      const plugin = this.adopt(record);
      if (!known) {
        plugin.enabled = true;
        this.state.enabled = [...new Set([...this.state.enabled, plugin.id])];
        this.state.order = [...this.state.order.filter((id) => id !== plugin.id), plugin.id];
        this.saveState();
      }
      if (plugin.enabled) await this.launch(plugin);
      await this.syncChain();
      this.emit();
      return plugin;
    });
  }

  remove(id) {
    return this.serial(async () => {
      const plugin = this.items.get(id);
      if (!plugin) return;
      await this.halt(id);
      this.items.delete(id);
      await this.syncChain();
      if (plugin.loaded) await this.engine.unload(id);
      await store('readwrite', (target) => target.delete(id));
      this.state.enabled = this.state.enabled.filter((other) => other !== id);
      this.state.order = this.state.order.filter((other) => other !== id);
      this.saveState();
      this.emit();
    });
  }

  setEnabled(id, enabled) {
    return this.serial(async () => {
      const plugin = this.items.get(id);
      if (!plugin || plugin.enabled === enabled) return;
      plugin.enabled = enabled;
      plugin.error = null;
      this.state.enabled = enabled ? [...new Set([...this.state.enabled, id])] : this.state.enabled.filter((other) => other !== id);
      this.saveState();
      if (enabled) await this.launch(plugin);
      else await this.halt(id);
      await this.syncChain();
      this.emit();
    });
  }

  move(id, step) {
    const order = this.list().map((plugin) => plugin.id);
    const from = order.indexOf(id);
    const to = from + step;
    if (from < 0 || to < 0 || to >= order.length) return;
    order.splice(to, 0, ...order.splice(from, 1));
    this.state.order = order;
    this.saveState();
    this.syncChain().catch((error) => console.warn('Ordre des effets refusé', error));
    this.emit();
  }

  syncChain() {
    return this.engine.activate(this.list().filter((plugin) => plugin.enabled && plugin.loaded && !plugin.error).map((plugin) => plugin.id));
  }

  async prepareEffect(plugin) {
    if (!plugin.effect || plugin.loaded) return;
    const { params, outputs } = cleanEffect(await this.engine.load(plugin.id, plugin.files.get(plugin.effect)));
    const saved = this.state.values[plugin.id] ?? {};
    Object.assign(plugin, { params, outputs, loaded: true, values: params.map((param) => clampParam(param, saved[param.id])) });
    await Promise.all(plugin.values.map((value, index) => this.engine.set(plugin.id, index, value)));
  }

  setParam(id, index, value) {
    const plugin = this.items.get(id);
    const param = plugin?.params[index];
    if (!param) return;
    const clean = clampParam(param, Number(value));
    plugin.values[index] = clean;
    this.state.values[id] = { ...this.state.values[id], [param.id]: clean };
    this.saveState();
    this.engine.set(id, index, clean).catch((error) => console.warn('Réglage de plugin refusé', error));
    this.dispatchEvent(new CustomEvent('param', { detail: { id, index, value: clean } }));
  }

  resetParams(id) {
    this.items.get(id)?.params.forEach((param, index) => this.setParam(id, index, param.default));
  }

  // Les scripts s'importent entre eux par chemin relatif : chacun reçoit l'adresse locale de l'autre.
  scriptUrl(plugin, urls) {
    const link = (path) => {
      const url = URL.createObjectURL(new Blob([plugin.files.get(path)], { type: TYPES[extension(path)] }));
      urls.push(url);
      return url;
    };
    let source = new TextDecoder().decode(plugin.files.get(plugin.script));
    for (const path of plugin.files.keys()) {
      if (path === plugin.script || extension(path) !== 'js') continue;
      const name = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      source = source.replace(new RegExp(`(['"\`])\\./${name}(\\$\\{new URL\\(import\\.meta\\.url\\)\\.search\\})?\\1`, 'g'), () => `'${link(path)}'`);
    }
    const url = URL.createObjectURL(new Blob([source], { type: TYPES.js }));
    urls.push(url);
    return url;
  }

  async launch(plugin) {
    if (this.running.has(plugin.id)) return;
    const cleanups = [];
    this.running.set(plugin.id, cleanups);
    try {
      if (!worksHere(plugin)) throw new Error(NOT_HERE);
      await this.prepareEffect(plugin);
      if (plugin.style) {
        const style = document.createElement('style');
        style.dataset.plugin = plugin.id;
        style.textContent = new TextDecoder().decode(plugin.files.get(plugin.style));
        document.head.append(style);
        cleanups.push(() => style.remove());
      }
      if (!plugin.script) return;
      const urls = [];
      cleanups.push(() => urls.forEach((url) => URL.revokeObjectURL(url)));
      const module = await import(/* @vite-ignore */ this.scriptUrl(plugin, urls));
      const activate = module.activate ?? module.default;
      if (typeof activate !== 'function') throw new Error('le script n’exporte pas de fonction activate');
      const dispose = await activate(buildPluginApi(plugin, cleanups, this, this.host));
      if (typeof dispose === 'function') cleanups.push(dispose);
    } catch (error) {
      console.error(`[plugin ${plugin.id}]`, error);
      await this.halt(plugin.id);
      plugin.error = String(error?.message ?? error);
    }
  }

  async halt(id) {
    const cleanups = this.running.get(id);
    if (!cleanups) return;
    this.running.delete(id);
    this.host.playback.releaseVolume(id);
    for (const dispose of cleanups.reverse()) {
      try {
        dispose();
      } catch (error) {
        console.error(`[plugin ${id}] nettoyage`, error);
      }
    }
  }

  failed(id, reason) {
    const plugin = this.items.get(id);
    if (!plugin || plugin.error) return;
    this.serial(async () => {
      await this.halt(id);
      plugin.error = reason || 'effet arrêté';
      await this.engine.unload(id);
      plugin.loaded = false;
      await this.syncChain();
      this.host.toast(`${plugin.name} arrêté : ${plugin.error}`, 'error');
      this.emit();
    }).catch((error) => console.error(`[plugin ${id}] arrêt`, error));
  }
}
