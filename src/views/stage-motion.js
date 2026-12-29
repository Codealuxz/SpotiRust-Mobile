// Mouvements du lecteur couché : pochette qui se retourne, texte qui se fond dans le suivant, passage d'une disposition à l'autre.
const EASE = 'cubic-bezier(.22, 1, .36, 1)';
const FLIP_OUT_MS = 210;
const FLIP_IN_MS = 380;
const FLIP_DIP = 0.94;
const MORPH_MS = 620;
const TEXT_MS = 420;
const TEXT_BLUR = 'blur(10px)';
// Une pochette lente à charger ne retient pas le retournement plus longtemps.
const COVER_WAIT_MS = 900;
const SWAP_WAIT_MS = 200;

const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const settled = (animation) => animation.finished.catch(() => {});
const turn = (degrees, scale = 1) => `perspective(900px) rotateY(${degrees}deg) scale(${scale})`;

export const canMove = () => !reducedMotion.matches && !document.hidden;

function coverReady(url) {
  if (!url) return Promise.resolve();
  const image = new Image();
  image.src = url;
  // Une image refusée se voit au moment de l'afficher : elle ne bloque rien ici.
  return Promise.race([image.decode().catch(() => {}), pause(COVER_WAIT_MS)]);
}

// `swap` pose la pochette du dernier titre demandé. Les appuis rapides sur « suivant » ne donnent qu'un retournement.
export function createFlip(card, swap) {
  let latest = 0;
  let queue = Promise.resolve();
  async function flip(token, url, direction) {
    await coverReady(url);
    if (token !== latest) return;
    const out = card.animate([{ transform: turn(0) }, { transform: turn(-90 * direction, FLIP_DIP) }], { duration: FLIP_OUT_MS, easing: 'cubic-bezier(.55, 0, .85, .4)', fill: 'forwards' });
    await settled(out);
    await Promise.race([Promise.resolve(swap()).catch(() => {}), pause(SWAP_WAIT_MS)]);
    const back = card.animate([{ transform: turn(90 * direction, FLIP_DIP) }, { transform: turn(0) }], { duration: FLIP_IN_MS, easing: EASE });
    out.cancel();
    await settled(back);
  }
  return {
    run(url, direction) {
      const token = ++latest;
      queue = queue.then(() => flip(token, url, direction)).catch((error) => {
        console.warn('Pochette non retournée', error);
        swap();
      });
    },
    // La pochette est posée sans mouvement : un retournement encore en attente n'a plus lieu d'être.
    skip() { latest += 1; },
    done: () => queue,
  };
}

// L'ancien texte part en flou pendant que le nouveau se forme à la même place.
export function morphText(node, update) {
  node.parentElement.querySelectorAll('.np-ghost').forEach((ghost) => ghost.remove());
  const ghost = node.cloneNode(true);
  ghost.classList.add('np-ghost');
  ghost.inert = true;
  ghost.setAttribute('aria-hidden', 'true');
  ghost.style.cssText = `left:${node.offsetLeft}px;top:${node.offsetTop}px;width:${node.offsetWidth}px`;
  update();
  node.after(ghost);
  settled(ghost.animate([{ opacity: 1, filter: 'blur(0)', transform: 'none' }, { opacity: 0, filter: TEXT_BLUR, transform: 'scale(1.04)' }], { duration: TEXT_MS * 0.7, easing: 'ease-out', fill: 'forwards' })).then(() => ghost.remove());
  node.animate([{ opacity: 0, filter: TEXT_BLUR, transform: 'scale(.97)' }, { opacity: 1, filter: 'blur(0)', transform: 'none' }], { duration: TEXT_MS, delay: TEXT_MS * 0.2, easing: EASE, fill: 'backwards' });
}

// La pochette glisse et change de taille. Les commandes s'effacent près de leur ancienne place et reviennent près de la nouvelle :
// en traversant l'écran, elles passeraient par-dessus la pochette et les paroles.
const DRIFT_PX = 28;
const toward = (distance) => Math.max(-DRIFT_PX, Math.min(DRIFT_PX, distance));

export function createMorph(root, { art, blocks, lyrics }) {
  let running = [];
  let latest = 0;
  return function morph(change) {
    const nodes = [art, ...blocks, lyrics];
    const before = nodes.map((node) => node.getBoundingClientRect());
    running.forEach((animation) => animation.cancel());
    change();
    const token = ++latest;
    root.classList.add('np-morphing');
    const timing = { duration: MORPH_MS, easing: EASE };
    running = nodes.flatMap((node, index) => {
      const from = before[index];
      const to = node.getBoundingClientRect();
      if (!to.width) return [];
      if (!from.width || node === lyrics) return [node.animate([{ opacity: 0 }, { opacity: 1 }], { ...timing, delay: MORPH_MS * 0.4, fill: 'backwards' })];
      if (node !== art) {
        const dx = from.left - to.left;
        const dy = from.top - to.top;
        return [node.animate([
          { offset: 0, opacity: 1, transform: `translate(${dx}px, ${dy}px)`, easing: 'ease-in' },
          { offset: 0.28, opacity: 0, transform: `translate(${dx - toward(dx)}px, ${dy - toward(dy)}px)`, easing: 'step-end' },
          { offset: 0.38, opacity: 0, transform: `translate(${toward(dx)}px, ${toward(dy)}px)`, easing: EASE },
          { offset: 1, opacity: 1, transform: 'none' },
        ], { duration: MORPH_MS })];
      }
      const rest = getComputedStyle(node).transform;
      const base = rest === 'none' ? '' : rest;
      const dx = from.left + from.width / 2 - to.left - to.width / 2;
      const dy = from.top + from.height / 2 - to.top - to.height / 2;
      return [node.animate([{ transform: `translate(${dx}px, ${dy}px) scale(${from.width / to.width}) ${base}` }, { transform: `translate(0px, 0px) scale(1) ${base}` }], timing)];
    });
    Promise.all(running.map(settled)).then(() => { if (token === latest) root.classList.remove('np-morphing'); });
  };
}
