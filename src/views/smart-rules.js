import { toast } from '../ui.js';
import { createPlaylist } from '../lib/spotify.js';
import { STYLES } from '../lib/genres.js';
import { defaultRules, forgottenRules, cleanRules, defineSmart, forgetSmart, fillSmart, smartOf, SMART_DESCRIPTION, FORGOTTEN_NAME, LIMITS, ADDED_WITHIN, ORDERS } from '../lib/smart.js';
import { promptSheet, confirmSheet } from './sheet.js';

// Règles d'une playlist intelligente : mêmes champs et mêmes textes que la fenêtre du bureau.
const MAX_PLAYLIST_NAME = 100;
const SMART_NAME = 'Ma playlist intelligente';
const PARTIAL_NOTE = '. Des styles manquent encore, la prochaine mise à jour complétera';

const report = (error) => {
  console.error(error);
  toast(error.message, 'error');
};

function ruleFields(rules) {
  const order = { name: 'order', label: 'Ordre', value: rules.order, options: ORDERS.map((entry) => ({ value: entry.id, label: entry.label })) };
  const limit = { name: 'limit', label: 'Nombre de titres', value: rules.limit, options: LIMITS.map((count) => ({ value: count, label: `${count} titres` })) };
  if (rules.forgotten) return [order, limit];
  const year = (name, label) => ({ name, label, value: rules[name] || '', placeholder: 'Année', inputMode: 'numeric', maxLength: 4 });
  return [
    { name: 'style', label: 'Style', value: rules.style, options: [{ value: '', label: 'Tous les styles' }, ...STYLES.map((style) => ({ value: style.id, label: style.label }))] },
    { name: 'artist', label: 'Artiste (facultatif)', value: rules.artist, placeholder: 'Une partie du nom', maxLength: 80 },
    year('yearFrom', 'Sortis à partir de'),
    year('yearTo', 'Jusqu’à'),
    { name: 'addedDays', label: 'Likés pendant', value: rules.addedDays, options: ADDED_WITHIN.map((entry) => ({ value: entry.days, label: entry.label })) },
    order,
    limit,
  ];
}

async function fill(playlist) {
  try {
    const { count, partial } = await fillSmart(playlist.id);
    const summary = count ? `${count} titre${count > 1 ? 's' : ''} dans « ${playlist.name} »` : 'Aucun titre liké ne respecte ces règles pour l’instant';
    toast(partial ? `${summary}${PARTIAL_NOTE}` : summary);
  } catch (error) {
    report(error);
  }
}

// `onCreated` : appelé dès que la playlist existe, avant son remplissage, dont l'avancée s'affiche sur sa page.
export async function createSmart(ctx, { forgotten = false, onCreated } = {}) {
  const rules = forgotten ? forgottenRules() : defaultRules();
  const values = await promptSheet({
    title: forgotten ? FORGOTTEN_NAME : 'Playlist intelligente',
    message: forgotten
      ? 'Des titres likés depuis plus de deux mois, que tu n’as pas écoutés depuis trois mois, sur ce téléphone ou sur ListenBrainz. Renouvelés chaque jour.'
      : 'Choisis les règles : la playlist se remplit avec tes titres likés qui les respectent, et se remet à jour chaque jour.',
    fields: [{ name: 'name', label: 'Nom', value: forgotten ? FORGOTTEN_NAME : SMART_NAME, required: true, maxLength: MAX_PLAYLIST_NAME }, ...ruleFields(rules)],
    confirmLabel: 'Créer',
  });
  if (!values) return;
  try {
    const playlist = await createPlaylist({ name: values.name, description: SMART_DESCRIPTION });
    await defineSmart(playlist.id, cleanRules({ ...rules, ...values }));
    onCreated?.();
    const filling = fill(playlist);
    ctx.open(playlist);
    await filling;
  } catch (error) {
    report(error);
  }
}

export const refreshSmart = (playlist) => fill(playlist);

export async function editSmart(playlist) {
  const entry = smartOf(playlist.id);
  if (!entry) return;
  const values = await promptSheet({ title: 'Règles de la playlist', fields: ruleFields(entry.rules), confirmLabel: 'Appliquer' });
  if (!values) return;
  try {
    await defineSmart(playlist.id, cleanRules({ ...entry.rules, ...values }));
  } catch (error) {
    report(error);
    return;
  }
  await fill(playlist);
}

export async function stopSmart(playlist) {
  const confirmed = await confirmSheet({
    title: 'Ne plus mettre à jour ?',
    message: `Les règles de « ${playlist.name} » seront oubliées. La playlist et ses titres restent tels quels.`,
    confirmLabel: 'Ne plus mettre à jour',
  });
  if (!confirmed) return;
  try {
    await forgetSmart(playlist.id);
    toast('La playlist ne sera plus mise à jour');
  } catch (error) {
    report(error);
  }
}
