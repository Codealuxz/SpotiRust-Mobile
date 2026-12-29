import '../styles/plugins.css';
import { Browser } from '@capacitor/browser';
import { h, icon, toast, createScale } from '../ui.js';
import { nativePlayback } from '../lib/native-audio.js';
import { worksHere } from '../lib/plugins.js';
import { pageHeader, section, emptyState, errorState, stagger } from './common.js';
import { confirmSheet } from './sheet.js';

const LOG_STEPS = 1000;
const KIND_LABELS = { effet: 'Effet sonore', interface: 'Interface' };

const plain = (value) => String(value).toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '');
const kindsOf = (plugin) => plugin.kinds ?? [plugin.effect ? 'effet' : null, plugin.script || plugin.style ? 'interface' : null].filter(Boolean);

function format(param, value) {
  if (param.kind === 'choice') return param.options[value] ?? '';
  const digits = param.step >= 1 ? 0 : param.step >= 0.1 || Math.abs(value) >= 100 ? 1 : 2;
  const text = String(Number(value.toFixed(digits))).replace('.', ',').replace('-', '−');
  return param.unit ? `${text} ${param.unit}` : text;
}

// Réglage logarithmique (fréquences) : le curseur avance en proportion, pas en hertz.
function scaleFor(param, value, onChange) {
  if (!param.log) return createScale({ value, min: param.min, max: param.max, step: param.step || (param.max - param.min) / LOG_STEPS, label: param.name, onChange });
  const span = Math.log(param.max / param.min);
  const ratio = (raw) => Math.log(raw / param.min) / span;
  const scale = createScale({ value: ratio(value), min: 0, max: 1, step: 1 / LOG_STEPS, label: param.name, onChange: (at) => onChange(param.min * Math.exp(at * span)) });
  return { node: scale.node, set: (raw) => scale.set(ratio(raw)) };
}

function paramControl(plugins, plugin, param, index) {
  const send = (value) => plugins.setParam(plugin.id, index, value);
  const hint = param.hint ? h('span', { class: 'setting-detail' }, param.hint) : null;
  if (param.kind === 'toggle') {
    const knob = h('span', { class: 'switch', 'aria-hidden': 'true' });
    const node = h('button', { type: 'button', class: 'setting setting-toggle', role: 'switch', onclick: () => send(plugin.values[index] ? 0 : 1) },
      h('span', { class: 'setting-text' }, h('span', { class: 'setting-label' }, param.name), hint), knob);
    const show = (value) => {
      knob.classList.toggle('is-on', value >= 0.5);
      node.setAttribute('aria-checked', String(value >= 0.5));
    };
    show(plugin.values[index]);
    return { node, show };
  }
  if (param.kind === 'choice') {
    const chips = param.options.map((label, at) => h('button', { type: 'button', class: 'chip', onclick: () => send(at) }, label));
    const show = (value) => chips.forEach((chip, at) => chip.setAttribute('aria-pressed', String(at === value)));
    show(plugin.values[index]);
    return { node: h('div', { class: 'setting-block' }, h('span', { class: 'setting-label' }, param.name), hint, h('div', { class: 'fx-chips settings-chips', role: 'group', 'aria-label': param.name }, chips)), show };
  }
  const reading = h('span', { class: 'setting-value' }, format(param, plugin.values[index]));
  const scale = scaleFor(param, plugin.values[index], send);
  return {
    node: h('div', { class: 'setting-block' }, h('span', { class: 'setting-range-head' }, h('span', { class: 'setting-label' }, param.name), reading), hint, h('div', { class: 'setting-range' }, scale.node)),
    show(value) {
      reading.textContent = format(param, value);
      scale.set(value);
    },
  };
}

/* Images et auteur */

const seen = new WeakMap();
const nearby = new IntersectionObserver((entries) => entries.forEach(({ isIntersecting, target }) => {
  if (!isIntersecting) return;
  nearby.unobserve(target);
  seen.get(target)?.();
}), { rootMargin: '300px' });

function picture(name, className) {
  const node = h('span', { class: `plugin-art ${className}`, 'aria-hidden': 'true' }, h('span', { class: 'plugin-art-letter' }, [...String(name).trim()][0]?.toUpperCase() ?? '?'));
  const show = (url, ready = false) => {
    const image = h('img', { src: url, alt: '', decoding: 'async', draggable: 'false' });
    if (ready) node.classList.add('is-loaded', 'is-ready');
    image.addEventListener('load', () => node.classList.add('is-loaded'));
    image.addEventListener('error', () => { image.remove(); node.classList.remove('is-loaded'); });
    node.append(image);
  };
  return { node, show };
}

// Sans image, ou si elle ne se charge pas, la tuile garde l'initiale du plugin, comme au bureau.
function pluginArt(plugins, plugin, kind, className) {
  const { node, show } = picture(plugin.name, className);
  const art = plugins.art(plugin.id, kind);
  if (art?.url) show(art.url, true);
  else if (art) {
    seen.set(node, () => art.load().then(show, (error) => console.warn(`Image du plugin ${plugin.id} indisponible`, error)));
    nearby.observe(node);
  }
  return node;
}

// Compte GitHub relevé à la publication : contrairement au champ « author », il ne se déclare pas.
function authorLine(plugin, publisher) {
  const version = plugin.version ? `v${plugin.version}` : null;
  if (!publisher) return h('span', { class: 'plugin-meta' }, [plugin.author, version].filter(Boolean).join(' · '));
  const { node, show } = picture(publisher, 'plugin-avatar');
  show(`https://avatars.githubusercontent.com/${publisher}?size=64`);
  return h('span', { class: 'plugin-meta' },
    h('button', { type: 'button', class: 'plugin-author', onclick: () => Browser.open({ url: `https://github.com/${publisher}`, presentationStyle: 'popover' }).catch((error) => toast(error.message, 'error')), 'aria-label': `Publié par ${publisher}, ouvrir son profil GitHub` }, node, h('span', {}, publisher)),
    version ? h('span', {}, version) : null);
}

function platformLine(plugin) {
  const both = plugin.platforms.length > 1;
  const [name, label] = both ? ['devices', 'PC et mobile'] : worksHere(plugin) ? ['phone', 'Mobile seulement'] : ['computer', 'PC seulement'];
  return h('span', { class: 'plugin-platform' }, icon(name, 16), label);
}

/* Fiche d'un plugin */

function renderPlugin(container, ctx, id) {
  const { plugins, pluginShell: shell } = ctx;
  const body = h('div', { class: 'settings-stack' });
  let controls = [];
  let disposePage = null;
  let signature = '';

  const closePage = () => {
    try {
      if (typeof disposePage === 'function') disposePage();
    } catch (error) {
      console.error(`[plugin ${id}] fermeture`, error);
    }
    disposePage = null;
  };

  const run = async (button, action) => {
    button.disabled = true;
    try {
      await action();
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      button.disabled = false;
    }
  };

  function paint() {
    const plugin = plugins.get(id);
    if (!plugin) return ctx.back();
    const page = plugin.enabled ? shell.settingsOf(id) : null;
    const tabs = plugin.enabled ? shell.tabsOf(id) : [];
    const update = plugins.updateFor(id);
    const next = JSON.stringify([plugin.enabled, plugin.error, plugin.version, plugin.params.length, Boolean(page), tabs.length, update?.version, Boolean(plugins.listing(id)), plugins.list().map((other) => other.id)]);
    if (next === signature) return undefined;
    signature = next;
    closePage();

    const knob = h('span', { class: `switch ${plugin.enabled ? 'is-on' : ''}`, 'aria-hidden': 'true' });
    const toggle = h('button', { type: 'button', class: 'setting setting-toggle', role: 'switch', 'aria-checked': String(plugin.enabled), onclick: () => run(toggle, () => plugins.setEnabled(id, !plugin.enabled)) },
      h('span', { class: 'setting-text' }, h('span', { class: 'setting-label' }, 'Activé')), knob);

    const chain = plugins.list().filter((other) => other.enabled && other.hasEffect);
    const rank = chain.findIndex((other) => other.id === id);
    const order = plugin.enabled && plugin.hasEffect && chain.length > 1 ? h('div', { class: 'setting' },
      h('span', { class: 'setting-text' }, h('span', { class: 'setting-label' }, 'Ordre'), h('span', { class: 'setting-detail' }, `Effet ${rank + 1} sur ${chain.length}`)),
      h('button', { type: 'button', class: 'chip', disabled: rank === 0, onclick: () => plugins.move(id, -1) }, 'Avant'),
      h('button', { type: 'button', class: 'chip', disabled: rank === chain.length - 1, onclick: () => plugins.move(id, 1) }, 'Après')) : null;

    controls = plugin.enabled && !page?.replacesControls ? plugin.params.map((param, index) => paramControl(plugins, plugin, param, index)) : [];
    const custom = page ? h('div', { class: 'plugin-view plugin-settings', 'data-plugin': id }) : null;
    if (page) {
      try {
        disposePage = page.render(custom);
      } catch (error) {
        console.error(`[plugin ${id}]`, error);
        custom.replaceChildren(h('p', { class: 'settings-hint plugin-crash' }, 'Les réglages de ce plugin ont planté.'));
      }
    }

    const updateButton = update ? h('button', { type: 'button', class: 'chip', onclick: () => run(updateButton, async () => {
      await plugins.install(update);
      toast(`${plugin.name} mis à jour`);
    }) }, `Mettre à jour (${update.version})`) : null;

    const listing = plugins.listing(id);
    body.replaceChildren(...[
      h('div', { class: 'plugin-intro' },
        pluginArt(plugins, plugin, 'image', 'plugin-cover'),
        h('div', { class: 'plugin-intro-head' }, pluginArt(plugins, plugin, 'icon', 'plugin-mark'), h('div', { class: 'plugin-text' }, authorLine(plugin, listing?.publisher), platformLine(listing ?? plugin)))),
      h('p', { class: 'plugin-about' }, plugin.description),
      plugin.error ? h('div', { class: 'plugin-error', role: 'alert' }, icon('alert', 18), h('span', {}, `Arrêté : ${plugin.error}`)) : null,
      h('div', { class: 'settings-group' }, toggle, order,
        tabs.map((entry) => h('button', { type: 'button', class: 'setting pressable', onclick: () => shell.openTab(entry) }, h('span', { class: 'setting-text' }, h('span', { class: 'setting-label' }, `Ouvrir ${entry.title}`)), icon('chevron', 16)))),
      controls.length ? section('Réglages', h('div', { class: 'settings-group' }, controls.map((control) => control.node),
        h('div', { class: 'setting-actions plugin-reset' }, h('button', { type: 'button', class: 'chip', onclick: () => plugins.resetParams(id) }, 'Remettre à zéro')))) : null,
      page ? section(page.title, h('div', {}, page.intro ? h('p', { class: 'plugin-about' }, page.intro) : null, custom)) : null,
      h('div', { class: 'plugin-actions' }, updateButton,
        h('button', { type: 'button', class: 'chip is-danger', onclick: async () => {
          if (!await confirmSheet({ title: `Supprimer ${plugin.name} ?`, message: 'Tu pourras le réinstaller depuis la Boutique.', confirmLabel: 'Supprimer' })) return;
          await plugins.remove(id).catch((error) => toast(error.message, 'error'));
        } }, 'Supprimer')),
    ].filter(Boolean));
    return undefined;
  }

  const onParam = ({ detail }) => { if (detail.id === id) controls[detail.index]?.show(detail.value); };
  container.append(pageHeader(plugins.get(id)?.name ?? 'Plugin', { onBack: ctx.back }), body);
  plugins.addEventListener('change', paint);
  plugins.addEventListener('param', onParam);
  shell.changes.addEventListener('change', paint);
  paint();
  return () => {
    plugins.removeEventListener('change', paint);
    plugins.removeEventListener('param', onParam);
    shell.changes.removeEventListener('change', paint);
    closePage();
  };
}

/* Liste et Boutique */

function storeCard(plugins, entry, actions, index) {
  return stagger(h('article', { class: 'store-card' },
    pluginArt(plugins, entry, 'image', 'plugin-cover'),
    h('div', { class: 'store-card-head' }, pluginArt(plugins, entry, 'icon', 'plugin-mark'),
      h('div', { class: 'plugin-text' }, h('h3', { class: 'plugin-name' }, entry.name), authorLine(entry, entry.publisher))),
    h('p', { class: 'store-card-about' }, entry.description),
    h('div', { class: 'store-card-foot' }, actions, platformLine(entry))), index);
}

function storeSkeleton() {
  return h('div', { class: 'store-list', 'aria-hidden': 'true' }, Array.from({ length: 4 }, () => h('div', { class: 'store-card is-skeleton' }, h('span', { class: 'plugin-cover' }),
    h('div', { class: 'store-card-head' }, h('span', { class: 'plugin-mark' }), h('span', { class: 'store-bone' })), h('span', { class: 'store-bone is-wide' }))));
}

function pluginRow(plugins, plugin, { detail, trailing, onclick }, index) {
  return stagger(h('div', { class: 'plugin-row' },
    h(onclick ? 'button' : 'div', { class: `plugin-main ${onclick ? 'pressable' : ''}`, ...(onclick ? { type: 'button', onclick } : {}) },
      pluginArt(plugins, plugin, 'icon', 'plugin-mark'),
      h('span', { class: 'plugin-text' }, h('span', { class: 'plugin-name' }, plugin.name), h('span', { class: 'plugin-detail' }, detail))),
    trailing), index);
}

export function renderPlugins(container, ctx, { tab: initial = null } = {}) {
  const { plugins, pluginShell: shell } = ctx;
  let tab = initial ?? (plugins.list().length ? 'installed' : 'store');
  let query = '';
  let catalog = null;
  let failure = null;
  let alive = true;
  const busy = new Set();
  const body = h('div', { class: 'plugin-body' });
  const tabButtons = [['installed', 'Installés'], ['store', 'Boutique']].map(([id, label]) => h('button', { type: 'button', class: 'chip', role: 'tab', onclick: () => select(id) }, label));
  const search = h('input', { type: 'search', class: 'field-input plugin-search', placeholder: 'Chercher un plugin', 'aria-label': 'Chercher un plugin', autocomplete: 'off', oninput: () => { query = plain(search.value.trim()); paint(); } });

  function select(id) {
    tab = id;
    paint();
    if (tab === 'store' && !catalog) load();
  }

  async function load(fresh = false) {
    failure = null;
    catalog = null;
    paint();
    try {
      catalog = await plugins.fetchCatalog(fresh);
    } catch (error) {
      failure = error;
    }
    if (alive) paint();
  }

  async function install(entry) {
    if (busy.has(entry.id)) return;
    busy.add(entry.id);
    paint();
    try {
      const plugin = await plugins.install(entry);
      toast(plugin.error ? `${plugin.name} installé, mais arrêté : ${plugin.error}` : `${plugin.name} installé`, plugin.error ? 'error' : undefined);
    } catch (error) {
      toast(error.message, 'error');
    } finally {
      busy.delete(entry.id);
      if (alive) paint();
    }
  }

  function installed() {
    const list = plugins.list();
    if (!list.length) return [emptyState('Aucun plugin installé. La Boutique en propose des gratuits.', 'mixer')];
    const pages = shell.tabsOf();
    return [
      pages.length ? h('div', { class: 'plugin-tabs' }, pages.map((entry) => h('button', { type: 'button', class: 'chip', onclick: () => shell.openTab(entry) }, entry.iconNode(16), entry.title))) : null,
      h('div', { class: 'plugin-list' }, list.map((plugin, index) => {
        const status = plugin.error ? 'Arrêté : erreur' : plugins.updateFor(plugin.id) ? 'Mise à jour disponible' : kindsOf(plugin).map((kind) => KIND_LABELS[kind]).join(' · ');
        const knob = h('span', { class: `switch ${plugin.enabled ? 'is-on' : ''}`, 'aria-hidden': 'true' });
        const toggle = h('button', { type: 'button', class: 'plugin-switch', role: 'switch', 'aria-checked': String(plugin.enabled), 'aria-label': `Activer ${plugin.name}`, onclick: () => {
          toggle.disabled = true;
          plugins.setEnabled(plugin.id, !plugin.enabled).catch((error) => toast(error.message, 'error'));
        } }, knob);
        return pluginRow(plugins, plugin, { detail: status, trailing: toggle, onclick: () => ctx.pushHere(renderPlugin, plugin.id) }, index);
      })),
    ].filter(Boolean);
  }

  function store() {
    if (failure) return [errorState(failure, () => load(true))];
    if (!catalog) return [storeSkeleton()];
    // Ce qui ne marche que sur PC reste visible, après le reste.
    const found = [...catalog].sort((a, b) => worksHere(b) - worksHere(a)).filter((entry) => !query || plain(`${entry.name} ${entry.description} ${entry.author} ${entry.publisher ?? ''}`).includes(query));
    if (!found.length) return [emptyState(query ? 'Aucun plugin ne correspond.' : 'La Boutique est vide.', 'search')];
    return [h('div', { class: 'store-list' }, found.map((entry, index) => {
      const mine = plugins.get(entry.id);
      const update = plugins.updateFor(entry.id);
      const waiting = busy.has(entry.id);
      const label = waiting ? 'Installation…' : update ? 'Mettre à jour' : 'Installer';
      const here = worksHere(entry);
      const actions = [
        here && (waiting || update || !mine) ? h('button', { type: 'button', class: 'chip store-action', disabled: waiting, 'aria-label': `${label} ${entry.name}`, onclick: () => install(entry) }, label) : null,
        mine && !waiting ? h('button', { type: 'button', class: 'chip', 'aria-label': `Modifier ${entry.name}`, onclick: () => ctx.pushHere(renderPlugin, entry.id) }, icon('sliders', 16), 'Modifier') : null,
        mine && !update && !waiting ? h('span', { class: 'store-installed' }, icon('check', 16), 'Installé') : null,
      ].filter(Boolean);
      return storeCard(plugins, entry, actions, index);
    })), nativePlayback ? null : h('p', { class: 'plugin-about' }, 'Sur Android, les effets de plugins ne s’appliquent pas aux podcasts.')].filter(Boolean);
  }

  function paint() {
    tabButtons.forEach((button, index) => button.setAttribute('aria-selected', String((index === 0) === (tab === 'installed'))));
    tabButtons.forEach((button) => button.setAttribute('aria-pressed', button.getAttribute('aria-selected')));
    search.hidden = tab !== 'store' || !catalog;
    body.replaceChildren(...(tab === 'installed' ? installed() : store()));
  }

  container.append(pageHeader('Plugins', { onBack: ctx.back }), h('div', { class: 'plugin-head', role: 'tablist', 'aria-label': 'Plugins' }, tabButtons), search, body);
  plugins.addEventListener('change', paint);
  shell.changes.addEventListener('change', paint);
  select(tab);
  // Le catalogue complète aussi les plugins installés (icône, auteur) ; sans réseau, ils restent tels quels.
  if (tab === 'installed' && plugins.list().length) plugins.fetchCatalog().then((list) => { catalog = list; }, (error) => console.warn('Catalogue des plugins indisponible', error));
  return () => {
    alive = false;
    plugins.removeEventListener('change', paint);
    shell.changes.removeEventListener('change', paint);
  };
}
