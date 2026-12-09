// Moteur de l'app : il tourne dans le script headless (index.html).
// Il écoute les événements du board, décide quelles lignes ranger, et
// applique la mise en page calculée par layout.js.
//
// Principe : les événements arrivent en rafale (un glisser, un dépôt de
// plusieurs fichiers...). On les met de côté, on attend 400 ms sans nouvel
// événement (debounce), puis on traite tout d'un coup. Un seul traitement à
// la fois (file d'attente), pour que deux rangements ne se marchent pas dessus.

import {
  DEFAULT_SETTINGS,
  mergeSettings,
  computeRowLayout,
  findInsertionIndex,
  insertAt,
  readingOrder,
  stackRows,
  rowOrderFromPositions,
  detectWholeMoodboardMove,
  needsUpdate,
  alignedRowWidth,
  roundPosition,
} from './layout.js';
import * as storage from './storage.js';
import { spendCredits, COST_IMAGE, COST_ITEM, COST_GET } from './rate-limiter.js';

export const METADATA_KEY = 'moodboardRange';

// Les seuls réglages enregistrés dans un moodboard (ceux du panneau). Les
// autres (marges, taille de la description...) viennent de DEFAULT_SETTINGS,
// pour que les améliorations s'appliquent aussi aux moodboards existants.
const USER_SETTING_KEYS = ['imageHeight', 'imageGap', 'rowGap', 'titleColumnWidth', 'titleFontSize'];
function userSettingsOf(settings) {
  const userSettings = {};
  for (const key of USER_SETTING_KEYS) {
    if (settings && Number.isFinite(settings[key])) userSettings[key] = settings[key];
  }
  return userSettings;
}
const DEBOUNCE_MS = 400;
const ROW_CHECK_INTERVAL_MS = 4000;
const FRAME_FILL_COLOR = '#ffffff';
const TITLE_COLOR = '#1f1f1f';
const DESCRIPTION_COLOR = '#6f6f6f';
const TEXT_FONT = 'open_sans';

// --- Journal de débogage ------------------------------------------------------

const instanceId = Math.random().toString(36).slice(2, 6);

export function debugLog(...parts) {
  const message = parts
    .map((part) => (typeof part === 'string' ? part : JSON.stringify(part)))
    .join(' ');
  console.log('[Moodboard]', message);
  if (location.hostname === 'localhost') {
    fetch('/journal', { method: 'POST', body: `[moteur ${instanceId}] ${message}`, keepalive: true }).catch(() => {});
  }
}

// --- État en mémoire -------------------------------------------------------------

const state = {
  loaded: false,
  moodboards: new Map(), // moodboardId -> enregistrement
  frameToMoodboard: new Map(), // frameId -> moodboardId
  textToFrame: new Map(), // id du titre ou de la description -> frameId
  imageToFrame: new Map(), // imageId -> frameId (appartenance connue)
  imagePlacement: new Map(), // imageId -> { centerX, centerY, width } posée par l'app
  frameGeometry: new Map(), // frameId -> { centerX, centerY, width, height }
  selfCreatedIds: new Set(), // éléments créés par l'app (à ignorer dans items:create)
  previousSelection: [], // éléments sélectionnés juste avant
  lastRowCheck: new Map(), // frameId -> heure de la dernière vérification
};

let stateListener = null;
export function setStateListener(listener) {
  stateListener = listener;
}
function notifyStateChanged() {
  if (stateListener) stateListener();
}

export function getMoodboards() {
  return [...state.moodboards.values()];
}

// --- File d'attente : un traitement à la fois --------------------------------------

let queueTail = Promise.resolve();
function runExclusive(task) {
  const run = queueTail.then(task, task);
  queueTail = run.catch((error) => debugLog('erreur', error && error.message));
  return run;
}

// --- Petits utilitaires ----------------------------------------------------------

function plainText(html) {
  const element = document.createElement('div');
  element.innerHTML = html || '';
  return (element.textContent || '').replace(/\s+/g, ' ').trim();
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function titleHtml(name) {
  return `<p><strong>${escapeHtml(name)}</strong></p>`;
}

function descriptionHtml(text) {
  return `<p>${escapeHtml(text)}</p>`;
}

function frameLeft(frame) {
  return frame.x - frame.width / 2;
}
function frameTop(frame) {
  return frame.y - frame.height / 2;
}

async function syncItem(item, cost) {
  await spendCredits(cost);
  await item.sync();
}

async function getItemOrNull(itemId) {
  if (!itemId) return null;
  try {
    await spendCredits(COST_ITEM);
    return await miro.board.getById(itemId);
  } catch {
    return null;
  }
}

async function getItemsByIds(itemIds) {
  if (itemIds.length === 0) return [];
  await spendCredits(COST_GET);
  try {
    return await miro.board.get({ id: itemIds });
  } catch {
    // Un des éléments n'existe plus : on les récupère un par un.
    const items = [];
    for (const itemId of itemIds) {
      const item = await getItemOrNull(itemId);
      if (item) items.push(item);
    }
    return items;
  }
}

async function setManagedMetadata(item, value) {
  try {
    await spendCredits(COST_ITEM);
    await item.setMetadata(METADATA_KEY, value);
  } catch (error) {
    debugLog('métadonnées impossibles sur', item.type, error.message);
  }
}

// Exécute des tâches avec au plus `limit` en parallèle.
async function runWithConcurrency(tasks, limit) {
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < tasks.length) {
      const task = tasks[nextIndex];
      nextIndex += 1;
      await task();
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
}

function registerRow(moodboardId, row) {
  state.frameToMoodboard.set(row.frameId, moodboardId);
  if (row.titleId) state.textToFrame.set(row.titleId, row.frameId);
  if (row.descriptionId) state.textToFrame.set(row.descriptionId, row.frameId);
}

function forgetRow(row) {
  state.frameToMoodboard.delete(row.frameId);
  state.frameGeometry.delete(row.frameId);
  if (row.titleId) state.textToFrame.delete(row.titleId);
  if (row.descriptionId) state.textToFrame.delete(row.descriptionId);
  for (const [imageId, frameId] of state.imageToFrame) {
    if (frameId === row.frameId) {
      state.imageToFrame.delete(imageId);
      state.imagePlacement.delete(imageId);
    }
  }
}

function findRow(frameId) {
  const moodboardId = state.frameToMoodboard.get(frameId);
  const record = moodboardId ? state.moodboards.get(moodboardId) : null;
  const row = record ? record.rows.find((candidate) => candidate.frameId === frameId) : null;
  return { record, row };
}

async function saveRecord(record) {
  state.moodboards.set(record.id, record);
  await storage.saveMoodboard(record);
  notifyStateChanged();
}

// --- Chargement au démarrage ----------------------------------------------------------

export async function loadState() {
  const records = await storage.loadAllMoodboards();
  for (const record of records) {
    record.settings = userSettingsOf(record.settings);
    state.moodboards.set(record.id, record);
    const frames = await getRowFrames(record);
    const existingFrameIds = new Set(frames.map((frame) => frame.id));
    const rowCountBefore = record.rows.length;
    record.rows = record.rows.filter((row) => existingFrameIds.has(row.frameId));
    for (const row of record.rows) registerRow(record.id, row);
    for (const frame of frames) {
      rememberFrame(frame);
      // Images enregistrées pour cette ligne : si l'une n'est plus dans la
      // frame (détachée par Miro), le prochain rangement la rattachera.
      const row = record.rows.find((candidate) => candidate.frameId === frame.id);
      for (const imageId of (row && row.imageIds) || []) state.imageToFrame.set(imageId, frame.id);
      await spendCredits(COST_GET);
      const children = await frame.getChildren();
      for (const child of children) {
        if (child.type === 'image') {
          state.imageToFrame.set(child.id, frame.id);
          state.imagePlacement.set(child.id, { centerX: child.x, centerY: child.y, width: child.width });
        }
      }
    }
    if (record.rows.length !== rowCountBefore) await storage.saveMoodboard(record);
  }
  state.loaded = true;
  debugLog(`état chargé : ${records.length} moodboard(s)`);
  notifyStateChanged();
}

function rememberFrame(frame) {
  state.frameGeometry.set(frame.id, {
    centerX: frame.x,
    centerY: frame.y,
    width: frame.width,
    height: frame.height,
  });
}

// --- Rangement d'une ligne ---------------------------------------------------------------

// Crée le texte titre ou description d'une ligne s'il manque.
async function createRowText(frame, record, role, content) {
  const settings = mergeSettings(record.settings);
  const isTitle = role === 'title';
  const text = await miro.board.createText({
    content: isTitle ? titleHtml(content) : descriptionHtml(content),
    style: {
      color: isTitle ? TITLE_COLOR : DESCRIPTION_COLOR,
      fontFamily: TEXT_FONT,
      fontSize: isTitle ? settings.titleFontSize : settings.descriptionFontSize,
      textAlign: 'left',
    },
    x: frameLeft(frame) + settings.framePadding + settings.titleColumnWidth / 2,
    y: frameTop(frame) + settings.framePadding + (isTitle ? 40 : 120),
    width: settings.titleColumnWidth,
  });
  state.selfCreatedIds.add(text.id);
  await spendCredits(COST_ITEM);
  await frame.add(text);
  await setManagedMetadata(text, { moodboardId: record.id, rowId: frame.id, role });
  return getItemOrNull(text.id);
}

// Range une ligne : textes à gauche, images à droite, frame à la bonne taille.
//
// options.inserts   [{ imageId, dropPoint }] images à placer là où elles
//                   ont été lâchées (dropPoint en coordonnées de la frame)
// options.newWidth  nouvelle largeur demandée (bord droit tiré, aligner...)
// options.newLeft   nouveau bord gauche (si l'utilisateur a tiré le bord gauche)
// options.append    [imageId] images à mettre à la fin (ajout par URL)
async function arrangeRow(frameId, options = {}) {
  const { record, row } = findRow(frameId);
  if (!record || !row) return null;
  const settings = mergeSettings(record.settings);

  const frame = await getItemOrNull(frameId);
  if (!frame) {
    await removeRowFromRecord(record, frameId);
    return null;
  }
  await spendCredits(COST_GET);
  let children = await frame.getChildren();
  const widthBeforeRepair = frame.width;

  // Images orphelines : quand on rétrécit une frame à la main, Miro détache
  // sans prévenir les images qui se retrouvent dehors. On les retrouve grâce
  // à ce qu'on sait de la ligne, on agrandit la frame le temps de les
  // rattacher, puis le rangement normal la remet à la bonne taille.
  const childIds = new Set(children.map((child) => child.id));
  const orphanIds = [...state.imageToFrame]
    .filter(([imageId, ownerFrameId]) => ownerFrameId === frameId && !childIds.has(imageId))
    .map(([imageId]) => imageId);
  if (orphanIds.length > 0) {
    const orphans = (await getItemsByIds(orphanIds)).filter((item) => item.type === 'image' && !item.parentId);
    for (const missingId of orphanIds) {
      if (!orphans.some((orphan) => orphan.id === missingId)) {
        state.imageToFrame.delete(missingId);
        state.imagePlacement.delete(missingId);
      }
    }
    if (orphans.length > 0) {
      const left = frameLeft(frame);
      const top = frameTop(frame);
      const right = Math.max(left + frame.width, ...orphans.map((orphan) => orphan.x + orphan.width / 2 + 10));
      const bottom = Math.max(top + frame.height, ...orphans.map((orphan) => orphan.y + orphan.height / 2 + 10));
      frame.width = right - left;
      frame.height = bottom - top;
      frame.x = left + frame.width / 2;
      frame.y = top + frame.height / 2;
      await syncItem(frame, COST_ITEM);
      for (const orphan of orphans) {
        try {
          await spendCredits(COST_ITEM);
          await frame.add(orphan);
        } catch (error) {
          debugLog('orpheline non rattachée', orphan.id, error.message);
        }
      }
      debugLog(`${orphans.length} image(s) orpheline(s) rattachée(s)`);
      await spendCredits(COST_GET);
      children = await frame.getChildren();
    }
  }

  // Textes : on les recrée s'ils ont été supprimés, et on leur rend la largeur
  // de la colonne (Miro la réduit quand on modifie le texte).
  let title = children.find((child) => child.id === row.titleId);
  if (!title) {
    title = await createRowText(frame, record, 'title', frame.title || 'Sans titre');
    row.titleId = title.id;
    registerRow(record.id, row);
    await storage.saveMoodboard(record);
  }
  let description = row.descriptionId ? children.find((child) => child.id === row.descriptionId) : null;
  if (row.descriptionId && !description) {
    // Description effacée par l'utilisateur : la ligne s'en passe.
    state.textToFrame.delete(row.descriptionId);
    row.descriptionId = null;
    await storage.saveMoodboard(record);
  }
  for (const text of [title, description]) {
    if (text && Math.abs(text.width - settings.titleColumnWidth) >= 0.5) {
      text.width = settings.titleColumnWidth;
      await syncItem(text, COST_ITEM);
    }
  }
  // Relecture des textes pour avoir leur hauteur à jour.
  title = (await getItemOrNull(title.id)) || title;
  if (description) description = (await getItemOrNull(description.id)) || description;

  const images = children.filter((child) => child.type === 'image');
  const imagesById = new Map(images.map((image) => [image.id, image]));
  const inserts = (options.inserts || []).filter((insert) => imagesById.has(insert.imageId));
  const appended = (options.append || []).filter((imageId) => imagesById.has(imageId));
  const movingIds = new Set([...inserts.map((insert) => insert.imageId), ...appended]);

  const toLayoutImage = (imageId) => {
    const image = imagesById.get(imageId);
    return { id: imageId, aspectRatio: image.width / image.height };
  };

  const rowWidth = options.newWidth ?? widthBeforeRepair;
  const layoutInput = {
    rowWidth,
    titleHeight: title.height,
    descriptionHeight: description ? description.height : 0,
    settings,
  };

  // Ordre actuel des images qui ne bougent pas, lu sur le board.
  let order = readingOrder(
    images
      .filter((image) => !movingIds.has(image.id))
      .map((image) => ({ id: image.id, centerX: image.x, centerY: image.y, height: image.height })),
  );
  for (const insert of inserts) {
    const layoutWithoutIt = computeRowLayout({ ...layoutInput, images: order.map(toLayoutImage) });
    const insertionIndex = findInsertionIndex(layoutWithoutIt, insert.dropPoint);
    order = insertAt(order, insert.imageId, insertionIndex);
  }
  order = [...order, ...appended];

  const layout = computeRowLayout({ ...layoutInput, images: order.map(toLayoutImage) });

  // On garde la liste des images de la ligne dans l'enregistrement du
  // moodboard (pour retrouver une image détachée même après un rechargement).
  const previousImageIds = (row.imageIds || []).join(',');
  if (order.join(',') !== previousImageIds) {
    row.imageIds = [...order];
    await storage.saveMoodboard(record);
  }

  // 1. Agrandir d'abord la frame si besoin, pour que rien ne tombe dehors.
  const left = options.newLeft ?? frameLeft(frame);
  const top = frameTop(frame);
  const grownWidth = Math.max(frame.width, layout.rowWidth);
  const grownHeight = Math.max(frame.height, layout.rowHeight);
  if (
    grownWidth > frame.width + 0.5 ||
    grownHeight > frame.height + 0.5 ||
    Math.abs(left - frameLeft(frame)) >= 0.5
  ) {
    frame.width = grownWidth;
    frame.height = grownHeight;
    frame.x = left + grownWidth / 2;
    frame.y = top + grownHeight / 2;
    await syncItem(frame, COST_ITEM);
  }

  // 2. Placer les images et les textes (seulement ceux qui doivent bouger).
  const tasks = [];
  for (const placement of layout.placements) {
    const image = imagesById.get(placement.id);
    const target = { centerX: placement.centerX, centerY: placement.centerY, width: placement.width };
    const current = { centerX: image.x, centerY: image.y, width: image.width };
    if (needsUpdate(current, target)) {
      tasks.push(async () => {
        if (Math.abs(image.width - placement.width) >= 0.5) image.width = placement.width;
        image.x = placement.centerX;
        image.y = placement.centerY;
        try {
          await syncItem(image, COST_IMAGE);
        } catch (error) {
          debugLog('image non placée', image.id, error.message);
        }
      });
    }
    state.imagePlacement.set(placement.id, target);
    if (state.imageToFrame.get(placement.id) !== frameId) {
      state.imageToFrame.set(placement.id, frameId);
      tasks.push(() => setManagedMetadata(image, { moodboardId: record.id, rowId: frameId, role: 'image' }));
    }
  }
  const textTargets = [
    [title, layout.title],
    [description, layout.description],
  ];
  for (const [text, target] of textTargets) {
    if (!text) continue;
    if (needsUpdate({ centerX: text.x, centerY: text.y }, { centerX: target.centerX, centerY: target.centerY })) {
      tasks.push(async () => {
        text.x = target.centerX;
        text.y = target.centerY;
        await syncItem(text, COST_ITEM);
      });
    }
  }
  await runWithConcurrency(tasks, 6);

  // 3. Mettre la frame à sa taille finale (et son nom à jour).
  const titleName = plainText(title.content) || 'Sans titre';
  const finalFrame = await resizeFrameSafely(frameId, {
    width: layout.rowWidth,
    height: layout.rowHeight,
    left,
    top,
    title: titleName,
  });
  rememberFrame(finalFrame || frame);
  return finalFrame || frame;
}

// Rétrécit une frame sans que Miro refuse.
// Constat sur un vrai board : Miro vérifie que les enfants tiennent dans la
// nouvelle taille centrée sur l'ANCIEN centre de la frame, avant de la
// déplacer. Rétrécir d'un coup de 560 à 304 de haut fait donc "sortir" le
// titre par le haut. On rétrécit par étapes : à chaque étape, la frame ne
// perd pas plus de deux fois la marge libre au-dessus (et à gauche) de ses
// enfants.
async function resizeFrameSafely(frameId, target) {
  let frame = null;
  for (let step = 0; step < 25; step += 1) {
    frame = await getItemOrNull(frameId);
    if (!frame) return null;
    const widthDone = Math.abs(frame.width - target.width) < 0.5;
    const heightDone = Math.abs(frame.height - target.height) < 0.5;
    const leftDone = Math.abs(frameLeft(frame) - target.left) < 0.5;
    const topDone = Math.abs(frameTop(frame) - target.top) < 0.5;
    if (widthDone && heightDone && leftDone && topDone && frame.title === target.title) return frame;

    let nextWidth = target.width;
    let nextHeight = target.height;
    const shrinking = frame.width > target.width + 0.5 || frame.height > target.height + 0.5;
    if (shrinking) {
      await spendCredits(COST_GET);
      const children = await frame.getChildren();
      let freeTop = frame.height;
      let freeBottom = frame.height;
      let freeLeft = frame.width;
      let freeRight = frame.width;
      for (const child of children) {
        freeTop = Math.min(freeTop, child.y - child.height / 2);
        freeBottom = Math.min(freeBottom, frame.height - (child.y + child.height / 2));
        freeLeft = Math.min(freeLeft, child.x - child.width / 2);
        freeRight = Math.min(freeRight, frame.width - (child.x + child.width / 2));
      }
      const maxHeightLoss = Math.max(2, 2 * Math.min(freeTop, freeBottom) - 2);
      const maxWidthLoss = Math.max(2, 2 * Math.min(freeLeft, freeRight) - 2);
      if (frame.height > target.height) nextHeight = Math.max(target.height, frame.height - maxHeightLoss);
      if (frame.width > target.width) nextWidth = Math.max(target.width, frame.width - maxWidthLoss);
    }
    frame.width = nextWidth;
    frame.height = nextHeight;
    frame.x = target.left + nextWidth / 2;
    frame.y = target.top + nextHeight / 2;
    frame.title = target.title;
    try {
      await syncItem(frame, COST_ITEM);
    } catch (error) {
      debugLog('frame non redimensionnée', frameId, error.message);
      return getItemOrNull(frameId);
    }
  }
  return frame;
}

// Frames des lignes d'un moodboard, dans l'ordre enregistré.
// Si on lâche une ligne presque entièrement sur une autre, Miro l'emboîte
// dedans : on la ressort, sinon ses coordonnées deviennent relatives à
// l'autre frame et on ne peut plus la déplacer.
async function getRowFrames(record) {
  const frames = await getItemsByIds(record.rows.map((row) => row.frameId));
  const result = [];
  for (const frame of frames) {
    if (frame.parentId) {
      const parent = await getItemOrNull(frame.parentId);
      if (parent && parent.type === 'frame') {
        try {
          await spendCredits(COST_ITEM);
          await parent.remove(frame);
          debugLog('ligne sortie de la frame où Miro l\'avait emboîtée', frame.id);
        } catch (error) {
          debugLog('ligne emboîtée impossible à sortir', frame.id, error.message);
        }
      }
      result.push((await getItemOrNull(frame.id)) || frame);
    } else {
      result.push(frame);
    }
  }
  return result;
}

// Empile les lignes du moodboard sous le point d'ancrage, dans l'ordre enregistré.
async function restackMoodboard(record) {
  const settings = mergeSettings(record.settings);
  const frames = await getRowFrames(record);
  const framesById = new Map(frames.map((frame) => [frame.id, frame]));
  const orderedFrames = record.rows.map((row) => framesById.get(row.frameId)).filter(Boolean);
  const placedRows = stackRows({
    rows: orderedFrames.map((frame) => ({ id: frame.id, width: frame.width, height: frame.height })),
    anchor: record.anchor,
    rowGap: settings.rowGap,
  });
  const tasks = [];
  for (const placedRow of placedRows) {
    const frame = framesById.get(placedRow.id);
    if (needsUpdate({ centerX: frame.x, centerY: frame.y }, { centerX: placedRow.centerX, centerY: placedRow.centerY })) {
      tasks.push(async () => {
        frame.x = placedRow.centerX;
        frame.y = placedRow.centerY;
        await syncItem(frame, COST_ITEM);
      });
    }
  }
  await runWithConcurrency(tasks, 4);
  for (const frame of orderedFrames) rememberFrame(frame);
}

async function removeRowFromRecord(record, frameId) {
  const row = record.rows.find((candidate) => candidate.frameId === frameId);
  if (!row) return;
  record.rows = record.rows.filter((candidate) => candidate.frameId !== frameId);
  forgetRow(row);
  await saveRecord(record);
}

// --- Traitement des événements -------------------------------------------------------------

let pendingEvents = [];
let debounceTimer = null;

function queueEvent(kind, items) {
  if (kind !== 'selection') {
    debugLog(`événement ${kind}`, items.map((item) => `${item.type}:${item.id.slice(-6)}:${item.parentId ? item.parentId.slice(-6) : '-'}`).join(' '));
  }
  pendingEvents.push({ kind, items });
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => runExclusive(processPendingEvents), DEBOUNCE_MS);
}

function findManagedFrameAt(boardX, boardY) {
  for (const [frameId, geometry] of state.frameGeometry) {
    if (!state.frameToMoodboard.has(frameId)) continue;
    const insideX = Math.abs(boardX - geometry.centerX) <= geometry.width / 2;
    const insideY = Math.abs(boardY - geometry.centerY) <= geometry.height / 2;
    if (insideX && insideY) return frameId;
  }
  return null;
}

// Un autre onglet (ou une autre personne) a pu modifier les moodboards :
// on relit les enregistrements avant de traiter quoi que ce soit.
async function refreshRecordsFromStorage() {
  const records = await storage.loadAllMoodboards();
  const knownIds = new Set(records.map((record) => record.id));
  for (const [moodboardId, record] of state.moodboards) {
    if (!knownIds.has(moodboardId)) {
      for (const row of record.rows) forgetRow(row);
      state.moodboards.delete(moodboardId);
    }
  }
  for (const record of records) {
    record.settings = userSettingsOf(record.settings);
    const previous = state.moodboards.get(record.id);
    if (previous) {
      const currentFrameIds = new Set(record.rows.map((row) => row.frameId));
      for (const row of previous.rows) if (!currentFrameIds.has(row.frameId)) forgetRow(row);
    }
    state.moodboards.set(record.id, record);
    for (const row of record.rows) {
      registerRow(record.id, row);
      for (const imageId of row.imageIds || []) {
        if (!state.imageToFrame.has(imageId)) state.imageToFrame.set(imageId, row.frameId);
      }
    }
  }
}

async function processPendingEvents() {
  if (!state.loaded) return;
  const events = pendingEvents;
  pendingEvents = [];
  const onlyEmptySelections = events.every((event) => event.kind === 'selection' && event.items.length === 0);
  if (!onlyEmptySelections) await refreshRecordsFromStorage();

  // Travail à faire, regroupé par ligne et par moodboard.
  const rowWork = new Map(); // frameId -> { inserts: [], newWidth, newLeft }
  const moodboardsToRestack = new Set();
  const moodboardsMoved = new Set();
  const deletedIds = new Set();
  let createdFrameCount = 0;

  function workFor(frameId) {
    if (!rowWork.has(frameId)) rowWork.set(frameId, { inserts: [] });
    const moodboardId = state.frameToMoodboard.get(frameId);
    if (moodboardId) moodboardsToRestack.add(moodboardId);
    return rowWork.get(frameId);
  }

  // Dernier état connu de chaque élément créé ou modifié.
  const latestItems = new Map();
  const createdIds = new Set();
  let previousSelection = null;
  let newSelection = null;
  for (const event of events) {
    if (event.kind === 'delete') {
      for (const item of event.items) deletedIds.add(item.id);
    } else if (event.kind === 'selection') {
      if (previousSelection === null) previousSelection = state.previousSelection;
      newSelection = event.items;
      state.previousSelection = event.items.map((item) => ({ id: item.id, type: item.type, parentId: item.parentId }));
    } else {
      for (const item of event.items) {
        if (state.selfCreatedIds.has(item.id)) continue;
        if (event.kind === 'create') createdIds.add(item.id);
        latestItems.set(item.id, item);
      }
    }
  }
  for (const item of latestItems.values()) if (item.type === 'frame' && createdIds.has(item.id)) createdFrameCount += 1;

  // Suppressions.
  for (const deletedId of deletedIds) {
    if (state.frameToMoodboard.has(deletedId)) {
      const { record } = findRow(deletedId);
      if (record) {
        await removeRowFromRecord(record, deletedId);
        moodboardsToRestack.add(record.id);
      }
    } else if (state.imageToFrame.has(deletedId)) {
      const frameId = state.imageToFrame.get(deletedId);
      state.imageToFrame.delete(deletedId);
      state.imagePlacement.delete(deletedId);
      if (!deletedIds.has(frameId)) workFor(frameId);
    } else if (state.textToFrame.has(deletedId)) {
      const frameId = state.textToFrame.get(deletedId);
      state.textToFrame.delete(deletedId);
      if (!deletedIds.has(frameId)) workFor(frameId);
    }
  }

  // Créations et modifications.
  for (const item of latestItems.values()) {
    if (deletedIds.has(item.id)) continue;
    const wasCreated = createdIds.has(item.id);

    if (item.type === 'image') {
      const parentIsManaged = item.parentId && state.frameToMoodboard.has(item.parentId);
      const previousFrameId = state.imageToFrame.get(item.id) || null;
      if (parentIsManaged) {
        const lastPlacement = state.imagePlacement.get(item.id);
        const unchanged =
          previousFrameId === item.parentId &&
          lastPlacement &&
          !needsUpdate(lastPlacement, { centerX: item.x, centerY: item.y, width: item.width });
        if (unchanged) continue; // simple effet du déplacement de la frame
        workFor(item.parentId).inserts.push({ imageId: item.id, dropPoint: { x: item.x, y: item.y } });
        if (previousFrameId && previousFrameId !== item.parentId) workFor(previousFrameId);
        state.imageToFrame.set(item.id, item.parentId);
      } else if (previousFrameId) {
        // Sortie du moodboard : l'image redevient libre, à sa taille actuelle.
        state.imageToFrame.delete(item.id);
        state.imagePlacement.delete(item.id);
        await setManagedMetadata(item, null);
        workFor(previousFrameId);
        debugLog('image sortie du moodboard', item.id);
      } else if (wasCreated && !item.parentId) {
        // Lâchée sur une ligne sans y avoir été rattachée par Miro.
        const frameId = findManagedFrameAt(item.x, item.y);
        if (frameId) {
          const frame = await getItemOrNull(frameId);
          if (frame) {
            try {
              await spendCredits(COST_ITEM);
              await frame.add(item);
              const dropPoint = { x: item.x - frameLeft(frame), y: item.y - frameTop(frame) };
              workFor(frameId).inserts.push({ imageId: item.id, dropPoint });
            } catch (error) {
              debugLog('rattachement impossible', error.message);
            }
          }
        } else if (createdFrameCount > 0) {
          // Image collée avec une copie : on lui retire nos métadonnées.
          await clearCopiedMetadata(item);
        }
      }
    } else if (item.type === 'frame') {
      if (!state.frameToMoodboard.has(item.id)) continue;
      const last = state.frameGeometry.get(item.id);
      if (!last) continue;
      const sizeChanged =
        Math.abs(item.width - last.width) >= 0.5 || Math.abs(item.height - last.height) >= 0.5;
      const moved =
        Math.abs(item.x - last.centerX) >= 0.5 || Math.abs(item.y - last.centerY) >= 0.5;
      if (sizeChanged) {
        const work = workFor(item.id);
        work.newWidth = item.width;
        work.newLeft = item.x - item.width / 2;
        debugLog('ligne redimensionnée', item.id, Math.round(item.width));
      } else if (moved) {
        moodboardsMoved.add(state.frameToMoodboard.get(item.id));
      }
    } else if (item.type === 'text') {
      if (state.textToFrame.has(item.id)) {
        workFor(state.textToFrame.get(item.id));
      } else if (wasCreated && createdFrameCount > 0) {
        await clearCopiedMetadata(item);
      }
    }
  }

  // Sélection : quand on quitte un texte de ligne (il a pu être modifié), ou
  // qu'on sélectionne un élément d'une ligne (vérification de secours après
  // un Ctrl+Z), on revérifie la ligne.
  if (newSelection !== null) {
    const touchedFrames = new Set();
    for (const item of previousSelection || []) {
      if (state.textToFrame.has(item.id)) touchedFrames.add(state.textToFrame.get(item.id));
    }
    for (const item of newSelection) {
      const frameId = state.frameToMoodboard.has(item.id)
        ? item.id
        : state.imageToFrame.get(item.id) || state.textToFrame.get(item.id);
      if (!frameId) continue;
      const lastCheck = state.lastRowCheck.get(frameId) || 0;
      if (Date.now() - lastCheck > ROW_CHECK_INTERVAL_MS) touchedFrames.add(frameId);
    }
    for (const frameId of touchedFrames) {
      state.lastRowCheck.set(frameId, Date.now());
      workFor(frameId);
    }
  }

  // Lignes déplacées à la main : déplacement du moodboard entier, ou nouvel ordre.
  for (const moodboardId of moodboardsMoved) {
    const record = state.moodboards.get(moodboardId);
    if (!record || !record.autoArrange) continue;
    const frames = await getRowFrames(record);
    const previousFrames = record.rows
      .map((row) => ({ id: row.frameId, ...state.frameGeometry.get(row.frameId) }))
      .filter((frame) => frame.width !== undefined);
    const currentFrames = frames.map((frame) => ({
      id: frame.id,
      centerX: frame.x,
      centerY: frame.y,
      width: frame.width,
      height: frame.height,
    }));
    const wholeMove = detectWholeMoodboardMove(previousFrames, currentFrames);
    if (wholeMove.moved) {
      record.anchor = {
        left: roundPosition(record.anchor.left + wholeMove.deltaX),
        top: roundPosition(record.anchor.top + wholeMove.deltaY),
      };
      for (const frame of frames) rememberFrame(frame);
      await saveRecord(record);
      moodboardsToRestack.delete(moodboardId);
      debugLog('moodboard déplacé', record.name);
      continue;
    }
    const centerYById = new Map(currentFrames.map((frame) => [frame.id, frame.centerY]));
    const newOrder = rowOrderFromPositions(
      record.rows
        .filter((row) => centerYById.has(row.frameId))
        .map((row) => ({ id: row.frameId, centerY: centerYById.get(row.frameId) })),
    );
    const rowsById = new Map(record.rows.map((row) => [row.frameId, row]));
    record.rows = newOrder.map((frameId) => rowsById.get(frameId));
    await saveRecord(record);
    moodboardsToRestack.add(moodboardId);
    debugLog('lignes réordonnées', record.name);
  }

  // Application.
  if (rowWork.size > 0 || moodboardsToRestack.size > 0) {
    debugLog(
      'à ranger :',
      [...rowWork.entries()].map(([frameId, work]) => `${frameId.slice(-6)}(+${work.inserts.length})`).join(' '),
    );
  }
  for (const [frameId, work] of rowWork) {
    const { record } = findRow(frameId);
    if (!record || !record.autoArrange) continue;
    await arrangeRow(frameId, work);
  }
  for (const moodboardId of moodboardsToRestack) {
    const record = state.moodboards.get(moodboardId);
    if (record && record.autoArrange) await restackMoodboard(record);
  }
  if (rowWork.size > 0 || moodboardsToRestack.size > 0) notifyStateChanged();
}

async function clearCopiedMetadata(item) {
  try {
    await spendCredits(COST_ITEM);
    const metadata = await item.getMetadata(METADATA_KEY);
    if (metadata) {
      await setManagedMetadata(item, null);
      debugLog('copie détectée, métadonnées retirées', item.type, item.id);
    }
  } catch {
    // élément sans métadonnées possibles : rien à faire
  }
}

export function startListening() {
  miro.board.ui.on('items:create', (event) => queueEvent('create', event.items));
  miro.board.ui.on('experimental:items:update', (event) => queueEvent('update', event.items));
  miro.board.ui.on('items:delete', (event) => queueEvent('delete', event.items));
  miro.board.ui.on('selection:update', (event) => queueEvent('selection', event.items));
}

// --- Commandes (envoyées par le panneau) ------------------------------------------------

async function createRow(record, name, description) {
  const settings = mergeSettings(record.settings);
  let width = settings.defaultRowWidth;
  let top = record.anchor.top;
  if (record.rows.length > 0) {
    const frames = await getRowFrames(record);
    if (frames.length > 0) {
      width = frames[frames.length - 1].width;
      top = Math.max(...frames.map((frame) => frameTop(frame) + frame.height)) + settings.rowGap;
    }
  }
  const height = 400;
  const frame = await miro.board.createFrame({
    title: name,
    style: { fillColor: FRAME_FILL_COLOR },
    x: record.anchor.left + width / 2,
    y: top + height / 2,
    width,
    height,
  });
  state.selfCreatedIds.add(frame.id);
  const title = await createRowText(frame, record, 'title', name);
  const descriptionText = await createRowText(frame, record, 'description', description);
  const row = { frameId: frame.id, titleId: title.id, descriptionId: descriptionText.id };
  record.rows.push(row);
  registerRow(record.id, row);
  rememberFrame(frame);
  await saveRecord(record);
  await arrangeRow(frame.id);
  return frame;
}

const commands = {
  async createMoodboard({ name }) {
    const settings = userSettingsOf(DEFAULT_SETTINGS);
    const viewport = await miro.board.viewport.get();
    const wantedCenter = { x: viewport.x + viewport.width / 2, y: viewport.y + viewport.height / 2 };
    const emptySpace = await miro.board.findEmptySpace({
      x: wantedCenter.x,
      y: wantedCenter.y,
      width: DEFAULT_SETTINGS.defaultRowWidth,
      height: 1200,
      offset: 200,
    });
    const record = {
      id: storage.makeId('mb'),
      name: name || 'Moodboard',
      settings,
      autoArrange: true,
      anchor: {
        left: roundPosition(emptySpace.x - emptySpace.width / 2),
        top: roundPosition(emptySpace.y - emptySpace.height / 2),
      },
      rows: [],
    };
    state.moodboards.set(record.id, record);
    const frame = await createRow(record, 'Nouvelle catégorie', 'Description de la catégorie');
    await miro.board.viewport.zoomTo(frame);
    return { moodboardId: record.id };
  },

  async addCategory({ moodboardId }) {
    const record = state.moodboards.get(moodboardId);
    const frame = await createRow(record, 'Nouvelle catégorie', 'Description de la catégorie');
    await restackMoodboard(record);
    await miro.board.viewport.zoomTo(frame);
    return {};
  },

  async renameCategory({ moodboardId, frameId, name }) {
    const record = state.moodboards.get(moodboardId);
    const row = record.rows.find((candidate) => candidate.frameId === frameId);
    const title = await getItemOrNull(row.titleId);
    if (title) {
      title.content = titleHtml(name);
      await syncItem(title, COST_ITEM);
    }
    await arrangeRow(frameId);
    await restackMoodboard(record);
    notifyStateChanged();
    return {};
  },

  async moveCategory({ moodboardId, frameId, direction }) {
    const record = state.moodboards.get(moodboardId);
    const index = record.rows.findIndex((row) => row.frameId === frameId);
    const targetIndex = index + direction;
    if (index < 0 || targetIndex < 0 || targetIndex >= record.rows.length) return {};
    const rows = [...record.rows];
    [rows[index], rows[targetIndex]] = [rows[targetIndex], rows[index]];
    record.rows = rows;
    await saveRecord(record);
    await restackMoodboard(record);
    return {};
  },

  async deleteCategory({ moodboardId, frameId }) {
    const record = state.moodboards.get(moodboardId);
    const row = record.rows.find((candidate) => candidate.frameId === frameId);
    const frame = await getItemOrNull(frameId);
    if (frame) {
      const settings = mergeSettings(record.settings);
      const frames = await getItemsByIds(record.rows.map((candidate) => candidate.frameId));
      const moodboardRight = Math.max(...frames.map((candidate) => frameLeft(candidate) + candidate.width));
      await spendCredits(COST_GET);
      const children = await frame.getChildren();
      const ownTextIds = new Set([row.titleId, row.descriptionId]);
      let releaseY = frameTop(frame);
      const releaseLeft = moodboardRight + 120;
      for (const child of children) {
        if (ownTextIds.has(child.id)) continue;
        // Tout ce qui n'est pas nos textes est détaché, jamais supprimé.
        await spendCredits(COST_ITEM);
        await frame.remove(child);
        const freed = await getItemOrNull(child.id);
        if (!freed) continue;
        if (freed.type === 'image') {
          freed.x = releaseLeft + freed.width / 2;
          freed.y = releaseY + freed.height / 2;
          releaseY += freed.height + settings.imageGap;
          await syncItem(freed, COST_IMAGE);
          await setManagedMetadata(freed, null);
        }
      }
      for (const textId of ownTextIds) {
        const text = textId ? await getItemOrNull(textId) : null;
        if (text) await miro.board.remove(text);
      }
      await miro.board.remove(frame);
    }
    await removeRowFromRecord(record, frameId);
    await restackMoodboard(record);
    return {};
  },

  async updateSettings({ moodboardId, settings: newSettings, autoArrange }) {
    const record = state.moodboards.get(moodboardId);
    if (newSettings) record.settings = userSettingsOf({ ...record.settings, ...newSettings });
    if (typeof autoArrange === 'boolean') record.autoArrange = autoArrange;
    await saveRecord(record);
    if (newSettings) {
      // Tailles de texte : le titre suit le réglage, la description suit la
      // taille par défaut de l'app.
      const settings = mergeSettings(record.settings);
      for (const row of record.rows) {
        const texts = [
          [row.titleId, settings.titleFontSize],
          [row.descriptionId, settings.descriptionFontSize],
        ];
        for (const [textId, fontSize] of texts) {
          const text = textId ? await getItemOrNull(textId) : null;
          if (text && text.style.fontSize !== fontSize) {
            text.style.fontSize = fontSize;
            await syncItem(text, COST_ITEM);
          }
        }
      }
      await commands.arrangeAll({ moodboardId });
    }
    return {};
  },

  async arrangeAll({ moodboardId, newWidth }) {
    const record = state.moodboards.get(moodboardId);
    for (const row of record.rows) await arrangeRow(row.frameId, newWidth ? { newWidth } : {});
    await restackMoodboard(record);
    notifyStateChanged();
    return {};
  },

  async alignWidths({ moodboardId }) {
    const record = state.moodboards.get(moodboardId);
    const frames = await getRowFrames(record);
    const width = alignedRowWidth(frames.map((frame) => ({ width: frame.width })));
    return commands.arrangeAll({ moodboardId, newWidth: width });
  },

  async addImagesFromUrls({ moodboardId, frameId, urls }) {
    const record = state.moodboards.get(moodboardId);
    const settings = mergeSettings(record.settings);
    const frame = await getItemOrNull(frameId);
    if (!frame) throw new Error('Catégorie introuvable');
    const createdIds = [];
    const failedUrls = [];
    for (const url of urls) {
      try {
        await spendCredits(COST_IMAGE);
        const image = await miro.board.createImage({
          url,
          x: frameLeft(frame) + frame.width - settings.framePadding - settings.imageHeight,
          y: frameTop(frame) + frame.height / 2,
          height: settings.imageHeight,
        });
        state.selfCreatedIds.add(image.id);
        // L'image doit tenir dans la frame pour y être ajoutée.
        if (image.width > frame.width - settings.framePadding * 2) {
          image.width = frame.width / 2;
          image.x = frameLeft(frame) + frame.width / 2;
          await syncItem(image, COST_IMAGE);
        }
        await spendCredits(COST_ITEM);
        await frame.add(image);
        createdIds.push(image.id);
      } catch (error) {
        failedUrls.push(url);
        debugLog('image refusée', url, error.message);
      }
    }
    await arrangeRow(frameId, { append: createdIds });
    await restackMoodboard(record);
    notifyStateChanged();
    return { added: createdIds.length, failed: failedUrls };
  },

  async zoomToMoodboard({ moodboardId }) {
    const record = state.moodboards.get(moodboardId);
    const frames = await getRowFrames(record);
    if (frames.length > 0) await miro.board.viewport.zoomTo(frames);
    return {};
  },

  async renameMoodboard({ moodboardId, name }) {
    const record = state.moodboards.get(moodboardId);
    record.name = name;
    await saveRecord(record);
    return {};
  },

  // Liste des catégories avec leur nom lu sur le board (pour le panneau).
  async describeMoodboard({ moodboardId }) {
    const record = state.moodboards.get(moodboardId);
    if (!record) return null;
    const titles = await getItemsByIds(record.rows.map((row) => row.titleId).filter(Boolean));
    const nameById = new Map(titles.map((title) => [title.id, plainText(title.content)]));
    return {
      ...record,
      settings: mergeSettings(record.settings),
      rows: record.rows.map((row) => ({ ...row, name: nameById.get(row.titleId) || 'Sans titre' })),
    };
  },
};

export function executeCommand(name, args) {
  if (!commands[name]) return Promise.reject(new Error(`commande inconnue : ${name}`));
  return runExclusive(async () => {
    await refreshRecordsFromStorage();
    return commands[name](args || {});
  });
}

// Pour le panneau : à quel moodboard appartient un élément sélectionné ?
export function moodboardOfItem(item) {
  if (state.frameToMoodboard.has(item.id)) return state.frameToMoodboard.get(item.id);
  const frameId = item.parentId || state.imageToFrame.get(item.id) || state.textToFrame.get(item.id);
  return frameId ? state.frameToMoodboard.get(frameId) || null : null;
}
