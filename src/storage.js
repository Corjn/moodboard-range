// Enregistrement des moodboards sur le board, dans le stockage de l'app
// (miro.board.storage.collection). Chaque moodboard est rangé sous sa propre
// clé, et une clé "liste" garde la liste des identifiants.
//
// Contenu d'un moodboard :
// {
//   id, name,
//   settings: { imageHeight, imageGap, rowGap, titleColumnWidth, titleFontSize },
//   autoArrange: true,
//   anchor: { left, top },          coin haut-gauche de la première ligne
//   rows: [{ frameId, titleId, descriptionId }]   dans l'ordre d'affichage
// }

// Nouvelle zone de stockage (le 2026-12-09, une lecture de l'ancienne zone
// 'moodboard-range' s'est mise à ne plus jamais répondre).
const collectionName = 'moodboard-range-2';
const oldCollectionName = 'moodboard-range';
const storageTimeoutMs = 10000;

// Un appel au stockage Miro qui ne répond pas ne doit jamais figer l'app.
function withTimeout(promise, label) {
  return Promise.race([
    promise,
    new Promise((resolve, reject) =>
      setTimeout(() => reject(new Error(`stockage Miro sans réponse (${label})`)), storageTimeoutMs),
    ),
  ]);
}
const listKey = 'liste';

function getCollection(name = collectionName) {
  const collection = miro.board.storage.collection(name);
  return {
    get: (key) => withTimeout(collection.get(key), `lecture ${key}`),
    set: (key, value) => withTimeout(collection.set(key, value), `écriture ${key}`),
    remove: (key) => withTimeout(collection.remove(key), `suppression ${key}`),
  };
}

// Liste des moodboards de l'ancienne zone (pour les retrouver).
export async function loadOldMoodboardIds() {
  return (await getCollection(oldCollectionName).get(listKey)) || [];
}

function keyOf(moodboardId) {
  return `moodboard-${moodboardId}`;
}

export function makeId(prefix) {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

// Identifiants déjà présents dans la liste (évite de relire la liste à
// chaque écriture d'un moodboard).
const idsKnownInList = new Set();

export async function loadAllMoodboards() {
  const collection = getCollection();
  const moodboardIds = (await collection.get(listKey)) || [];
  for (const moodboardId of moodboardIds) idsKnownInList.add(moodboardId);
  const moodboards = [];
  for (const moodboardId of moodboardIds) {
    const record = await collection.get(keyOf(moodboardId));
    if (record) moodboards.push(record);
  }
  return moodboards;
}

export async function saveMoodboard(record) {
  const collection = getCollection();
  await collection.set(keyOf(record.id), record);
  if (idsKnownInList.has(record.id)) return;
  const moodboardIds = (await collection.get(listKey)) || [];
  if (!moodboardIds.includes(record.id)) {
    await collection.set(listKey, [...moodboardIds, record.id]);
  }
  idsKnownInList.add(record.id);
}

export async function deleteMoodboardRecord(moodboardId) {
  const collection = getCollection();
  await collection.remove(keyOf(moodboardId));
  const moodboardIds = (await collection.get(listKey)) || [];
  await collection.set(
    listKey,
    moodboardIds.filter((id) => id !== moodboardId),
  );
  idsKnownInList.delete(moodboardId);
}
