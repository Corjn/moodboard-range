// Script headless : il tourne en fond tant que le board est ouvert.
// Il ouvre le panneau quand on clique sur l'icône de l'app, fait tourner le
// moteur de rangement, et exécute les commandes envoyées par le panneau.

import * as engine from './engine.js';
import { setThrottleListener } from './rate-limiter.js';
import { CHANNEL_NAME } from './channel.js';

const channel = new BroadcastChannel(CHANNEL_NAME);

engine.setStateListener(() => channel.postMessage({ type: 'state-changed' }));

let lastThrottleNotice = 0;
setThrottleListener((waitMs) => {
  if (Date.now() - lastThrottleNotice < 30000) return;
  lastThrottleNotice = Date.now();
  miro.board.notifications
    .showInfo(`Moodboard rangé : quota Miro atteint, reprise dans ${Math.ceil(waitMs / 1000)} s`)
    .catch(() => {});
});

channel.onmessage = async (event) => {
  const message = event.data;
  if (message.type === 'ping') {
    channel.postMessage({ type: 'pong' });
  } else if (message.type === 'command') {
    try {
      const data = await engine.executeCommand(message.command, message.args);
      channel.postMessage({ type: 'result', requestId: message.requestId, ok: true, data });
    } catch (error) {
      engine.debugLog('commande en échec', message.command, error.message);
      channel.postMessage({ type: 'result', requestId: message.requestId, ok: false, error: error.message });
    }
  }
};

miro.board.ui.on('icon:click', async () => {
  await miro.board.ui.openPanel({ url: new URL('panel.html', location.href).href });
});

engine.debugLog('headless démarre');
try {
  await engine.loadState();
} catch (error) {
  engine.debugLog('chargement en échec', error.message, error.stack || '');
}
engine.startListening();
engine.debugLog('headless prêt');
await engine.upgradeOldMoodboards();
