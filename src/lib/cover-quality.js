// Mêmes clé et valeurs que SpotiRust bureau (app/ui/js/dom.js), pour que la sauvegarde des réglages passe de l'un à l'autre.
const STORAGE_KEY = 'spotirust.hdCovers';
const MAX_KNOWN = 6000;
// Vignettes dont la taille vient du CSS et n'est pas donnée à cover().
const CLASS_SIZES = [['track-cover', 38], ['tile-cover', 60], ['card-cover', 132]];

// Les objets de l'app ne gardent que la plus grande adresse ; les autres tailles annoncées par Spotify sont retenues ici.
const variants = new Map();

function readStored() {
  try {
    return localStorage.getItem(STORAGE_KEY) === '1';
  } catch (error) {
    console.warn('Réglage des pochettes illisible', error);
    return false;
  }
}

let hd = readStored();

export const hdCoversEnabled = () => hd;

export function setHdCovers(on) {
  hd = Boolean(on);
  try {
    localStorage.setItem(STORAGE_KEY, hd ? '1' : '0');
  } catch (error) {
    console.warn('Réglage des pochettes non gardé', error);
  }
}

// Renvoie la plus grande image et retient les autres.
export function largestImage(images) {
  const list = (images ?? []).filter((image) => image?.url);
  if (!list.length) return null;
  const largest = list.reduce((best, image) => ((image.width ?? 0) > (best.width ?? 0) ? image : best));
  const sized = list.filter((image) => image.width > 0).sort((a, b) => a.width - b.width);
  if (sized.length > 1 && !variants.has(largest.url)) {
    if (variants.size >= MAX_KNOWN) variants.delete(variants.keys().next().value);
    variants.set(largest.url, sized);
  }
  return largest.url;
}

export function coverUrl(url, { size = null, className = '' } = {}) {
  const known = hd ? null : variants.get(url);
  const shown = size ?? CLASS_SIZES.find(([name]) => className.includes(name))?.[1];
  if (!known || !shown) return url;
  const needed = shown * (globalThis.devicePixelRatio || 1);
  return known.find((image) => image.width >= needed)?.url ?? url;
}
