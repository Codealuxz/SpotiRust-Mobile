import { h, icon, toast, createScale } from '../ui.js';
import { THUMB_STYLES, THUMB_TINTS, THUMB_TINT_LABELS, THUMB_SIZES, THUMB_BASES, THUMB_SEED_MAX } from '../lib/thumb-fx.js';
import { DEFAULT_THUMB, canSendCovers, loadThumbs, readThumb, readThumbImage, writeThumb, styledCover, sendCover } from '../lib/thumbs.js';
import { LIKED_ID } from '../lib/folders.js';
import { likedCover } from './common.js';
import { openSheet } from './sheet.js';

// Choix de miniature du bureau (thumb-picker.js), posé en feuille.
const PREVIEW_SIZE = 164;
const STYLE_SIZE = 40;
const IMAGE_SIZE = 640;
const IMAGE_QUALITY = 0.86;
const IMAGE_MAX_BYTES = 25 * 1024 * 1024;
const BASE_LABELS = { cover: 'Pochette', noise: 'Aléatoire', image: 'Image' };
const STYLE_LABELS = { original: 'Originale', dither: 'Trame', pixel: 'Pixel', dots: 'Points', lines: 'Lignes', aura: 'Aura' };
// La mosaïque et l'aura gardent les couleurs de l'image : la teinte ne les concerne pas.
const TINTED_STYLES = ['dither', 'dots', 'lines'];
const REROLL_LABEL = 'Tirer un autre fond';

const randomSeed = () => Math.floor(Math.random() * (THUMB_SEED_MAX + 1));

const report = (error) => {
  console.error(error);
  toast(error.message, 'error');
};

function readFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener('load', () => resolve(reader.result));
    reader.addEventListener('error', () => reject(new Error('Fichier illisible.')));
    reader.readAsDataURL(file);
  });
}

// Recadre au centre en carré et réduit en JPEG. Lu en data: et non en blob:, que la CSP de l'app refuse.
async function squareImage(file) {
  // Android ne donne pas toujours le type : le décodage tranche.
  if ((file.type && !file.type.startsWith('image/')) || file.size > IMAGE_MAX_BYTES) throw new Error('Choisis une image de 25 Mo au plus.');
  const image = new Image();
  image.src = await readFile(file);
  await image.decode().catch(() => { throw new Error('Ce format d’image n’est pas pris en charge.'); });
  const side = Math.min(image.naturalWidth, image.naturalHeight);
  if (!side) throw new Error('Image vide.');
  const canvas = h('canvas', { width: IMAGE_SIZE, height: IMAGE_SIZE });
  const context = canvas.getContext('2d');
  context.imageSmoothingQuality = 'high';
  context.drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2, side, side, 0, 0, IMAGE_SIZE, IMAGE_SIZE);
  return canvas.toDataURL('image/jpeg', IMAGE_QUALITY);
}

const pressable = (className, onclick, attrs, ...children) => h('button', { class: className, type: 'button', 'aria-pressed': 'false', onclick, ...attrs }, children);
const press = (button, on) => button.setAttribute('aria-pressed', String(on));

async function apply(playlist, pref, upload) {
  const { image, ...kept } = pref;
  try {
    await writeThumb(playlist.id, kept, image);
    toast('Miniature mise à jour');
    if (!upload) return;
    await sendCover(playlist, pref);
    toast('Pochette envoyée sur Spotify');
  } catch (error) {
    report(error);
  }
}

// `own` : playlist à soi, la seule dont Spotify laisse changer la pochette.
export async function openThumbPicker(playlist, { own = false } = {}) {
  let stored = null;
  try {
    await loadThumbs();
    if (readThumb(playlist.id)?.base === 'image') stored = await readThumbImage(playlist.id);
  } catch (error) {
    report(error);
    return;
  }
  const pref = { ...DEFAULT_THUMB, ...readThumb(playlist.id), image: stored };
  if (pref.base === 'image' && !stored) pref.base = 'cover';
  const canUpload = canSendCovers && own && playlist.id !== LIKED_ID;
  // Décoché au départ : l'envoi remplace la pochette sur Spotify sans retour possible.
  let upload = false;
  const original = (size) => (playlist.id === LIKED_ID ? () => likedCover({ size }) : undefined);
  const draw = (choice, size) => styledCover(playlist, choice, { size }, original(size));

  const preview = h('div', { class: 'thumb-preview' });
  const imageError = h('p', { class: 'sheet-error', role: 'alert', hidden: true });
  const file = h('input', { type: 'file', accept: 'image/*', hidden: true, onchange: async () => {
    const [chosen] = file.files ?? [];
    file.value = '';
    if (!chosen) return;
    imageError.hidden = true;
    try {
      change({ base: 'image', image: await squareImage(chosen), stamp: Date.now() });
    } catch (error) {
      console.warn('Miniature : image refusée', error);
      imageError.textContent = error.message;
      imageError.hidden = false;
    }
  } });
  const reroll = h('button', { class: 'thumb-reroll pressable', type: 'button', 'aria-label': REROLL_LABEL, onclick: () => change({ seed: randomSeed() }) }, icon('dice', 20));

  // « Image » rouvre le choix d'une photo à chaque appui : c'est aussi la façon d'en changer.
  function pickBase(base) {
    if (base === 'image' && (!pref.image || pref.base === 'image')) file.click();
    else change(base === 'noise' && pref.base !== 'noise' ? { base, seed: randomSeed() } : { base });
  }

  const bases = THUMB_BASES.map((base) => pressable('thumb-segment', () => pickBase(base), {}, BASE_LABELS[base]));
  const styles = THUMB_STYLES.map((style) => {
    const art = h('span', { class: 'thumb-style-art' });
    return { style, art, node: pressable('thumb-style', () => change({ style }), {}, art, h('span', { class: 'thumb-style-name' }, STYLE_LABELS[style])) };
  });
  const tints = THUMB_TINTS.map((color, tint) => pressable('thumb-tint', () => change({ tint }), { 'aria-label': THUMB_TINT_LABELS[tint], style: color ? `--tint:${color}` : null }, color ? null : icon('image', 16)));
  const size = createScale({ value: pref.size, min: 1, max: THUMB_SIZES, step: 1, label: 'Taille du motif', onChange: (value) => { if (value !== pref.size) change({ size: value }); } });
  const sizeGroup = h('div', { class: 'thumb-group' }, h('span', { class: 'sheet-label' }, 'Taille du motif'), size.node);
  const tintGroup = h('div', { class: 'thumb-group', role: 'group', 'aria-label': 'Teinte' }, h('span', { class: 'sheet-label' }, 'Teinte'), h('div', { class: 'thumb-tints' }, tints));
  const track = h('span', { class: 'switch', 'aria-hidden': 'true' });
  const sender = h('button', { class: 'thumb-send', type: 'button', role: 'switch', onclick: () => { upload = !upload; show(); } },
    h('span', { class: 'thumb-send-text' }, h('span', { class: 'thumb-send-title' }, 'Remplacer aussi sur Spotify'), h('span', { class: 'thumb-hint' }, 'Définitif : la pochette actuelle de la playlist y est perdue.')),
    track);
  let shownStyles = null;

  function show() {
    preview.replaceChildren(draw(pref, PREVIEW_SIZE), reroll);
    reroll.hidden = pref.base !== 'noise';
    bases.forEach((button, index) => press(button, THUMB_BASES[index] === pref.base));
    // Les vignettes de style ne sont redessinées que si autre chose que le style a changé.
    const key = [pref.base, pref.seed, pref.size, pref.tint, pref.stamp].join(' ');
    for (const entry of styles) {
      press(entry.node, entry.style === pref.style);
      if (key !== shownStyles) entry.art.replaceChildren(draw({ ...pref, style: entry.style }, STYLE_SIZE));
    }
    shownStyles = key;
    const tinted = TINTED_STYLES.includes(pref.style);
    tints.forEach((button, tint) => {
      press(button, tint === pref.tint);
      button.disabled = !tinted;
    });
    tintGroup.classList.toggle('is-off', !tinted);
    size.setDisabled(pref.style === 'original');
    sizeGroup.classList.toggle('is-off', pref.style === 'original');
    const untouched = pref.style === 'original' && pref.base === 'cover';
    sender.disabled = untouched;
    sender.setAttribute('aria-checked', String(upload && !untouched));
    track.classList.toggle('is-on', upload && !untouched);
  }

  function change(patch) {
    Object.assign(pref, patch);
    show();
  }

  show();
  const sheet = openSheet('Changer la miniature', h('div', { class: 'thumb-picker' },
    preview,
    h('div', { class: 'thumb-segments', role: 'group', 'aria-label': 'Image de départ' }, bases),
    file,
    imageError,
    h('div', { class: 'thumb-group', role: 'group', 'aria-label': 'Style' }, h('span', { class: 'sheet-label' }, 'Style'), h('div', { class: 'thumb-styles' }, styles.map((entry) => entry.node))),
    sizeGroup,
    tintGroup,
    canUpload ? sender : h('p', { class: 'thumb-hint' }, 'Visible dans SpotiRust seulement, sur ce téléphone.'),
    h('button', { class: 'btn', type: 'button', onclick: () => { sheet.close(); apply(playlist, { ...pref }, canUpload && upload && !sender.disabled); } }, 'Appliquer')));
}
