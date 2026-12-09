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
  needsUpdate,
  alignedRowWidth,
  roundPosition,
  imageBlockHeightFor,
  estimateRequiredColumnWidth,
  moodboardColumnWidth,
  scaledSettings,
  safeScalePercent,
  uniformScaleRatio,
} from './layout.js';
import * as storage from './storage.js';
import { spendCredits, creditsSpentLastMinute, COST_IMAGE, COST_ITEM, COST_GET } from './rate-limiter.js';

export const METADATA_KEY = 'moodboardRange';

// Les seuls réglages enregistrés dans un moodboard (ceux du panneau). Les
// autres (marges, taille de la description...) viennent de DEFAULT_SETTINGS,
// pour que les améliorations s'appliquent aussi aux moodboards existants.
const USER_SETTING_KEYS = ['imageHeight', 'imageGap', 'rowGap', 'titleColumnWidth', 'titleFontSize', 'scalePercent'];
function userSettingsOf(settings) {
  const userSettings = {};
  for (const key of USER_SETTING_KEYS) {
    if (settings && Number.isFinite(settings[key])) userSettings[key] = settings[key];
  }
  return userSettings;
}
const DEBOUNCE_MS = 400;
const POSITION_TOLERANCE = 1; // en dp : en dessous, on considère que rien n'a bougé
const STORAGE_REFRESH_MS = 5000;
const FRAME_FILL_COLOR = '#ffffff';
// Cadre général du moodboard : il contient toutes les lignes, porte le nom
// du moodboard, et permet de tout déplacer d'un coup.
const CONTAINER_FILL_COLOR = '#f1f0ec';
const CONTAINER_PADDING = 60;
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
  containerOrigin: new Map(), // containerId -> { left, top } coin haut-gauche sur le board
  containerToMoodboard: new Map(), // id du cadre général -> moodboardId
  moodboardsToUpgrade: new Set(), // moodboards à ranger une fois au démarrage
  moodboardsWithNewColumn: new Set(), // moodboards dont la colonne titre a changé de largeur
  dirtyRecords: new Set(), // moodboards modifiés, à écrire à la fin du traitement
  lastStorageRefresh: 0,
  selfCreatedIds: new Set(), // éléments créés par l'app (à ignorer dans items:create)
  previousSelection: [], // éléments sélectionnés juste avant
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

// Un appel à Miro qui ne répond jamais ne doit pas bloquer tout le
// rangement (constaté sur de gros boards) : au bout de 20 s, on abandonne
// cet appel avec une erreur, et la file d'attente continue.
const SDK_TIMEOUT_MS = 20000;
function withSdkTimeout(promise, label) {
  return Promise.race([
    promise,
    new Promise((resolve, reject) =>
      setTimeout(() => reject(new Error(`Miro ne répond pas (${label})`)), SDK_TIMEOUT_MS),
    ),
  ]);
}

async function syncItem(item, cost) {
  await spendCredits(cost);
  await withSdkTimeout(item.sync(), 'sync');
}

async function getItemOrNull(itemId) {
  if (!itemId) return null;
  try {
    await spendCredits(COST_ITEM);
    return await withSdkTimeout(miro.board.getById(itemId), 'getById');
  } catch {
    return null;
  }
}

async function getItemsByIds(itemIds) {
  if (itemIds.length === 0) return [];
  await spendCredits(COST_GET);
  try {
    return await withSdkTimeout(miro.board.get({ id: itemIds }), 'get');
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
  state.dirtyRecords.delete(record.id);
  notifyStateChanged();
}

// Modification d'un moodboard à écrire plus tard (une seule écriture à la
// fin du traitement en cours, au lieu d'une par détail).
function markDirty(record) {
  state.dirtyRecords.add(record.id);
}

async function flushDirtyRecords() {
  for (const moodboardId of [...state.dirtyRecords]) {
    const record = state.moodboards.get(moodboardId);
    state.dirtyRecords.delete(moodboardId);
    if (record) await storage.saveMoodboard(record).catch((error) => debugLog('écriture en échec', error.message));
  }
}

// --- Chargement au démarrage ----------------------------------------------------------

export async function loadState() {
  const records = await storage.loadAllMoodboards();
  for (const record of records) {
    record.settings = userSettingsOf(record.settings);
    state.moodboards.set(record.id, record);
    if (record.containerId) state.containerToMoodboard.set(record.containerId, record.id);
    const frames = await getRowFrames(record);
    const existingFrameIds = new Set(frames.map((frame) => frame.id));
    const rowCountBefore = record.rows.length;
    record.rows = record.rows.filter((row) => existingFrameIds.has(row.frameId));
    for (const row of record.rows) registerRow(record.id, row);
    // Moodboard d'une version précédente (frames de catégorie titrées) : on
    // le range une fois pour le mettre à niveau.
    if (frames.some((frame) => frame.title)) state.moodboardsToUpgrade.add(record.id);
    for (const frame of frames) {
      rememberFrame(frame);
      // Images enregistrées pour cette ligne : si l'une n'est plus dans la
      // frame (détachée par Miro), le prochain rangement la rattachera.
      const row = record.rows.find((candidate) => candidate.frameId === frame.id);
      for (const imageId of (row && row.imageIds) || []) state.imageToFrame.set(imageId, frame.id);
      await spendCredits(COST_GET);
      const children = await withSdkTimeout(frame.getChildren(), 'getChildren');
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
// rect : position de la ligne sur le board (absoluteRect).
// top : bord haut voulu pour le texte, sur le board (par défaut, en haut
// de la ligne). Miro refuse un enfant qui dépasse de sa frame : on place
// donc le texte d'après sa vraie hauteur, et on agrandit la ligne si le
// texte ne tient pas (le rangement la remet ensuite à la bonne taille).
async function createRowText(frame, record, role, content, rect, top = null) {
  const settings = scaledSettings(record.settings);
  const columnWidth = moodboardColumnWidth(
    settings.titleColumnWidth,
    record.rows.map((candidate) => candidate.requiredColumnWidth),
  );
  const isTitle = role === 'title';
  const wantedTop = top ?? rect.top + settings.framePadding;
  const text = await withSdkTimeout(miro.board.createText({
    content: isTitle ? titleHtml(content) : descriptionHtml(content),
    style: {
      color: isTitle ? TITLE_COLOR : DESCRIPTION_COLOR,
      fontFamily: TEXT_FONT,
      fontSize: isTitle ? settings.titleFontSize : settings.descriptionFontSize,
      textAlign: 'left',
    },
    x: rect.left + settings.framePadding + columnWidth / 2,
    y: wantedTop + settings.titleFontSize,
    width: columnWidth,
  }), 'create');
  state.selfCreatedIds.add(text.id);
  try {
    text.y = wantedTop + text.height / 2;
    await syncItem(text, COST_ITEM);
    const neededHeight = wantedTop + text.height + settings.framePadding - rect.top;
    if (neededHeight > frame.height) {
      frame.height = Math.ceil(neededHeight);
      frame.y = rect.top + frame.height / 2;
      await syncItem(frame, COST_ITEM);
      rect.height = frame.height;
    }
    await spendCredits(COST_ITEM);
    await withSdkTimeout(frame.add(text), 'add');
  } catch (error) {
    await removeQuietly(text);
    throw error;
  }
  await setManagedMetadata(text, { moodboardId: record.id, rowId: frame.id, role });
  return getItemOrNull(text.id);
}

// Supprime un élément créé par l'app quand une création échoue à mi-chemin,
// pour ne pas laisser de morceaux sur le board.
async function removeQuietly(item) {
  try {
    await spendCredits(COST_ITEM);
    await withSdkTimeout(miro.board.remove(item), 'remove');
  } catch (error) {
    debugLog('suppression impossible', item.id, error.message);
  }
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
  const settings = scaledSettings(record.settings);

  const frame = await getItemOrNull(frameId);
  if (!frame) {
    await removeRowFromRecord(record, frameId);
    return null;
  }
  const container = await getContainer(record);
  await spendCredits(COST_GET);
  let children = await withSdkTimeout(frame.getChildren(), 'getChildren');
  const widthBeforeRepair = frame.width;
  const heightBeforeRepair = frame.height;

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
      // Les orphelines sont en coordonnées du board, la ligne en coordonnées
      // du cadre général : on passe par la position de la ligne sur le board.
      const rect = absoluteRect(frame, container);
      const left = frameLeft(frame);
      const top = frameTop(frame);
      const neededWidth = Math.max(frame.width, ...orphans.map((orphan) => orphan.x + orphan.width / 2 + 10 - rect.left));
      const neededHeight = Math.max(frame.height, ...orphans.map((orphan) => orphan.y + orphan.height / 2 + 10 - rect.top));
      if (container) await growContainerToFit(container, left + neededWidth, top + neededHeight);
      frame.width = neededWidth;
      frame.height = neededHeight;
      frame.x = left + frame.width / 2;
      frame.y = top + frame.height / 2;
      await syncItem(frame, COST_ITEM);
      for (const orphan of orphans) {
        try {
          await spendCredits(COST_ITEM);
          await withSdkTimeout(frame.add(orphan), 'add');
        } catch (error) {
          debugLog('orpheline non rattachée', orphan.id, error.message);
        }
      }
      debugLog(`${orphans.length} image(s) orpheline(s) rattachée(s)`);
      await spendCredits(COST_GET);
      children = await withSdkTimeout(frame.getChildren(), 'getChildren');
    }
  }

  // Textes : on les recrée s'ils ont été supprimés, et on leur rend la largeur
  // de la colonne (Miro la réduit quand on modifie le texte).
  let title = children.find((child) => child.id === row.titleId);
  if (!title) {
    title = await createRowText(frame, record, 'title', 'Sans titre', absoluteRect(frame, container));
    row.titleId = title.id;
    registerRow(record.id, row);
    markDirty(record);
  }
  let description = row.descriptionId ? children.find((child) => child.id === row.descriptionId) : null;
  if (row.descriptionId && !description) {
    // Description effacée par l'utilisateur : la ligne s'en passe.
    state.textToFrame.delete(row.descriptionId);
    row.descriptionId = null;
    markDirty(record);
  }
  // Nom de la catégorie, gardé pour le panneau (évite de relire les titres).
  const rowName = plainText(title.content) || 'Sans titre';
  if (row.name !== rowName) {
    row.name = rowName;
    markDirty(record);
  }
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
  const settingsWithColumn = (width) => ({ ...settings, titleColumnWidth: width });
  const textBlockHeight = () =>
    title.height + (description ? settings.titleDescriptionGap + description.height : 0);

  // Donne aux textes la largeur demandée (Miro la réduit aussi quand on
  // modifie un texte) puis relit leur hauteur, que seul Miro sait calculer.
  // Les textes lus avec les enfants de la frame ont déjà leur hauteur : on
  // ne les relit que si on vient de changer leur largeur.
  async function measureTextsAt(width) {
    let changed = false;
    for (const text of [title, description]) {
      if (text && Math.abs(text.width - width) >= 0.5) {
        text.width = width;
        await syncItem(text, COST_ITEM);
        changed = true;
      }
    }
    if (changed) {
      title = (await getItemOrNull(title.id)) || title;
      if (description) description = (await getItemOrNull(description.id)) || description;
    }
    return textBlockHeight();
  }

  // Largeur de colonne commune au moodboard : la plus grande dont une ligne
  // a besoin (voir moodboardColumnWidth dans layout.js).
  let columnWidth = moodboardColumnWidth(
    settings.titleColumnWidth,
    record.rows.map((candidate) => candidate.requiredColumnWidth),
  );
  let measuredTextHeight = await measureTextsAt(columnWidth);

  // Ordre actuel des images qui ne bougent pas, lu sur le board, puis
  // insertion des images lâchées à l'endroit du dépôt.
  const layoutInputAt = (width) => ({
    rowWidth,
    titleHeight: title.height,
    descriptionHeight: description ? description.height : 0,
    settings: settingsWithColumn(width),
  });
  let order = readingOrder(
    images
      .filter((image) => !movingIds.has(image.id))
      .map((image) => ({ id: image.id, centerX: image.x, centerY: image.y, height: image.height })),
  );
  for (const insert of inserts) {
    const layoutWithoutIt = computeRowLayout({ ...layoutInputAt(columnWidth), images: order.map(toLayoutImage) });
    const insertionIndex = findInsertionIndex(layoutWithoutIt, insert.dropPoint);
    order = insertAt(order, insert.imageId, insertionIndex);
  }
  order = [...order, ...appended];
  const layoutImages = order.map(toLayoutImage);

  // Le bloc titre + description ne doit pas dépasser la hauteur des images :
  // sinon on élargit la colonne de cette ligne (estimation, puis
  // vérification sur le board).
  const fitsAt = (width, textHeight) =>
    textHeight <= imageBlockHeightFor({ images: layoutImages, rowWidth, settings: settingsWithColumn(width) }) + 0.5;
  const maximumColumnWidth = Math.max(settings.titleColumnWidth, Math.floor(rowWidth / 2));
  let requiredWidth = estimateRequiredColumnWidth({
    images: layoutImages,
    rowWidth,
    settings,
    measuredTextHeight,
    measuredAtWidth: columnWidth,
  });
  if (!fitsAt(columnWidth, measuredTextHeight)) {
    let candidate = Math.min(maximumColumnWidth, Math.max(requiredWidth, columnWidth + 10));
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const heightAtCandidate = await measureTextsAt(candidate);
      if (fitsAt(candidate, heightAtCandidate) || candidate >= maximumColumnWidth) break;
      const nextEstimate = estimateRequiredColumnWidth({
        images: layoutImages,
        rowWidth,
        settings,
        measuredTextHeight: heightAtCandidate,
        measuredAtWidth: candidate,
      });
      candidate = Math.min(maximumColumnWidth, Math.max(nextEstimate, candidate + 20));
    }
    requiredWidth = candidate;
  } else if (Number.isFinite(row.requiredColumnWidth) && requiredWidth < row.requiredColumnWidth) {
    // Le texte tient à la largeur actuelle et l'estimation dit qu'il
    // tiendrait plus étroit. L'estimation est approximative : si on la
    // croit sans vérifier, la colonne rétrécit, le texte ne tient plus, la
    // colonne s'élargit, et ainsi de suite à chaque rangement (constaté).
    // On mesure donc avant de baisser l'exigence de la ligne.
    const heightAtEstimate = await measureTextsAt(requiredWidth);
    if (!fitsAt(requiredWidth, heightAtEstimate)) {
      requiredWidth = Math.min(row.requiredColumnWidth, columnWidth);
    }
  }
  if (row.requiredColumnWidth !== requiredWidth) {
    row.requiredColumnWidth = requiredWidth;
    markDirty(record);
  }
  const newColumnWidth = moodboardColumnWidth(
    settings.titleColumnWidth,
    record.rows.map((candidate) => candidate.requiredColumnWidth),
  );
  if (newColumnWidth !== columnWidth) {
    // Toutes les lignes du moodboard devront suivre la nouvelle largeur.
    state.moodboardsWithNewColumn.add(record.id);
    debugLog(`colonne titre : ${columnWidth} -> ${newColumnWidth}`);
    columnWidth = newColumnWidth;
  }
  measuredTextHeight = await measureTextsAt(columnWidth);

  const layout = computeRowLayout({ ...layoutInputAt(columnWidth), images: layoutImages });

  // On garde la liste des images de la ligne dans l'enregistrement du
  // moodboard (pour retrouver une image détachée même après un rechargement).
  const previousImageIds = (row.imageIds || []).join(',');
  if (order.join(',') !== previousImageIds) {
    row.imageIds = [...order];
    markDirty(record);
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
    // Le cadre général doit pouvoir contenir la ligne agrandie.
    if (container) await growContainerToFit(container, left + grownWidth, top + grownHeight);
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
    // Positions et largeurs entières : Miro peut arrondir de son côté, et une
    // différence d'une fraction de dp ne doit jamais redéplacer une image
    // (chaque déplacement d'image coûte 500 crédits).
    const target = {
      centerX: Math.round(placement.centerX),
      centerY: Math.round(placement.centerY),
      width: Math.round(placement.width),
    };
    const current = { centerX: image.x, centerY: image.y, width: image.width };
    if (needsUpdate(current, target, POSITION_TOLERANCE)) {
      tasks.push(async () => {
        if (Math.abs(image.width - target.width) >= POSITION_TOLERANCE) image.width = target.width;
        image.x = target.centerX;
        image.y = target.centerY;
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
    const textTarget = { centerX: Math.round(target.centerX), centerY: Math.round(target.centerY) };
    if (needsUpdate({ centerX: text.x, centerY: text.y }, textTarget, POSITION_TOLERANCE)) {
      tasks.push(async () => {
        text.x = textTarget.centerX;
        text.y = textTarget.centerY;
        await syncItem(text, COST_ITEM);
      });
    }
  }
  await runWithConcurrency(tasks, 6);

  // 3. Mettre la frame à sa taille finale. Son titre Miro reste vide : le
  // vrai titre est le texte à l'intérieur.
  // Place occupée par les enfants, telle qu'on vient de la ranger.
  const childBounds = { top: Infinity, bottom: 0, left: Infinity, right: 0 };
  const extendBounds = (centerX, centerY, width, height) => {
    childBounds.top = Math.min(childBounds.top, centerY - height / 2);
    childBounds.bottom = Math.max(childBounds.bottom, centerY + height / 2);
    childBounds.left = Math.min(childBounds.left, centerX - width / 2);
    childBounds.right = Math.max(childBounds.right, centerX + width / 2);
  };
  for (const placement of layout.placements) {
    extendBounds(placement.centerX, placement.centerY, placement.width, placement.height);
  }
  extendBounds(layout.title.centerX, layout.title.centerY, columnWidth, title.height);
  if (description) extendBounds(layout.description.centerX, layout.description.centerY, columnWidth, description.height);
  const knownChildren = children.length === images.length + (description ? 2 : 1);

  const finalFrame = await resizeFrameSafely(
    frameId,
    { width: layout.rowWidth, height: layout.rowHeight, left, top, title: '' },
    frame,
    knownChildren ? childBounds : null,
  );
  const result = finalFrame || frame;
  rememberFrame(result);
  // La ligne a-t-elle changé de taille ? (sinon inutile de réempiler)
  result.sizeChanged =
    Math.abs(widthBeforeRepair - layout.rowWidth) >= 0.5 || Math.abs(heightBeforeRepair - layout.rowHeight) >= 0.5;
  return result;
}

// Rétrécit une frame sans que Miro refuse.
// Constat sur un vrai board : Miro vérifie que les enfants tiennent dans la
// nouvelle taille centrée sur l'ANCIEN centre de la frame, avant de la
// déplacer. Rétrécir d'un coup de 560 à 304 de haut fait donc "sortir" le
// titre par le haut. On rétrécit par étapes : à chaque étape, la frame ne
// perd pas plus de deux fois la marge libre au-dessus (et à gauche) de ses
// enfants.
//
// knownFrame : la frame telle qu'on vient de la lire (évite une relecture).
// childBounds : la place occupée par ses enfants { top, bottom, left, right },
// relative au coin haut-gauche, quand on la connaît (on vient de les placer).
// Sans cela, ou si Miro refuse quand même (un élément qui n'est pas à nous
// dans la frame), on relit les enfants.
async function resizeFrameSafely(frameId, target, knownFrame = null, childBounds = null) {
  let frame = knownFrame || (await getItemOrNull(frameId));
  if (!frame) return null;
  let bounds = childBounds;
  let rereadDone = false;
  for (let step = 0; step < 25; step += 1) {
    const widthDone = Math.abs(frame.width - target.width) < 0.5;
    const heightDone = Math.abs(frame.height - target.height) < 0.5;
    const leftDone = Math.abs(frameLeft(frame) - target.left) < 0.5;
    const topDone = Math.abs(frameTop(frame) - target.top) < 0.5;
    if (widthDone && heightDone && leftDone && topDone && frame.title === target.title) return frame;

    let nextWidth = target.width;
    let nextHeight = target.height;
    const shrinking = frame.width > target.width + 0.5 || frame.height > target.height + 0.5;
    if (shrinking) {
      if (!bounds) {
        await spendCredits(COST_GET);
        const children = await withSdkTimeout(frame.getChildren(), 'getChildren');
        bounds = { top: frame.height, bottom: 0, left: frame.width, right: 0 };
        for (const child of children) {
          bounds.top = Math.min(bounds.top, child.y - child.height / 2);
          bounds.bottom = Math.max(bounds.bottom, child.y + child.height / 2);
          bounds.left = Math.min(bounds.left, child.x - child.width / 2);
          bounds.right = Math.max(bounds.right, child.x + child.width / 2);
        }
      }
      const freeTop = bounds.top;
      const freeBottom = frame.height - bounds.bottom;
      const freeLeft = bounds.left;
      const freeRight = frame.width - bounds.right;
      const maxHeightLoss = Math.max(2, 2 * Math.min(freeTop, freeBottom) - 2);
      const maxWidthLoss = Math.max(2, 2 * Math.min(freeLeft, freeRight) - 2);
      if (frame.height > target.height) nextHeight = Math.max(target.height, frame.height - maxHeightLoss);
      if (frame.width > target.width) nextWidth = Math.max(target.width, frame.width - maxWidthLoss);
    }
    const previous = { width: frame.width, height: frame.height, x: frame.x, y: frame.y, title: frame.title };
    frame.width = nextWidth;
    frame.height = nextHeight;
    frame.x = target.left + nextWidth / 2;
    frame.y = target.top + nextHeight / 2;
    frame.title = target.title;
    try {
      await syncItem(frame, COST_ITEM);
    } catch (error) {
      if (!rereadDone) {
        // La place des enfants n'était pas celle qu'on croyait : on relit.
        rereadDone = true;
        bounds = null;
        frame = (await getItemOrNull(frameId)) || Object.assign(frame, previous);
        continue;
      }
      debugLog('frame non redimensionnée', frameId, error.message);
      return getItemOrNull(frameId);
    }
  }
  return frame;
}

// --- Cadre général du moodboard -------------------------------------------------------

// Les lignes sont des enfants du cadre général : leurs coordonnées sont
// relatives au coin haut-gauche du cadre. Ces fonctions donnent la position
// d'une ligne sur le board, quand on en a besoin (créer un texte, poser une
// image libérée...).
async function getContainer(record) {
  const container = record.containerId ? await getItemOrNull(record.containerId) : null;
  if (container) await rememberContainerOrigin(container);
  return container;
}

// Coin haut-gauche du cadre général sur le board. Quand le cadre est
// lui-même rangé dans une autre frame (une section du board, par exemple),
// Miro donne sa position relative à cette frame : il faut remonter les
// frames parentes pour avoir la vraie position sur le board.
async function rememberContainerOrigin(container) {
  let left = frameLeft(container);
  let top = frameTop(container);
  let parentId = container.parentId;
  for (let depth = 0; parentId && depth < 10; depth += 1) {
    const parent = await getItemOrNull(parentId);
    if (!parent) break;
    left += frameLeft(parent);
    top += frameTop(parent);
    parentId = parent.parentId;
  }
  const origin = { left, top };
  state.containerOrigin.set(container.id, origin);
  return origin;
}

function containerLeft(container) {
  const origin = state.containerOrigin.get(container.id);
  return origin ? origin.left : frameLeft(container);
}

function containerTop(container) {
  const origin = state.containerOrigin.get(container.id);
  return origin ? origin.top : frameTop(container);
}

function absoluteRect(frame, container) {
  const offsetLeft = container && frame.parentId === container.id ? containerLeft(container) : 0;
  const offsetTop = container && frame.parentId === container.id ? containerTop(container) : 0;
  return {
    left: offsetLeft + frameLeft(frame),
    top: offsetTop + frameTop(frame),
    width: frame.width,
    height: frame.height,
  };
}

// Agrandit le cadre (vers la droite et vers le bas seulement) pour qu'il
// contienne le rectangle donné, en coordonnées relatives au cadre.
async function growContainerToFit(container, neededRight, neededBottom) {
  const width = Math.max(container.width, neededRight + CONTAINER_PADDING);
  const height = Math.max(container.height, neededBottom + CONTAINER_PADDING);
  if (width <= container.width + 0.5 && height <= container.height + 0.5) return container;
  const left = frameLeft(container);
  const top = frameTop(container);
  container.width = width;
  container.height = height;
  container.x = left + width / 2;
  container.y = top + height / 2;
  await syncItem(container, COST_ITEM);
  return container;
}

// Crée le cadre général s'il n'existe pas (moodboards créés avant cette
// version) en entourant les lignes existantes.
async function ensureContainer(record) {
  const existing = await getContainer(record);
  if (existing) return existing;
  const frames = [];
  for (const row of record.rows) {
    let frame = await getItemOrNull(row.frameId);
    if (!frame) continue;
    if (frame.parentId) {
      const parent = await getItemOrNull(frame.parentId);
      if (parent) {
        await spendCredits(COST_ITEM);
        await withSdkTimeout(parent.remove(frame), 'remove');
      }
      frame = (await getItemOrNull(row.frameId)) || frame;
    }
    frames.push(frame);
  }
  const settings = scaledSettings(record.settings);
  const anchor = record.anchor || { left: 0, top: 0 };
  const left = frames.length > 0 ? Math.min(...frames.map(frameLeft)) - CONTAINER_PADDING : anchor.left;
  const top = frames.length > 0 ? Math.min(...frames.map(frameTop)) - CONTAINER_PADDING : anchor.top;
  const right = frames.length > 0
    ? Math.max(...frames.map((frame) => frameLeft(frame) + frame.width)) + CONTAINER_PADDING
    : left + settings.defaultRowWidth + CONTAINER_PADDING * 2;
  const bottom = frames.length > 0
    ? Math.max(...frames.map((frame) => frameTop(frame) + frame.height)) + CONTAINER_PADDING
    : top + 600;
  const container = await withSdkTimeout(miro.board.createFrame({
    title: record.name,
    style: { fillColor: CONTAINER_FILL_COLOR },
    x: left + (right - left) / 2,
    y: top + (bottom - top) / 2,
    width: right - left,
    height: bottom - top,
  }), 'create');
  state.selfCreatedIds.add(container.id);
  for (const frame of frames) {
    try {
      await spendCredits(COST_ITEM);
      await withSdkTimeout(container.add(frame), 'add');
    } catch (error) {
      debugLog('ligne non placée dans le cadre général', frame.id, error.message);
    }
  }
  record.containerId = container.id;
  state.containerToMoodboard.set(container.id, record.id);
  await saveRecord(record);
  debugLog('cadre général créé pour', record.name);
  return getItemOrNull(container.id);
}

// Remet une ligne dans le cadre général si elle en est sortie (glissée
// dehors, ou emboîtée par Miro dans une autre ligne). Rend la position
// verticale où l'utilisateur l'a lâchée (relative au cadre), pour l'ordre.
async function putRowBackInContainer(frame, container) {
  if (frame.parentId === container.id) return { frame, droppedCenterY: frame.y };
  let current = frame;
  if (current.parentId) {
    const parent = await getItemOrNull(current.parentId);
    if (parent && parent.type === 'frame') {
      // Emboîtée dans une autre ligne : on la sort de cette ligne.
      const parentRect = absoluteRect(parent, container);
      const absoluteCenterY = parentRect.top + current.y;
      await spendCredits(COST_ITEM);
      await withSdkTimeout(parent.remove(current), 'remove');
      current = (await getItemOrNull(current.id)) || current;
      if (current.parentId === container.id) {
        return { frame: current, droppedCenterY: absoluteCenterY - containerTop(container) };
      }
    }
  }
  // Ligne posée hors du cadre : on la ramène dedans, en bas.
  const droppedCenterY = current.y - containerTop(container);
  const relativeTop = Math.max(CONTAINER_PADDING, container.height - CONTAINER_PADDING);
  await growContainerToFit(container, CONTAINER_PADDING + current.width, relativeTop + current.height);
  current.x = containerLeft(container) + CONTAINER_PADDING + current.width / 2;
  current.y = containerTop(container) + relativeTop + current.height / 2;
  await syncItem(current, COST_ITEM);
  try {
    await spendCredits(COST_ITEM);
    await withSdkTimeout(container.add(current), 'add');
    debugLog('ligne remise dans le cadre général', current.id);
  } catch (error) {
    debugLog('ligne impossible à remettre dans le cadre', current.id, error.message);
  }
  return { frame: (await getItemOrNull(current.id)) || current, droppedCenterY };
}

// Frames des lignes d'un moodboard, dans l'ordre enregistré, toutes dans le
// cadre général. droppedCenterY donne, pour chaque ligne, la position
// verticale où elle se trouvait avant d'être remise en place.
async function getRowFrames(record, droppedCenterY = null, knownContainer = null) {
  const container = knownContainer || (await ensureContainer(record));
  const frames = await getItemsByIds(record.rows.map((row) => row.frameId));
  const result = [];
  for (const frame of frames) {
    if (container && frame.parentId !== container.id) {
      const repaired = await putRowBackInContainer(frame, container);
      if (droppedCenterY) droppedCenterY.set(frame.id, repaired.droppedCenterY);
      result.push(repaired.frame);
    } else {
      if (droppedCenterY) droppedCenterY.set(frame.id, frame.y);
      result.push(frame);
    }
  }
  return result;
}

// Empile les lignes dans le cadre général, dans l'ordre enregistré, puis
// ajuste le cadre à son contenu.
async function restackMoodboard(record) {
  const settings = scaledSettings(record.settings);
  const padding = settings.containerPadding;
  let container = await ensureContainer(record);
  const frames = await getRowFrames(record, null, container);
  const framesById = new Map(frames.map((frame) => [frame.id, frame]));
  const orderedFrames = record.rows.map((row) => framesById.get(row.frameId)).filter(Boolean);
  const placedRows = stackRows({
    rows: orderedFrames.map((frame) => ({ id: frame.id, width: frame.width, height: frame.height })),
    anchor: { left: padding, top: padding },
    rowGap: settings.rowGap,
  });
  const contentRight = Math.max(padding + 200, ...placedRows.map((row) => row.left + row.width));
  const contentBottom = placedRows.length > 0
    ? placedRows[placedRows.length - 1].top + placedRows[placedRows.length - 1].height
    : padding + 200;
  if (container) container = await growContainerToFit(container, contentRight, contentBottom);

  const moves = placedRows
    .map((placedRow) => ({ placedRow, frame: framesById.get(placedRow.id) }))
    .filter(({ frame, placedRow }) =>
      needsUpdate({ centerX: frame.x, centerY: frame.y }, { centerX: placedRow.centerX, centerY: placedRow.centerY }),
    );
  for (const { frame, placedRow } of moves) {
    frame.x = placedRow.centerX;
    frame.y = placedRow.centerY;
    await syncItem(frame, COST_ITEM);
  }
  for (const frame of orderedFrames) rememberFrame(frame);

  if (container) {
    await resizeFrameSafely(
      container.id,
      {
        width: contentRight + padding,
        height: contentBottom + padding,
        left: frameLeft(container),
        top: frameTop(container),
        title: record.name,
      },
      container,
      { top: padding, left: padding, bottom: contentBottom, right: contentRight },
    );
  }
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

// Cadre général qui contient ce point du board (pour une image lâchée sans
// que Miro la rattache à rien).
async function findContainerAt(boardX, boardY) {
  for (const record of state.moodboards.values()) {
    const container = await getContainer(record);
    if (!container) continue;
    const left = containerLeft(container);
    const top = containerTop(container);
    const insideX = boardX >= left && boardX <= left + container.width;
    const insideY = boardY >= top && boardY <= top + container.height;
    if (insideX && insideY) return container.id;
  }
  return null;
}

// Range dans la ligne la plus proche (en hauteur) une image lâchée dans le
// cadre général hors de toute ligne. Rend { frameId, dropPoint } ou null.
async function moveImageIntoNearestRow(image, parentContainerId, freeContainerId = null) {
  const containerId = parentContainerId || freeContainerId;
  const record = state.moodboards.get(state.containerToMoodboard.get(containerId));
  if (!record || record.rows.length === 0) return null;
  const container = await getItemOrNull(containerId);
  if (!container) return null;
  await rememberContainerOrigin(container);
  // Position de l'image dans le cadre général.
  const relativeX = parentContainerId ? image.x : image.x - containerLeft(container);
  const relativeY = parentContainerId ? image.y : image.y - containerTop(container);
  const frames = await getItemsByIds(record.rows.map((row) => row.frameId));
  let nearest = null;
  for (const frame of frames) {
    const top = frameTop(frame);
    const bottom = top + frame.height;
    const distance = relativeY < top ? top - relativeY : relativeY > bottom ? relativeY - bottom : 0;
    if (!nearest || distance < nearest.distance) nearest = { frame, distance };
  }
  if (!nearest) return null;
  const frame = nearest.frame;
  const dropPoint = {
    x: Math.min(Math.max(relativeX - frameLeft(frame), 0), frame.width),
    y: Math.min(Math.max(relativeY - frameTop(frame), 0), frame.height),
  };
  try {
    let current = image;
    if (parentContainerId) {
      await spendCredits(COST_ITEM);
      await withSdkTimeout(container.remove(current), 'remove');
      current = (await getItemOrNull(image.id)) || current;
    }
    // On pose l'image au milieu de la ligne (sur le board) pour pouvoir l'y ajouter.
    const rect = absoluteRect(frame, container);
    const scale = Math.min(1, (frame.width * 0.5) / current.width, (frame.height * 0.5) / current.height);
    if (scale < 1) current.width = current.width * scale;
    current.x = rect.left + frame.width / 2;
    current.y = rect.top + frame.height / 2;
    await syncItem(current, COST_IMAGE);
    await spendCredits(COST_ITEM);
    await withSdkTimeout(frame.add(current), 'add');
    return { frameId: frame.id, dropPoint };
  } catch (error) {
    debugLog('image non rangée dans la ligne la plus proche', image.id, error.message);
    return null;
  }
}

// Un autre onglet (ou une autre personne) a pu modifier les moodboards :
// on relit les enregistrements avant de traiter quoi que ce soit.
async function refreshRecordsFromStorage() {
  state.lastStorageRefresh = Date.now();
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
    if (record.containerId) state.containerToMoodboard.set(record.containerId, record.id);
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
  const onlySelections = events.every((event) => event.kind === 'selection');
  if (!onlySelections && Date.now() - state.lastStorageRefresh > STORAGE_REFRESH_MS) {
    await refreshRecordsFromStorage();
  }

  // Travail à faire, regroupé par ligne et par moodboard.
  const rowWork = new Map(); // frameId -> { inserts: [], newWidth, newLeft }
  const moodboardsToRestack = new Set();
  const moodboardsMoved = new Set();
  const deletedIds = new Set();
  let createdFrameCount = 0;

  function workFor(frameId) {
    if (!rowWork.has(frameId)) rowWork.set(frameId, { inserts: [] });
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

  // Scale fait avec Miro sur un moodboard entier (tout sélectionner, puis
  // agrandir ou réduire) : les lignes ont leur largeur et leur hauteur
  // multipliées par le même facteur. Au lieu de traiter chaque image comme
  // déplacée (ce qui cassait tout), on en fait la nouvelle échelle du
  // moodboard, comme si on l'avait changée dans le panneau.
  const scaledMoodboards = new Map(); // moodboardId -> facteur
  const ratiosByMoodboard = new Map();
  for (const item of latestItems.values()) {
    if (item.type !== 'frame' || !state.frameToMoodboard.has(item.id)) continue;
    const ratio = uniformScaleRatio(state.frameGeometry.get(item.id), item);
    if (ratio === null) continue;
    const moodboardId = state.frameToMoodboard.get(item.id);
    if (!ratiosByMoodboard.has(moodboardId)) ratiosByMoodboard.set(moodboardId, []);
    ratiosByMoodboard.get(moodboardId).push(ratio);
  }
  for (const [moodboardId, ratios] of ratiosByMoodboard) {
    const record = state.moodboards.get(moodboardId);
    if (!record || !record.autoArrange) continue;
    // Au moins la moitié des lignes : une seule ligne agrandie à la main
    // n'est pas un changement d'échelle de tout le moodboard.
    if (ratios.length < Math.max(1, Math.ceil(record.rows.length / 2))) continue;
    ratios.sort((first, second) => first - second);
    scaledMoodboards.set(moodboardId, ratios[Math.floor(ratios.length / 2)]);
  }
  const belongsToScaledMoodboard = (item) => {
    if (scaledMoodboards.size === 0) return false;
    const moodboardId = state.containerToMoodboard.get(item.id) || moodboardOfItem(item);
    return Boolean(moodboardId) && scaledMoodboards.has(moodboardId);
  };

  // Suppressions.
  for (const deletedId of deletedIds) {
    if (state.containerToMoodboard.has(deletedId)) {
      // Cadre général supprimé : le moodboard n'existe plus.
      const moodboardId = state.containerToMoodboard.get(deletedId);
      const record = state.moodboards.get(moodboardId);
      if (record) for (const row of record.rows) forgetRow(row);
      state.moodboards.delete(moodboardId);
      state.containerToMoodboard.delete(deletedId);
      await storage.deleteMoodboardRecord(moodboardId);
      notifyStateChanged();
      debugLog('moodboard supprimé avec son cadre', moodboardId);
    } else if (state.frameToMoodboard.has(deletedId)) {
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
    if (belongsToScaledMoodboard(item)) continue;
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
      } else if (item.parentId && state.containerToMoodboard.has(item.parentId)) {
        // Lâchée dans le cadre général, entre deux lignes : on la range dans
        // la ligne la plus proche.
        const target = await moveImageIntoNearestRow(item, item.parentId);
        if (target) {
          workFor(target.frameId).inserts.push({ imageId: item.id, dropPoint: target.dropPoint });
          if (previousFrameId && previousFrameId !== target.frameId) workFor(previousFrameId);
          state.imageToFrame.set(item.id, target.frameId);
        }
      } else if (previousFrameId) {
        // Sortie du moodboard : l'image redevient libre, à sa taille actuelle.
        state.imageToFrame.delete(item.id);
        state.imagePlacement.delete(item.id);
        await setManagedMetadata(item, null);
        workFor(previousFrameId);
        debugLog('image sortie du moodboard', item.id);
      } else if (wasCreated && !item.parentId) {
        // Lâchée sur une ligne sans y avoir été rattachée par Miro.
        const containerId = await findContainerAt(item.x, item.y);
        const target = containerId ? await moveImageIntoNearestRow(item, null, containerId) : null;
        if (target) {
          workFor(target.frameId).inserts.push({ imageId: item.id, dropPoint: target.dropPoint });
          state.imageToFrame.set(item.id, target.frameId);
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
    // (Plus de vérification à chaque sélection : trop coûteux en quota.
    // Après un Ctrl+Z, « Tout ranger » remet tout en ordre.)
    for (const frameId of touchedFrames) {
      workFor(frameId);
    }
  }

  // Moodboards passés à une nouvelle échelle par un scale Miro.
  for (const [moodboardId, ratio] of scaledMoodboards) {
    const record = state.moodboards.get(moodboardId);
    const oldScale = safeScalePercent(mergeSettings(record.settings).scalePercent);
    const newScale = safeScalePercent(oldScale * ratio);
    record.settings = { ...record.settings, scalePercent: newScale };
    await saveRecord(record);
    for (const row of record.rows) rowWork.delete(row.frameId);
    moodboardsMoved.delete(moodboardId);
    debugLog(`scale Miro détecté sur ${record.name} : x${ratio.toFixed(2)}`);
    await applyNewScale(record, newScale / oldScale, { resizeRows: false });
  }

  // Lignes déplacées à la main : nouvel ordre, d'après la hauteur où
  // chacune a été lâchée (déplacer tout le moodboard, c'est déplacer le
  // cadre général, qui emporte les lignes avec lui).
  for (const moodboardId of moodboardsMoved) {
    const record = state.moodboards.get(moodboardId);
    if (!record || !record.autoArrange) continue;
    const droppedCenterY = new Map();
    await getRowFrames(record, droppedCenterY);
    const newOrder = rowOrderFromPositions(
      record.rows
        .filter((row) => droppedCenterY.has(row.frameId))
        .map((row) => ({ id: row.frameId, centerY: droppedCenterY.get(row.frameId) })),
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
    const arranged = await arrangeRow(frameId, work);
    if (arranged && arranged.sizeChanged) moodboardsToRestack.add(record.id);
  }
  const followed = await followNewColumnWidths(new Set(rowWork.keys()));
  for (const moodboardId of followed) moodboardsToRestack.add(moodboardId);
  for (const moodboardId of moodboardsToRestack) {
    const record = state.moodboards.get(moodboardId);
    if (record && record.autoArrange) await restackMoodboard(record);
  }
  await flushDirtyRecords();
  if (rowWork.size > 0 || moodboardsToRestack.size > 0) {
    notifyStateChanged();
    debugLog(`crédits Miro dépensés sur la dernière minute : ${creditsSpentLastMinute()}`);
  }
}

// Quand la colonne titre d'un moodboard change de largeur, toutes ses
// lignes la suivent (pour que les images partent toutes du même bord).
async function followNewColumnWidths(alreadyArranged = new Set()) {
  const touched = new Set();
  for (let pass = 0; pass < 2 && state.moodboardsWithNewColumn.size > 0; pass += 1) {
    const moodboardIds = [...state.moodboardsWithNewColumn];
    state.moodboardsWithNewColumn.clear();
    for (const moodboardId of moodboardIds) {
      touched.add(moodboardId);
      const record = state.moodboards.get(moodboardId);
      if (!record) continue;
      for (const row of record.rows) {
        if (pass === 0 && alreadyArranged.has(row.frameId)) continue;
        await arrangeRow(row.frameId);
      }
    }
  }
  return touched;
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

export async function upgradeOldMoodboards() {
  for (const moodboardId of state.moodboardsToUpgrade) {
    debugLog('mise à niveau du moodboard', moodboardId);
    await executeCommand('arrangeAll', { moodboardId }).catch((error) => debugLog('mise à niveau en échec', error.message));
  }
  state.moodboardsToUpgrade.clear();
}

export function startListening() {
  miro.board.ui.on('items:create', (event) => queueEvent('create', event.items));
  miro.board.ui.on('experimental:items:update', (event) => queueEvent('update', event.items));
  miro.board.ui.on('items:delete', (event) => queueEvent('delete', event.items));
  miro.board.ui.on('selection:update', (event) => queueEvent('selection', event.items));
}

// Tailles de texte : le titre suit le réglage, la description suit la
// taille par défaut de l'app, les deux multipliées par l'échelle.
async function applyFontSizes(record) {
  const settings = scaledSettings(record.settings);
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
}

// Nouvelle échelle du moodboard (ratio = nouvelle / ancienne). Les largeurs
// de colonne mémorisées suivent ; les lignes aussi, sauf quand Miro les a
// déjà agrandies lui-même (scale fait à la main sur le board).
async function applyNewScale(record, ratio, { resizeRows }) {
  for (const row of record.rows) {
    if (Number.isFinite(row.requiredColumnWidth)) {
      row.requiredColumnWidth = Math.round(row.requiredColumnWidth * ratio);
    }
  }
  markDirty(record);
  await applyFontSizes(record);
  for (const row of record.rows) {
    let newWidth;
    if (resizeRows) {
      const frame = await getItemOrNull(row.frameId);
      if (frame) newWidth = Math.round(frame.width * ratio);
    }
    await arrangeRow(row.frameId, newWidth ? { newWidth } : {});
  }
  await followNewColumnWidths();
  await restackMoodboard(record);
  notifyStateChanged();
  debugLog(`échelle du moodboard ${record.name} : ${record.settings.scalePercent} %`);
}

// --- Commandes (envoyées par le panneau) ------------------------------------------------

async function createRow(record, name, description) {
  const settings = scaledSettings(record.settings);
  const padding = settings.containerPadding;
  const container = await ensureContainer(record);
  let width = settings.defaultRowWidth;
  let relativeTop = padding;
  if (record.rows.length > 0) {
    const frames = await getRowFrames(record);
    if (frames.length > 0) {
      width = frames[frames.length - 1].width;
      relativeTop = Math.max(...frames.map((frame) => frameTop(frame) + frame.height)) + settings.rowGap;
    }
  }
  // Hauteur de départ : celle d'une ligne d'images à cette échelle. Elle
  // grandit si les textes ne tiennent pas, et le rangement l'ajuste ensuite.
  const startHeight = settings.imageHeight + settings.framePadding * 2;
  // Le cadre général est agrandi avant de créer la ligne (comme avant la
  // réécriture, quand ça marchait) : Miro vérifie que la ligne est dedans
  // au moment où on l'y range.
  await growContainerToFit(container, padding + width, relativeTop + startHeight);
  const absoluteLeft = containerLeft(container) + padding;
  const absoluteTop = containerTop(container) + relativeTop;
  const frame = await withSdkTimeout(miro.board.createFrame({
    title: '',
    style: { fillColor: FRAME_FILL_COLOR },
    x: absoluteLeft + width / 2,
    y: absoluteTop + startHeight / 2,
    width,
    height: startHeight,
  }), 'create');
  state.selfCreatedIds.add(frame.id);
  let title = null;
  let descriptionText = null;
  let step = 'titre';
  try {
    const rect = { left: absoluteLeft, top: absoluteTop, width, height: startHeight };
    title = await createRowText(frame, record, 'title', name, rect);
    if (description) {
      step = 'description';
      const descriptionTop = absoluteTop + (title.y + title.height / 2) + settings.titleDescriptionGap;
      descriptionText = await createRowText(frame, record, 'description', description, rect, descriptionTop);
    }
    step = 'ligne dans le cadre';
    if (frame.height > startHeight + 0.5) {
      await growContainerToFit(container, padding + width, relativeTop + frame.height);
    }
    await addRowToContainer(frame, container);
  } catch (error) {
    const current = await getItemOrNull(container.id);
    const where = current
      ? ` (ligne ${Math.round(frame.x)},${Math.round(frame.y)} ${Math.round(frame.width)}x${Math.round(frame.height)},` +
        ` cadre ${Math.round(current.x)},${Math.round(current.y)} ${Math.round(current.width)}x${Math.round(current.height)}` +
        `${current.parentId ? ' dans ' + current.parentId : ''})`
      : '';
    debugLog('création de catégorie ratée', step, error.message, where);
    if (title) await removeQuietly(title);
    if (descriptionText) await removeQuietly(descriptionText);
    await removeQuietly(frame);
    throw new Error(`${step} : ${error.message}${where}`);
  }
  const row = { frameId: frame.id, titleId: title.id, descriptionId: descriptionText ? descriptionText.id : null };
  record.rows.push(row);
  registerRow(record.id, row);
  rememberFrame((await getItemOrNull(frame.id)) || frame);
  await saveRecord(record);
  await arrangeRow(frame.id);
  return frame;
}

function stripHtml(html) {
  return String(html).replace(/<[^>]*>/g, '').trim();
}

// Range une nouvelle ligne dans le cadre général. Miro peut refuser si la
// nouvelle taille du cadre n'est pas encore prise en compte : on réessaie
// deux fois, en relisant le cadre et en remettant la ligne bien dedans.
async function addRowToContainer(frame, container) {
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await spendCredits(COST_ITEM);
      await withSdkTimeout(container.add(frame), 'add');
      return;
    } catch (error) {
      lastError = error;
      debugLog('ligne refusée par le cadre, essai', attempt + 1, error.message);
      await new Promise((resolve) => setTimeout(resolve, 500));
      const fresh = await getItemOrNull(container.id);
      if (fresh) {
        await rememberContainerOrigin(fresh);
        container = fresh;
      }
    }
  }
  // Cadre rangé dans une autre frame : s'il en dépasse, Miro refuse d'y
  // ranger quoi que ce soit dans la partie qui dépasse. On le dit clairement
  // (l'app ne touche pas aux frames qui ne sont pas à elle).
  const parent = container.parentId ? await getItemOrNull(container.parentId) : null;
  if (parent && parent.type === 'frame') {
    const overflows =
      frameLeft(container) + container.width > parent.width + 0.5 ||
      frameTop(container) + container.height > parent.height + 0.5;
    if (overflows) {
      const parentName = parent.title ? `« ${stripHtml(parent.title)} »` : 'qui le contient';
      throw new Error(
        `le moodboard est dans la frame ${parentName} et la nouvelle catégorie en dépasserait : ` +
          'agrandis cette frame vers le bas, ou sors le moodboard de cette frame, puis réessaie',
      );
    }
  }
  throw lastError;
}

// Crée un moodboard vide (son cadre général) près du point voulu.
async function createEmptyMoodboard(name, wantedCenter) {
  const containerWidth = DEFAULT_SETTINGS.defaultRowWidth + CONTAINER_PADDING * 2;
  const containerHeight = 520;
  const emptySpace = await miro.board.findEmptySpace({
    x: wantedCenter.x,
    y: wantedCenter.y,
    width: containerWidth,
    height: 1200,
    offset: 200,
  });
  const record = {
    id: storage.makeId('mb'),
    name: name || 'Moodboard',
    settings: userSettingsOf(DEFAULT_SETTINGS),
    autoArrange: true,
    rows: [],
  };
  const container = await withSdkTimeout(miro.board.createFrame({
    title: record.name,
    style: { fillColor: CONTAINER_FILL_COLOR },
    x: emptySpace.x,
    y: emptySpace.y - emptySpace.height / 2 + containerHeight / 2,
    width: containerWidth,
    height: containerHeight,
  }), 'create');
  state.selfCreatedIds.add(container.id);
  record.containerId = container.id;
  state.containerToMoodboard.set(container.id, record.id);
  state.moodboards.set(record.id, record);
  await saveRecord(record);
  return record;
}

const commands = {
  async createMoodboard({ name }) {
    const viewport = await miro.board.viewport.get();
    const wantedCenter = { x: viewport.x + viewport.width / 2, y: viewport.y + viewport.height / 2 };
    const record = await createEmptyMoodboard(name, wantedCenter);
    await createRow(record, 'Nouvelle catégorie', 'Description de la catégorie');
    await restackMoodboard(record);
    const finalContainer = await getContainer(record);
    if (finalContainer) await miro.board.viewport.zoomTo(finalContainer);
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
    row.name = name;
    markDirty(record);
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
      const settings = scaledSettings(record.settings);
      const container = await getContainer(record);
      const rect = absoluteRect(frame, container);
      const moodboardRight = container ? containerLeft(container) + container.width : rect.left + rect.width;
      await spendCredits(COST_GET);
      const children = await withSdkTimeout(frame.getChildren(), 'getChildren');
      const ownTextIds = new Set([row.titleId, row.descriptionId]);
      let releaseY = rect.top;
      const releaseLeft = moodboardRight + 120;
      for (const child of children) {
        if (ownTextIds.has(child.id)) continue;
        // Tout ce qui n'est pas nos textes est détaché, jamais supprimé.
        await spendCredits(COST_ITEM);
        await withSdkTimeout(frame.remove(child), 'remove');
        let freed = await getItemOrNull(child.id);
        if (freed && freed.parentId) {
          // Encore dans le cadre général : on la sort aussi.
          const parent = await getItemOrNull(freed.parentId);
          if (parent) {
            await spendCredits(COST_ITEM);
            await withSdkTimeout(parent.remove(freed), 'remove');
          }
          freed = await getItemOrNull(child.id);
        }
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
    const oldScale = safeScalePercent(mergeSettings(record.settings).scalePercent);
    if (newSettings) {
      record.settings = userSettingsOf({ ...record.settings, ...newSettings });
      record.settings.scalePercent = safeScalePercent(mergeSettings(record.settings).scalePercent);
    }
    if (typeof autoArrange === 'boolean') record.autoArrange = autoArrange;
    await saveRecord(record);
    if (newSettings) {
      const newScale = record.settings.scalePercent;
      if (newScale !== oldScale) {
        await applyNewScale(record, newScale / oldScale, { resizeRows: true });
      } else {
        await applyFontSizes(record);
        await commands.arrangeAll({ moodboardId });
      }
    }
    return {};
  },

  async arrangeAll({ moodboardId, newWidth }) {
    const record = state.moodboards.get(moodboardId);
    for (const row of record.rows) await arrangeRow(row.frameId, newWidth ? { newWidth } : {});
    await followNewColumnWidths();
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
    const settings = scaledSettings(record.settings);
    const frame = await getItemOrNull(frameId);
    if (!frame) throw new Error('Catégorie introuvable');
    const createdIds = [];
    const failedUrls = [];
    for (const url of urls) {
      try {
        await spendCredits(COST_IMAGE);
        const rect = absoluteRect(frame, await getContainer(record));
        const image = await withSdkTimeout(miro.board.createImage({
          url,
          x: rect.left + frame.width - settings.framePadding - settings.imageHeight,
          y: rect.top + frame.height / 2,
          height: settings.imageHeight,
        }), 'create');
        state.selfCreatedIds.add(image.id);
        // L'image doit tenir dans la frame pour y être ajoutée.
        if (image.width > frame.width - settings.framePadding * 2) {
          image.width = frame.width / 2;
          image.x = rect.left + frame.width / 2;
          await syncItem(image, COST_IMAGE);
        }
        await spendCredits(COST_ITEM);
        await withSdkTimeout(frame.add(image), 'add');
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
    const container = await ensureContainer(record);
    if (container) await miro.board.viewport.zoomTo(container);
    return {};
  },

  async renameMoodboard({ moodboardId, name }) {
    const record = state.moodboards.get(moodboardId);
    record.name = name;
    await saveRecord(record);
    const container = await getContainer(record);
    if (container) {
      container.title = name;
      await syncItem(container, COST_ITEM);
    }
    return {};
  },

  // Liste des catégories avec leur nom lu sur le board (pour le panneau).
  async describeMoodboard({ moodboardId }) {
    const record = state.moodboards.get(moodboardId);
    if (!record) return null;
    // Les noms sont tenus à jour à chaque rangement ; on ne relit les titres
    // que pour les lignes qui n'en ont pas encore.
    const missing = record.rows.filter((row) => !row.name && row.titleId);
    if (missing.length > 0) {
      const titles = await getItemsByIds(missing.map((row) => row.titleId));
      const nameById = new Map(titles.map((title) => [title.id, plainText(title.content)]));
      for (const row of missing) row.name = nameById.get(row.titleId) || 'Sans titre';
      markDirty(record);
    }
    return {
      ...record,
      settings: mergeSettings(record.settings),
      rows: record.rows.map((row) => ({ ...row, name: row.name || 'Sans titre' })),
    };
  },
};

export function executeCommand(name, args) {
  if (!commands[name]) return Promise.reject(new Error(`commande inconnue : ${name}`));
  return runExclusive(async () => {
    // Les commandes de lecture du panneau n'ont pas besoin de tout relire.
    if (name !== 'describeMoodboard' || Date.now() - state.lastStorageRefresh > STORAGE_REFRESH_MS) {
      await refreshRecordsFromStorage();
    }
    // Moodboard créé dans un autre onglet ou par le panneau à l'instant :
    // on relit le stockage avant de déclarer qu'il n'existe pas.
    const moodboardId = args && args.moodboardId;
    if (moodboardId && !state.moodboards.has(moodboardId)) {
      await refreshRecordsFromStorage();
      if (!state.moodboards.has(moodboardId) && name !== 'describeMoodboard') {
        throw new Error('moodboard introuvable, rouvre le panneau');
      }
    }
    const result = await commands[name](args || {});
    await flushDirtyRecords();
    return result;
  });
}

// Pour le panneau : à quel moodboard appartient un élément sélectionné ?
export function moodboardOfItem(item) {
  if (state.frameToMoodboard.has(item.id)) return state.frameToMoodboard.get(item.id);
  const frameId = item.parentId || state.imageToFrame.get(item.id) || state.textToFrame.get(item.id);
  return frameId ? state.frameToMoodboard.get(frameId) || null : null;
}
