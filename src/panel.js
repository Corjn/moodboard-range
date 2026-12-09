// Panneau de l'app : liste des moodboards, des catégories, réglages.
// Le panneau ne modifie pas le board lui-même : il envoie des commandes au
// script headless, qui fait le travail (un seul endroit qui range, donc pas
// de conflit). Si le headless ne répond pas, le panneau fait le travail
// lui-même en chargeant le moteur.

import { createCommandSender } from './channel.js';
import { loadAllMoodboards } from './storage.js';

const elements = {
  choixMoodboard: document.getElementById('choixMoodboard'),
  boutonNouveau: document.getElementById('boutonNouveau'),
  formNouveau: document.getElementById('formNouveau'),
  nomNouveau: document.getElementById('nomNouveau'),
  vide: document.getElementById('vide'),
  detail: document.getElementById('detail'),
  nomMoodboard: document.getElementById('nomMoodboard'),
  rangementAuto: document.getElementById('rangementAuto'),
  boutonAjouter: document.getElementById('boutonAjouter'),
  boutonRanger: document.getElementById('boutonRanger'),
  boutonAligner: document.getElementById('boutonAligner'),
  boutonVoir: document.getElementById('boutonVoir'),
  listeCategories: document.getElementById('listeCategories'),
  categorieImages: document.getElementById('categorieImages'),
  adressesImages: document.getElementById('adressesImages'),
  boutonImages: document.getElementById('boutonImages'),
  formReglages: document.getElementById('formReglages'),
  statut: document.getElementById('statut'),
};

const sender = createCommandSender();
let runCommand = (command, args) => sender.send(command, args);

let moodboards = [];
let selectedMoodboardId = null;
let describedMoodboard = null;

// --- Statut en bas du panneau ---------------------------------------------------

let statusTimer = null;
function showStatus(text, kind = '') {
  clearTimeout(statusTimer);
  elements.statut.textContent = text;
  elements.statut.className = `statut ${kind}`;
  if (kind !== 'occupe' && text) {
    statusTimer = setTimeout(() => showStatus(''), 5000);
  }
}

// Lance une commande en montrant qu'on travaille, et en bloquant les boutons.
async function act(busyText, command, args, doneText) {
  const buttons = [...document.querySelectorAll('button')];
  buttons.forEach((button) => {
    button.disabled = true;
  });
  showStatus(busyText, 'occupe');
  try {
    const result = await runCommand(command, args);
    showStatus(doneText || '');
    return result;
  } catch (error) {
    showStatus(`Erreur : ${error.message}`, 'erreur');
    return null;
  } finally {
    buttons.forEach((button) => {
      button.disabled = false;
    });
    await refresh();
  }
}

// --- Affichage ----------------------------------------------------------------------

function renderMoodboardChoice() {
  elements.choixMoodboard.textContent = '';
  for (const moodboard of moodboards) {
    const option = document.createElement('option');
    option.value = moodboard.id;
    option.textContent = moodboard.name;
    elements.choixMoodboard.appendChild(option);
  }
  elements.choixMoodboard.hidden = moodboards.length === 0;
  if (selectedMoodboardId) elements.choixMoodboard.value = selectedMoodboardId;
}

function renderDetail() {
  const moodboard = describedMoodboard;
  elements.vide.hidden = moodboards.length > 0;
  elements.detail.hidden = !moodboard;
  if (!moodboard) return;

  if (document.activeElement !== elements.nomMoodboard) elements.nomMoodboard.value = moodboard.name;
  elements.rangementAuto.checked = moodboard.autoArrange !== false;

  // Liste des catégories.
  elements.listeCategories.textContent = '';
  if (moodboard.rows.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'liste-vide';
    empty.textContent = 'Aucune catégorie.';
    elements.listeCategories.appendChild(empty);
  }
  moodboard.rows.forEach((row, index) => {
    const item = document.createElement('li');

    const number = document.createElement('span');
    number.className = 'numero';
    number.textContent = String(index + 1);

    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.value = row.name;
    nameInput.maxLength = 120;
    nameInput.setAttribute('aria-label', 'Nom de la catégorie');
    const rename = () => {
      const newName = nameInput.value.trim();
      if (newName && newName !== row.name) {
        act('Renommage…', 'renameCategory', { moodboardId: moodboard.id, frameId: row.frameId, name: newName });
      }
    };
    nameInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') nameInput.blur();
    });
    nameInput.addEventListener('blur', rename);

    const upButton = iconButton('↑', 'Monter', index === 0, () =>
      act('Déplacement…', 'moveCategory', { moodboardId: moodboard.id, frameId: row.frameId, direction: -1 }),
    );
    const downButton = iconButton('↓', 'Descendre', index === moodboard.rows.length - 1, () =>
      act('Déplacement…', 'moveCategory', { moodboardId: moodboard.id, frameId: row.frameId, direction: 1 }),
    );

    const deleteButton = iconButton('✕', 'Supprimer (les images sont gardées)', false, null);
    let confirmTimer = null;
    deleteButton.addEventListener('click', () => {
      if (!deleteButton.classList.contains('confirmer')) {
        deleteButton.classList.add('confirmer');
        deleteButton.textContent = 'Supprimer ?';
        confirmTimer = setTimeout(() => {
          deleteButton.classList.remove('confirmer');
          deleteButton.textContent = '✕';
        }, 5000);
        return;
      }
      clearTimeout(confirmTimer);
      act(
        'Suppression, les images sont posées à droite…',
        'deleteCategory',
        { moodboardId: moodboard.id, frameId: row.frameId },
        'Catégorie supprimée, images gardées à droite du moodboard',
      );
    });

    item.append(number, nameInput, upButton, downButton, deleteButton);
    elements.listeCategories.appendChild(item);
  });

  // Catégories pour l'ajout d'images par adresse.
  const previousCategory = elements.categorieImages.value;
  elements.categorieImages.textContent = '';
  for (const row of moodboard.rows) {
    const option = document.createElement('option');
    option.value = row.frameId;
    option.textContent = row.name;
    elements.categorieImages.appendChild(option);
  }
  if (moodboard.rows.some((row) => row.frameId === previousCategory)) {
    elements.categorieImages.value = previousCategory;
  }

  // Réglages.
  for (const input of elements.formReglages.querySelectorAll('input')) {
    if (document.activeElement !== input) input.value = moodboard.settings[input.name];
  }
}

function iconButton(label, title, disabled, onClick) {
  const button = document.createElement('button');
  button.className = 'icone';
  button.type = 'button';
  button.textContent = label;
  button.title = title;
  button.setAttribute('aria-label', title);
  button.disabled = disabled;
  if (onClick) button.addEventListener('click', onClick);
  return button;
}

// --- Chargement ------------------------------------------------------------------

let refreshRunning = false;
let refreshAgain = false;
async function refresh() {
  if (refreshRunning) {
    refreshAgain = true;
    return;
  }
  refreshRunning = true;
  try {
    moodboards = await loadAllMoodboards();
    if (!moodboards.some((moodboard) => moodboard.id === selectedMoodboardId)) {
      selectedMoodboardId = moodboards.length > 0 ? moodboards[moodboards.length - 1].id : null;
    }
    renderMoodboardChoice();
    describedMoodboard = selectedMoodboardId
      ? await runCommand('describeMoodboard', { moodboardId: selectedMoodboardId })
      : null;
    renderDetail();
  } catch (error) {
    showStatus(`Erreur : ${error.message}`, 'erreur');
  } finally {
    refreshRunning = false;
    if (refreshAgain) {
      refreshAgain = false;
      refresh();
    }
  }
}

let refreshTimer = null;
function refreshSoon() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refresh, 300);
}

// --- Actions ---------------------------------------------------------------------

elements.choixMoodboard.addEventListener('change', () => {
  selectedMoodboardId = elements.choixMoodboard.value;
  refresh();
});

elements.boutonNouveau.addEventListener('click', () => {
  elements.formNouveau.hidden = !elements.formNouveau.hidden;
  if (!elements.formNouveau.hidden) elements.nomNouveau.focus();
});

elements.formNouveau.addEventListener('submit', async (event) => {
  event.preventDefault();
  const name = elements.nomNouveau.value.trim() || 'Moodboard';
  elements.formNouveau.hidden = true;
  elements.nomNouveau.value = '';
  const result = await act('Création du moodboard…', 'createMoodboard', { name }, 'Moodboard créé');
  if (result) {
    selectedMoodboardId = result.moodboardId;
    await refresh();
  }
});

elements.nomMoodboard.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') elements.nomMoodboard.blur();
});
elements.nomMoodboard.addEventListener('blur', () => {
  const name = elements.nomMoodboard.value.trim();
  if (describedMoodboard && name && name !== describedMoodboard.name) {
    act('Renommage…', 'renameMoodboard', { moodboardId: describedMoodboard.id, name });
  }
});

elements.rangementAuto.addEventListener('change', () => {
  act('…', 'updateSettings', {
    moodboardId: selectedMoodboardId,
    autoArrange: elements.rangementAuto.checked,
  }, elements.rangementAuto.checked ? 'Rangement auto activé' : 'Rangement auto désactivé');
});

elements.boutonAjouter.addEventListener('click', () =>
  act('Ajout d\'une catégorie…', 'addCategory', { moodboardId: selectedMoodboardId }, 'Catégorie ajoutée en bas'),
);
elements.boutonRanger.addEventListener('click', () =>
  act('Rangement…', 'arrangeAll', { moodboardId: selectedMoodboardId }, 'Tout est rangé'),
);
elements.boutonAligner.addEventListener('click', () =>
  act('Alignement des largeurs…', 'alignWidths', { moodboardId: selectedMoodboardId }, 'Largeurs alignées'),
);
elements.boutonVoir.addEventListener('click', () =>
  act('', 'zoomToMoodboard', { moodboardId: selectedMoodboardId }),
);

elements.boutonImages.addEventListener('click', async () => {
  const urls = elements.adressesImages.value
    .split(/\s+/)
    .map((line) => line.trim())
    .filter((line) => /^https?:\/\//.test(line));
  if (urls.length === 0) {
    showStatus('Colle au moins une adresse qui commence par http', 'erreur');
    return;
  }
  const result = await act(`Ajout de ${urls.length} image(s)…`, 'addImagesFromUrls', {
    moodboardId: selectedMoodboardId,
    frameId: elements.categorieImages.value,
    urls,
  });
  if (result) {
    elements.adressesImages.value = result.failed.join('\n');
    showStatus(
      result.failed.length > 0
        ? `${result.added} image(s) ajoutée(s), ${result.failed.length} refusée(s) par Miro (restées dans la liste)`
        : `${result.added} image(s) ajoutée(s)`,
      result.failed.length > 0 ? 'erreur' : '',
    );
  }
});

document.getElementById('boutonConvertir').addEventListener('click', async () => {
  const result = await act('Conversion en cours (une image après l'autre)…', 'convertSelectedFrame', {});
  if (result) {
    selectedMoodboardId = result.moodboardId;
    showStatus(`Converti : ${result.categories} catégorie(s), ${result.images} image(s)`);
    await refresh();
  }
});

elements.formReglages.addEventListener('submit', (event) => {
  event.preventDefault();
  const settings = {};
  for (const input of elements.formReglages.querySelectorAll('input')) {
    const value = Number(input.value);
    if (Number.isFinite(value) && value >= Number(input.min)) settings[input.name] = value;
  }
  act('Application des réglages…', 'updateSettings', { moodboardId: selectedMoodboardId, settings }, 'Réglages appliqués');
});

// Quand on sélectionne un élément d'un moodboard sur le board, le panneau
// affiche ce moodboard.
miro.board.ui.on('selection:update', (event) => {
  for (const item of event.items) {
    for (const moodboard of moodboards) {
      const frameIds = new Set(moodboard.rows.map((row) => row.frameId));
      if (moodboard.containerId) frameIds.add(moodboard.containerId);
      if (frameIds.has(item.id) || frameIds.has(item.parentId)) {
        if (moodboard.id !== selectedMoodboardId) {
          selectedMoodboardId = moodboard.id;
          refresh();
        }
        return;
      }
    }
  }
});

sender.onStateChanged(refreshSoon);

// --- Démarrage ---------------------------------------------------------------------

let headlessAnswers = false;
for (let attempt = 0; attempt < 3 && !headlessAnswers; attempt += 1) {
  headlessAnswers = await sender.ping(1500);
}
if (!headlessAnswers) {
  // Le script de fond ne répond pas : le panneau prend le relais.
  const engine = await import('./engine.js');
  await engine.loadState();
  engine.setStateListener(refreshSoon);
  runCommand = (command, args) => engine.executeCommand(command, args);
  showStatus('Script de fond injoignable, le panneau travaille seul');
}
await refresh();
