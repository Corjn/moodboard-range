// Sonde : écoute tous les événements Miro utiles à l'app et les écrit dans
// un journal, pour vérifier sur un vrai board ce que la doc ne dit pas.

const journalElement = document.getElementById('journal');
const journalLines = [];
const startTime = Date.now();

// Éléments modifiés par la sonde elle-même : id -> heure de l'envoi.
// Sert à savoir si Miro renvoie un événement pour nos propres modifications.
const ownChanges = new Map();
const ownChangeWindowMs = 4000;

function elapsedSeconds() {
  return ((Date.now() - startTime) / 1000).toFixed(1).padStart(6, ' ');
}

function writeToJournal(text) {
  const line = `${elapsedSeconds()}s  ${text}`;
  journalLines.push(line);
  const lineElement = document.createElement('div');
  lineElement.textContent = line;
  journalElement.appendChild(lineElement);
  journalElement.scrollTop = journalElement.scrollHeight;
  // Copie vers le serveur local (fichier journal-sonde.log), sans bloquer.
  fetch('/journal', { method: 'POST', body: line, keepalive: true }).catch(() => {});
}

function shortId(id) {
  return id ? `…${String(id).slice(-6)}` : 'aucun';
}

function round(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 10) / 10 : value;
}

function describeItem(item) {
  const parts = [
    `${item.type} ${shortId(item.id)}`,
    `parent=${shortId(item.parentId)}`,
    `rel=${item.relativeTo ?? '?'}`,
    `x=${round(item.x)} y=${round(item.y)}`,
    `l=${round(item.width)} h=${round(item.height)}`,
  ];
  if (item.type === 'text') parts.push(`texte=${(item.content || '').length} car.`);
  if (item.type === 'frame') parts.push(`enfants=${(item.childrenIds || []).length}`);
  if (item.modifiedBy) parts.push(`par=${shortId(item.modifiedBy)}`);
  const sentAt = ownChanges.get(item.id);
  if (sentAt && Date.now() - sentAt < ownChangeWindowMs) parts.push('<< MODIF DE LA SONDE');
  return parts.join(' ');
}

function logEvent(eventName, items) {
  writeToJournal(`[${eventName}] ${items.length} élément(s)`);
  for (const item of items) writeToJournal(`    ${describeItem(item)}`);
}

// --- Écoute des événements -------------------------------------------------

miro.board.ui.on('items:create', (event) => logEvent('items:create', event.items));
miro.board.ui.on('experimental:items:update', (event) =>
  logEvent('experimental:items:update', event.items),
);
miro.board.ui.on('items:delete', (event) => logEvent('items:delete', event.items));
miro.board.ui.on('selection:update', (event) => logEvent('selection:update', event.items));

// --- Actions de test ---------------------------------------------------------

const testActions = {
  // Crée deux frames (ligne A et ligne B), chacune avec un texte dedans.
  async creerLignes() {
    const frameWidth = 1400;
    const frameHeight = 420;
    const emptySpace = await miro.board.findEmptySpace({
      x: 0,
      y: 0,
      width: frameWidth,
      height: frameHeight * 2 + 60,
    });
    const topOfFirstFrame = emptySpace.y - emptySpace.height / 2;
    const createdFrames = [];

    for (const [index, letter] of ['A', 'B'].entries()) {
      const frame = await miro.board.createFrame({
        title: `Sonde – ligne ${letter}`,
        style: { fillColor: '#ffffff' },
        x: emptySpace.x,
        y: topOfFirstFrame + frameHeight / 2 + index * (frameHeight + 60),
        width: frameWidth,
        height: frameHeight,
      });
      const frameLeft = frame.x - frameWidth / 2;
      const frameTop = frame.y - frameHeight / 2;
      const titleText = await miro.board.createText({
        content: `<p>Ligne ${letter}</p>`,
        style: { fontSize: 40 },
        x: frameLeft + 32 + 180,
        y: frameTop + 32 + 30,
        width: 360,
      });
      await frame.add(titleText);
      writeToJournal(`ligne ${letter} créée : frame ${shortId(frame.id)}, texte ${shortId(titleText.id)}`);
      const textAfterAdd = await miro.board.getById(titleText.id);
      writeToJournal(`    texte après frame.add : ${describeItem(textAfterAdd)}`);
      createdFrames.push(frame);
    }
    await miro.board.viewport.zoomTo(createdFrames[0]);
  },

  // Déplace la sélection de 40 dp vers la droite, pour voir si Miro renvoie
  // un événement pour une modification faite par l'app, et si Ctrl+Z l'annule.
  async deplacerSelection() {
    const selection = await miro.board.getSelection();
    if (selection.length === 0) {
      writeToJournal('rien de sélectionné');
      return;
    }
    for (const item of selection) {
      if (typeof item.x !== 'number') continue;
      ownChanges.set(item.id, Date.now());
      item.x += 40;
      try {
        await item.sync();
        writeToJournal(`la sonde a déplacé ${item.type} ${shortId(item.id)} de +40 en x`);
      } catch (error) {
        writeToJournal(`échec du déplacement de ${shortId(item.id)} : ${error.message}`);
      }
    }
  },

  // Élargit la frame sélectionnée de 200 dp vers la droite en gardant son bord
  // gauche, pour vérifier que les enfants ne bougent pas.
  async elargirFrame() {
    const selection = await miro.board.getSelection();
    const frame = selection.find((item) => item.type === 'frame');
    if (!frame) {
      writeToJournal('aucune frame sélectionnée');
      return;
    }
    const childrenBefore = await frame.getChildren();
    writeToJournal(`avant : ${describeItem(frame)}`);
    for (const child of childrenBefore) writeToJournal(`    enfant avant : ${describeItem(child)}`);

    ownChanges.set(frame.id, Date.now());
    frame.width += 200;
    frame.x += 100;
    try {
      await frame.sync();
    } catch (error) {
      writeToJournal(`échec de l'élargissement : ${error.message}`);
      return;
    }
    const frameAfter = await miro.board.getById(frame.id);
    writeToJournal(`après : ${describeItem(frameAfter)}`);
    const childrenAfter = await frameAfter.getChildren();
    for (const child of childrenAfter) writeToJournal(`    enfant après : ${describeItem(child)}`);
  },

  // Pose des métadonnées sur chaque élément sélectionné et les relit.
  // La doc dit que c'est impossible sur une frame : on vérifie le message.
  async marquerSelection() {
    const selection = await miro.board.getSelection();
    if (selection.length === 0) {
      writeToJournal('rien de sélectionné');
      return;
    }
    for (const item of selection) {
      try {
        await item.setMetadata('sonde', { posePar: 'sonde', heure: Date.now() });
        const readBack = await item.getMetadata('sonde');
        writeToJournal(`métadonnées sur ${item.type} ${shortId(item.id)} : OK, relu ${JSON.stringify(readBack)}`);
      } catch (error) {
        writeToJournal(`métadonnées sur ${item.type} ${shortId(item.id)} : ERREUR ${error.message}`);
      }
    }
  },
};

// --- Boutons -----------------------------------------------------------------

document.getElementById('etapes').addEventListener('click', async (clickEvent) => {
  const button = clickEvent.target.closest('button');
  if (!button) return;
  const stepNumber = button.dataset.etape;
  writeToJournal(`========== étape ${stepNumber} ==========`);
  const actionName = button.dataset.action;
  if (actionName) {
    try {
      await testActions[actionName]();
    } catch (error) {
      writeToJournal(`ERREUR dans l'étape ${stepNumber} : ${error.message}`);
    }
  }
  button.closest('li').classList.add('etape-faite');
});

document.getElementById('lireSelection').addEventListener('click', async () => {
  const selection = await miro.board.getSelection();
  writeToJournal(`---- sélection : ${selection.length} élément(s)`);
  for (const item of selection) {
    writeToJournal(`    ${describeItem(item)}`);
    if (item.type !== 'frame' && typeof item.getMetadata === 'function') {
      try {
        const metadata = await item.getMetadata();
        writeToJournal(`        métadonnées : ${JSON.stringify(metadata)}`);
      } catch (error) {
        writeToJournal(`        métadonnées illisibles : ${error.message}`);
      }
    }
  }
});

document.getElementById('copierJournal').addEventListener('click', async () => {
  const fullText = journalLines.join('\n');
  const copyArea = document.getElementById('copie');
  try {
    await navigator.clipboard.writeText(fullText);
    writeToJournal('(journal copié dans le presse-papiers)');
  } catch {
    // Le presse-papiers peut être bloqué dans le panneau : on affiche le
    // texte sélectionné, il reste à faire Ctrl+C.
    copyArea.style.display = 'block';
    copyArea.value = fullText;
    copyArea.select();
    writeToJournal('(copie automatique bloquée : le texte est sélectionné au-dessus, fais Ctrl+C)');
  }
});

document.getElementById('viderJournal').addEventListener('click', () => {
  journalLines.length = 0;
  journalElement.textContent = '';
  document.getElementById('copie').style.display = 'none';
});

writeToJournal('sonde prête, en écoute');
