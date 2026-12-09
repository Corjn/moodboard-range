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

const collectionName = 'moodboard-range';
const listKey = 'liste';

function getCollection() {
  return miro.board.storage.collection(collectionName);
}

function keyOf(moodboardId) {
  return `moodboard-${moodboardId}`;
}

export function makeId(prefix) {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

export async function loadAllMoodboards() {
  const collection = getCollection();
  const moodboardIds = (await collection.get(listKey)) || [];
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
  const moodboardIds = (await collection.get(listKey)) || [];
  if (!moodboardIds.includes(record.id)) {
    await collection.set(listKey, [...moodboardIds, record.id]);
  }
}

export async function deleteMoodboardRecord(moodboardId) {
  const collection = getCollection();
  await collection.remove(keyOf(moodboardId));
  const moodboardIds = (await collection.get(listKey)) || [];
  await collection.set(
    listKey,
    moodboardIds.filter((id) => id !== moodboardId),
  );
}
