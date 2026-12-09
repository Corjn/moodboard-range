// Canal de discussion entre le panneau et le script headless.
// Les deux pages viennent du même site, elles peuvent donc se parler avec un
// BroadcastChannel (une messagerie du navigateur entre onglets et iframes).

export const CHANNEL_NAME = 'moodboard-range';

export function createCommandSender() {
  const channel = new BroadcastChannel(CHANNEL_NAME);
  const waitingRequests = new Map();
  const stateListeners = [];
  let pongReceived = null;

  channel.onmessage = (event) => {
    const message = event.data;
    if (message.type === 'result' && waitingRequests.has(message.requestId)) {
      const { resolve, reject } = waitingRequests.get(message.requestId);
      waitingRequests.delete(message.requestId);
      if (message.ok) resolve(message.data);
      else reject(new Error(message.error));
    } else if (message.type === 'state-changed') {
      for (const listener of stateListeners) listener();
    } else if (message.type === 'pong' && pongReceived) {
      pongReceived();
    }
  };

  return {
    // Le script headless répond-il ?
    ping(timeoutMs = 1500) {
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(false), timeoutMs);
        pongReceived = () => {
          clearTimeout(timer);
          resolve(true);
        };
        channel.postMessage({ type: 'ping' });
      });
    },
    send(command, args) {
      const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      return new Promise((resolve, reject) => {
        waitingRequests.set(requestId, { resolve, reject });
        channel.postMessage({ type: 'command', requestId, command, args });
      });
    },
    onStateChanged(listener) {
      stateListeners.push(listener);
    },
  };
}
