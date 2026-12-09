// Module de mise en page du moodboard.
//
// Ce fichier ne connaît pas Miro : il reçoit des nombres (tailles, positions)
// et rend des nombres. C'est ce qui permet de le tester sans board.
//
// Conventions, les mêmes que Miro pour les enfants d'une frame :
// - les coordonnées d'une ligne sont relatives au coin haut-gauche de sa frame ;
// - la position d'un élément est celle de son CENTRE (centerX, centerY) ;
// - les unités sont des "dp" Miro (à peu près des pixels à zoom 100 %).

export const DEFAULT_SETTINGS = Object.freeze({
  // réglables dans le panneau
  imageHeight: 240, // hauteur commune des images d'une ligne
  imageGap: 16, // espace entre deux images, horizontalement et verticalement
  rowGap: 96, // espace vertical entre deux lignes (deux frames)
  titleColumnWidth: 360, // largeur de la colonne titre + description
  titleFontSize: 48, // taille du titre de catégorie
  scalePercent: 100, // échelle de tout le moodboard (200 = tout deux fois plus grand)
  // fixes pour l'instant
  descriptionFontSize: 22,
  framePadding: 40, // marge intérieure de la frame, sur les quatre côtés
  columnGap: 48, // espace entre la colonne titre et la zone d'images
  titleDescriptionGap: 16, // espace entre le titre et la description
  defaultRowWidth: 1800, // largeur d'une nouvelle ligne
  containerPadding: 60, // marge intérieure du cadre général
});

// Tailles qui suivent l'échelle du moodboard.
const SCALED_KEYS = [
  'imageHeight',
  'imageGap',
  'rowGap',
  'titleColumnWidth',
  'titleFontSize',
  'descriptionFontSize',
  'framePadding',
  'columnGap',
  'titleDescriptionGap',
  'defaultRowWidth',
  'containerPadding',
];

// Réglages réellement appliqués sur le board : ceux du moodboard, multipliés
// par son échelle (scalePercent). Les réglages enregistrés, eux, restent à
// l'échelle 100 %, c'est ce que le panneau affiche.
export function scaledSettings(partialSettings = {}) {
  const settings = mergeSettings(partialSettings);
  const factor = safeScalePercent(settings.scalePercent) / 100;
  const scaled = { ...settings };
  for (const key of SCALED_KEYS) scaled[key] = Math.max(1, Math.round(settings[key] * factor));
  return scaled;
}

// Échelle en pourcentage, bornée à des valeurs raisonnables.
export function safeScalePercent(scalePercent) {
  if (!Number.isFinite(scalePercent)) return 100;
  return Math.min(1000, Math.max(10, Math.round(scalePercent)));
}

// Un redimensionnement de frame est-il un « scale » (largeur et hauteur
// multipliées par le même facteur) ? Rend le facteur, ou null si c'est un
// simple redimensionnement (ou pas de changement notable).
export function uniformScaleRatio(before, after, tolerance = 0.02) {
  if (!before || !after || before.width <= 0 || before.height <= 0) return null;
  const widthRatio = after.width / before.width;
  const heightRatio = after.height / before.height;
  if (Math.abs(widthRatio - 1) < 0.03) return null;
  if (Math.abs(widthRatio - heightRatio) > tolerance * widthRatio) return null;
  return (widthRatio + heightRatio) / 2;
}

// Arrondi au centième, pour éviter les 120.00000000001 qui feraient croire
// qu'un élément a bougé alors qu'il est à sa place.
export function roundPosition(value) {
  return Math.round(value * 100) / 100;
}

export function mergeSettings(partialSettings = {}) {
  return { ...DEFAULT_SETTINGS, ...partialSettings };
}

// Proportions d'une image (largeur / hauteur). Une valeur absurde devient 1
// (image carrée) pour que la mise en page ne casse jamais.
export function safeAspectRatio(aspectRatio) {
  if (typeof aspectRatio !== 'number' || !Number.isFinite(aspectRatio) || aspectRatio <= 0) {
    return 1;
  }
  return aspectRatio;
}

// Largeur minimum d'une ligne : la colonne titre plus une zone d'images
// assez large pour une image carrée.
export function getMinimumRowWidth(settings) {
  return (
    settings.framePadding * 2 +
    settings.titleColumnWidth +
    settings.columnGap +
    settings.imageHeight
  );
}

// Rectangle de la zone d'images, dans la frame.
export function getImageZone(rowWidth, settings) {
  const zoneLeft = settings.framePadding + settings.titleColumnWidth + settings.columnGap;
  return {
    left: zoneLeft,
    top: settings.framePadding,
    width: rowWidth - zoneLeft - settings.framePadding,
  };
}

// Range les images dans la zone, de gauche à droite, et passe à la sous-ligne
// suivante quand la prochaine image ne tient plus.
// Une image trop large pour la zone, même seule, est réduite à la largeur
// de la zone et occupe sa propre sous-ligne (elle est alors moins haute).
//
// images : [{ id, aspectRatio }] dans l'ordre voulu.
// Rend des sous-lignes dont les positions sont relatives au coin haut-gauche
// de la zone d'images.
export function computeImageLines(images, zoneWidth, settings) {
  const tolerance = 0.01;
  const finishedLines = [];
  let currentLine = null;
  let cursorX = 0;

  function closeCurrentLine() {
    if (currentLine && currentLine.items.length > 0) {
      finishedLines.push(currentLine);
    }
    currentLine = null;
    cursorX = 0;
  }

  images.forEach((image, imageIndex) => {
    const aspectRatio = safeAspectRatio(image.aspectRatio);
    const naturalWidth = settings.imageHeight * aspectRatio;

    if (naturalWidth > zoneWidth + tolerance) {
      // Trop large : seule sur sa sous-ligne, réduite pour tenir.
      closeCurrentLine();
      finishedLines.push({
        items: [
          {
            id: image.id,
            imageIndex,
            left: 0,
            width: zoneWidth,
            height: zoneWidth / aspectRatio,
            wasShrunk: true,
          },
        ],
      });
      return;
    }

    if (currentLine && cursorX + settings.imageGap + naturalWidth > zoneWidth + tolerance) {
      closeCurrentLine();
    }

    if (!currentLine) {
      currentLine = { items: [] };
      cursorX = 0;
    } else {
      cursorX += settings.imageGap;
    }

    currentLine.items.push({
      id: image.id,
      imageIndex,
      left: cursorX,
      width: naturalWidth,
      height: settings.imageHeight,
      wasShrunk: false,
    });
    cursorX += naturalWidth;
  });
  closeCurrentLine();

  // Position verticale de chaque sous-ligne.
  let cursorY = 0;
  return finishedLines.map((line, lineIndex) => {
    const lineHeight = Math.max(...line.items.map((item) => item.height));
    const lineTop = cursorY;
    cursorY += lineHeight + settings.imageGap;
    return {
      lineIndex,
      top: lineTop,
      height: lineHeight,
      items: line.items,
    };
  });
}

// Hauteur totale occupée par les sous-lignes d'images (0 si aucune image).
export function getImageBlockHeight(imageLines) {
  if (imageLines.length === 0) return 0;
  const lastLine = imageLines[imageLines.length - 1];
  return lastLine.top + lastLine.height;
}

// Colonne de gauche : titre puis description, collés en haut de la frame.
// titleHeight et descriptionHeight sont lus sur le board (Miro calcule la
// hauteur d'un texte tout seul, on ne peut que la lire).
export function computeTextColumn({ titleHeight, descriptionHeight }, settings) {
  const columnCenterX = settings.framePadding + settings.titleColumnWidth / 2;
  const titleTop = settings.framePadding;
  const descriptionTop = titleTop + titleHeight + settings.titleDescriptionGap;
  return {
    title: {
      centerX: roundPosition(columnCenterX),
      centerY: roundPosition(titleTop + titleHeight / 2),
      width: settings.titleColumnWidth,
    },
    description: {
      centerX: roundPosition(columnCenterX),
      centerY: roundPosition(descriptionTop + descriptionHeight / 2),
      width: settings.titleColumnWidth,
    },
    blockHeight: titleHeight + settings.titleDescriptionGap + descriptionHeight,
  };
}

// Mise en page complète d'une ligne (une frame).
//
// Entrées :
//   images            [{ id, aspectRatio }] dans l'ordre de lecture voulu
//   rowWidth          largeur souhaitée de la frame (bord droit tiré par l'utilisateur)
//   titleHeight       hauteur actuelle du texte titre
//   descriptionHeight hauteur actuelle du texte description
//   settings          réglages du moodboard
//
// Sortie : taille de la frame, position du titre, de la description et de
// chaque image (centre + taille), en coordonnées relatives à la frame.
export function computeRowLayout({
  images,
  rowWidth,
  titleHeight = 0,
  descriptionHeight = 0,
  settings: partialSettings,
}) {
  const settings = mergeSettings(partialSettings);
  const finalRowWidth = Math.max(rowWidth, getMinimumRowWidth(settings));
  const imageZone = getImageZone(finalRowWidth, settings);
  const imageLines = computeImageLines(images, imageZone.width, settings);
  const textColumn = computeTextColumn({ titleHeight, descriptionHeight }, settings);

  // Une ligne vide garde une zone d'images d'une hauteur d'image,
  // pour qu'on ait toujours un endroit où déposer.
  const imageBlockHeight =
    imageLines.length > 0 ? getImageBlockHeight(imageLines) : settings.imageHeight;
  const contentHeight = Math.max(textColumn.blockHeight, imageBlockHeight);
  const rowHeight = contentHeight + settings.framePadding * 2;

  const placements = [];
  const lines = imageLines.map((line) => {
    const absoluteTop = imageZone.top + line.top;
    for (const item of line.items) {
      placements.push({
        id: item.id,
        imageIndex: item.imageIndex,
        lineIndex: line.lineIndex,
        centerX: roundPosition(imageZone.left + item.left + item.width / 2),
        centerY: roundPosition(absoluteTop + item.height / 2),
        width: roundPosition(item.width),
        height: roundPosition(item.height),
        wasShrunk: item.wasShrunk,
      });
    }
    return {
      lineIndex: line.lineIndex,
      top: roundPosition(absoluteTop),
      bottom: roundPosition(absoluteTop + line.height),
      firstImageIndex: line.items[0].imageIndex,
      lastImageIndex: line.items[line.items.length - 1].imageIndex,
    };
  });

  return {
    rowWidth: roundPosition(finalRowWidth),
    rowHeight: roundPosition(rowHeight),
    imageZone,
    title: textColumn.title,
    description: textColumn.description,
    lines,
    placements,
    imageGap: settings.imageGap,
  };
}

// Où insérer une image lâchée au point dropPoint (coordonnées dans la frame) ?
// rowLayout doit être calculé SANS l'image déplacée.
// On cherche la sous-ligne visée (la première dont le bas, plus une demi-marge,
// est sous le point), puis on compte les images de cette sous-ligne dont le
// centre est à gauche du point. Sous la dernière sous-ligne : à la fin.
export function findInsertionIndex(rowLayout, dropPoint) {
  if (rowLayout.placements.length === 0) return 0;

  const halfGap = rowLayout.imageGap / 2;
  const targetLine = rowLayout.lines.find((line) => dropPoint.y < line.bottom + halfGap);
  if (!targetLine) return rowLayout.placements.length;

  const imagesOfLine = rowLayout.placements.filter(
    (placement) => placement.lineIndex === targetLine.lineIndex,
  );
  const imagesOnTheLeft = imagesOfLine.filter((placement) => placement.centerX < dropPoint.x);
  return targetLine.firstImageIndex + imagesOnTheLeft.length;
}

// Copie de la liste avec l'élément inséré à la position demandée
// (bornée entre 0 et la longueur de la liste).
export function insertAt(list, element, index) {
  const safeIndex = Math.max(0, Math.min(index, list.length));
  return [...list.slice(0, safeIndex), element, ...list.slice(safeIndex)];
}

// Ordre de lecture d'éléments posés à la main (sous-ligne par sous-ligne,
// de gauche à droite). Sert à retrouver l'ordre des images d'une ligne à
// partir de ce qu'on voit sur le board.
// Deux éléments sont sur la même sous-ligne si le centre du second tombe
// dans la hauteur du premier élément de la sous-ligne.
// items : [{ id, centerX, centerY, height }]
export function readingOrder(items) {
  const sortedByTop = [...items].sort(
    (first, second) => first.centerY - first.height / 2 - (second.centerY - second.height / 2),
  );
  const lines = [];
  for (const item of sortedByTop) {
    const currentLine = lines[lines.length - 1];
    if (currentLine && item.centerY <= currentLine.bottom) {
      currentLine.items.push(item);
    } else {
      lines.push({ bottom: item.centerY + item.height / 2, items: [item] });
    }
  }
  return lines.flatMap((line) =>
    line.items.sort((first, second) => first.centerX - second.centerX).map((item) => item.id),
  );
}

// Empile les lignes (frames) les unes sous les autres à partir du point
// d'ancrage du moodboard (coin haut-gauche de la première ligne).
// Toutes les lignes sont alignées à gauche ; chacune garde sa largeur.
// rows : [{ id, width, height }] dans l'ordre d'affichage.
// Rend la position du centre de chaque frame en coordonnées du board.
export function stackRows({ rows, anchor, rowGap }) {
  let cursorY = anchor.top;
  return rows.map((row) => {
    const placedRow = {
      id: row.id,
      left: roundPosition(anchor.left),
      top: roundPosition(cursorY),
      width: row.width,
      height: row.height,
      centerX: roundPosition(anchor.left + row.width / 2),
      centerY: roundPosition(cursorY + row.height / 2),
    };
    cursorY += row.height + rowGap;
    return placedRow;
  });
}

// Ordre des lignes d'après leur hauteur sur le board (de haut en bas).
// À égalité, l'ordre précédent est gardé (le tri JavaScript est stable).
// frames : [{ id, centerY }] dans l'ordre précédent.
export function rowOrderFromPositions(frames) {
  return [...frames].sort((first, second) => first.centerY - second.centerY).map((frame) => frame.id);
}

// Est-ce que toutes les lignes ont bougé ensemble, du même décalage et sans
// changer de taille ? Si oui, l'utilisateur a déplacé le moodboard entier :
// on déplace le point d'ancrage au lieu de tout ranger.
// previousFrames et currentFrames : [{ id, centerX, centerY, width, height }]
export function detectWholeMoodboardMove(previousFrames, currentFrames, tolerance = 0.5) {
  const notMoved = { moved: false, deltaX: 0, deltaY: 0 };
  if (previousFrames.length === 0 || previousFrames.length !== currentFrames.length) return notMoved;

  const currentById = new Map(currentFrames.map((frame) => [frame.id, frame]));
  const firstPrevious = previousFrames[0];
  const firstCurrent = currentById.get(firstPrevious.id);
  if (!firstCurrent) return notMoved;

  const deltaX = firstCurrent.centerX - firstPrevious.centerX;
  const deltaY = firstCurrent.centerY - firstPrevious.centerY;
  if (Math.abs(deltaX) < tolerance && Math.abs(deltaY) < tolerance) return notMoved;

  for (const previous of previousFrames) {
    const current = currentById.get(previous.id);
    if (!current) return notMoved;
    const sameSize =
      Math.abs(current.width - previous.width) < tolerance &&
      Math.abs(current.height - previous.height) < tolerance;
    const sameDelta =
      Math.abs(current.centerX - previous.centerX - deltaX) < tolerance &&
      Math.abs(current.centerY - previous.centerY - deltaY) < tolerance;
    if (!sameSize || !sameDelta) return notMoved;
  }
  return { moved: true, deltaX, deltaY };
}

// Hauteur du bloc d'images d'une ligne, pour une largeur de colonne titre
// donnée (dans settings.titleColumnWidth). Une ligne vide compte pour une
// hauteur d'image.
export function imageBlockHeightFor({ images, rowWidth, settings: partialSettings }) {
  const settings = mergeSettings(partialSettings);
  const finalRowWidth = Math.max(rowWidth, getMinimumRowWidth(settings));
  const zone = getImageZone(finalRowWidth, settings);
  const lines = computeImageLines(images, zone.width, settings);
  return lines.length > 0 ? getImageBlockHeight(lines) : settings.imageHeight;
}

// Largeur de colonne titre nécessaire pour que le bloc titre + description
// ne dépasse pas la hauteur des images de la ligne.
// Miro calcule seul la hauteur d'un texte : on part d'une mesure faite sur
// le board (measuredTextHeight à la largeur measuredAtWidth) et on suppose
// qu'un texte qui s'enroule voit sa hauteur varier comme l'inverse de sa
// largeur. Le moteur vérifie ensuite sur le board et corrige si besoin.
// On cherche la plus petite largeur, au moins celle du réglage, au plus la
// moitié de la ligne. Élargir la colonne rétrécit la zone d'images, ce qui
// peut faire passer des images à la ligne et donc aider le texte à tenir.
export function estimateRequiredColumnWidth({
  images,
  rowWidth,
  settings: partialSettings,
  measuredTextHeight,
  measuredAtWidth,
  step = 10,
}) {
  const settings = mergeSettings(partialSettings);
  const minimumWidth = settings.titleColumnWidth;
  const maximumWidth = Math.max(minimumWidth, Math.floor(rowWidth / 2));
  for (let width = minimumWidth; width <= maximumWidth; width += step) {
    const estimatedTextHeight = (measuredTextHeight * measuredAtWidth) / width;
    const imagesHeight = imageBlockHeightFor({ images, rowWidth, settings: { ...settings, titleColumnWidth: width } });
    if (estimatedTextHeight <= imagesHeight + 0.5) return width;
  }
  return maximumWidth;
}

// Largeur de colonne commune au moodboard : la plus grande de celles dont
// les lignes ont besoin, et jamais moins que le réglage, pour que les images
// de toutes les lignes partent du même bord.
export function moodboardColumnWidth(settingWidth, requiredWidths) {
  return Math.max(settingWidth, ...requiredWidths.filter((width) => Number.isFinite(width)));
}

// Largeur commune pour « aligner toutes les largeurs » : celle de la plus large.
export function alignedRowWidth(rows) {
  if (rows.length === 0) return 0;
  return Math.max(...rows.map((row) => row.width));
}

// Est-ce que l'élément doit être déplacé ou redimensionné ?
// Sert à n'envoyer à Miro que ce qui change (chaque image modifiée coûte cher
// en quota).
export function needsUpdate(currentState, targetState, tolerance = 0.5) {
  return ['centerX', 'centerY', 'width', 'height'].some((key) => {
    if (targetState[key] === undefined) return false;
    const currentValue = currentState[key];
    if (!Number.isFinite(currentValue)) return true;
    return Math.abs(currentValue - targetState[key]) >= tolerance;
  });
}
