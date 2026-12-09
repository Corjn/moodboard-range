// Limiteur de quota.
// Miro accorde 100 000 crédits par minute à une app. Déplacer ou
// redimensionner une image coûte 500 crédits, la plupart des autres appels 50.
// Avant chaque appel, on "dépense" son coût ici : si on approche la limite,
// on attend que des crédits se libèrent au lieu de recevoir une erreur.

export const COST_IMAGE = 500;
export const COST_ITEM = 50;
export const COST_GET = 500;

const creditsPerMinute = 92000; // petite marge de sécurité sous les 100 000
const windowMs = 60000;
const spentCredits = []; // [{ time, cost }]

let onThrottle = null;
export function setThrottleListener(listener) {
  onThrottle = listener;
}

function creditsSpentInWindow(now) {
  while (spentCredits.length > 0 && now - spentCredits[0].time > windowMs) spentCredits.shift();
  return spentCredits.reduce((total, entry) => total + entry.cost, 0);
}

export async function spendCredits(cost) {
  for (;;) {
    const now = Date.now();
    if (creditsSpentInWindow(now) + cost <= creditsPerMinute) {
      spentCredits.push({ time: now, cost });
      return;
    }
    const waitMs = windowMs - (now - spentCredits[0].time) + 50;
    if (onThrottle) onThrottle(waitMs);
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
}

// Pour le journal : crédits dépensés sur la dernière minute.
export function creditsSpentLastMinute() {
  return creditsSpentInWindow(Date.now());
}
