// Tests du module de mise en page. Lancer avec : npm test
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  computeRowLayout,
  findInsertionIndex,
  insertAt,
  readingOrder,
  stackRows,
  rowOrderFromPositions,
  detectWholeMoodboardMove,
  needsUpdate,
  alignedRowWidth,
  getMinimumRowWidth,
  mergeSettings,
  imageBlockHeightFor,
  estimateRequiredColumnWidth,
  moodboardColumnWidth,
  scaledSettings,
  safeScalePercent,
  uniformScaleRatio,
} from '../src/layout.js';

// Réglages simples pour pouvoir calculer les résultats de tête.
// Zone d'images : commence à 20 + 200 + 20 = 240, en haut à 20.
// Avec une ligne de 760 de large, la zone fait 760 - 240 - 20 = 500.
const testSettings = {
  imageHeight: 100,
  imageGap: 10,
  framePadding: 20,
  titleColumnWidth: 200,
  columnGap: 20,
  titleDescriptionGap: 12,
};
const rowWidthWithZoneOf500 = 760;

function makeImages(aspectRatios) {
  return aspectRatios.map((aspectRatio, index) => ({ id: `image${index}`, aspectRatio }));
}

function layoutOf(aspectRatios, extra = {}) {
  return computeRowLayout({
    images: makeImages(aspectRatios),
    rowWidth: rowWidthWithZoneOf500,
    titleHeight: 40,
    descriptionHeight: 30,
    settings: testSettings,
    ...extra,
  });
}

function imagesPerLine(layout) {
  return layout.lines.map((line) => line.lastImageIndex - line.firstImageIndex + 1);
}

describe('zone d\'images et taille de la ligne', () => {
  test('la zone d\'images est à droite de la colonne titre', () => {
    const layout = layoutOf([]);
    assert.deepEqual(layout.imageZone, { left: 240, top: 20, width: 500 });
  });

  test('une ligne vide garde une zone de dépôt de la hauteur d\'une image', () => {
    const layout = layoutOf([]);
    assert.equal(layout.placements.length, 0);
    assert.equal(layout.rowHeight, 100 + 20 * 2);
  });

  test('une ligne trop étroite est élargie au minimum', () => {
    const layout = layoutOf([1], { rowWidth: 100 });
    assert.equal(layout.rowWidth, getMinimumRowWidth(mergeSettings(testSettings)));
    assert.equal(layout.rowWidth, 20 + 200 + 20 + 100 + 20);
  });

  test('le bloc titre + description décide de la hauteur s\'il est plus grand que les images', () => {
    const layout = layoutOf([1], { titleHeight: 150, descriptionHeight: 200 });
    // 150 + 12 + 200 = 362, plus les marges
    assert.equal(layout.rowHeight, 362 + 40);
    assert.equal(layout.title.centerY, 20 + 75);
    assert.equal(layout.description.centerY, 20 + 150 + 12 + 100);
    assert.equal(layout.title.centerX, 20 + 100);
    assert.equal(layout.title.width, 200);
  });

  test('les images décident de la hauteur quand elles sont plus hautes que le texte', () => {
    const layout = layoutOf([1, 1, 1, 1, 1, 1]);
    // deux sous-lignes : 100 + 10 + 100
    assert.equal(layout.rowHeight, 210 + 40);
  });
});

describe('rangement des images', () => {
  test('images carrées : 4 par sous-ligne dans une zone de 500', () => {
    const layout = layoutOf([1, 1, 1, 1, 1, 1]);
    assert.deepEqual(imagesPerLine(layout), [4, 2]);
    const first = layout.placements[0];
    assert.deepEqual(
      { centerX: first.centerX, centerY: first.centerY, width: first.width, height: first.height },
      { centerX: 290, centerY: 70, width: 100, height: 100 },
    );
    const second = layout.placements[1];
    assert.equal(second.centerX, 240 + 110 + 50);
    const fifth = layout.placements[4];
    assert.equal(fifth.centerX, 290);
    assert.equal(fifth.centerY, 20 + 110 + 50);
  });

  test('deux images qui remplissent exactement la largeur restent sur la même sous-ligne', () => {
    // 245 + 10 + 245 = 500
    const layout = layoutOf([2.45, 2.45]);
    assert.deepEqual(imagesPerLine(layout), [2]);
  });

  test('panoramas : un par sous-ligne quand deux ne tiennent pas', () => {
    const layout = layoutOf([4, 4, 4]);
    assert.deepEqual(imagesPerLine(layout), [1, 1, 1]);
    for (const placement of layout.placements) {
      assert.equal(placement.width, 400);
      assert.equal(placement.height, 100);
    }
  });

  test('images verticales : 10 par sous-ligne', () => {
    const layout = layoutOf(new Array(12).fill(0.4));
    assert.deepEqual(imagesPerLine(layout), [10, 2]);
  });

  test('une image plus large que la zone est réduite et seule sur sa sous-ligne', () => {
    const layout = layoutOf([1, 10, 1]);
    assert.deepEqual(imagesPerLine(layout), [1, 1, 1]);
    const wideImage = layout.placements[1];
    assert.equal(wideImage.width, 500);
    assert.equal(wideImage.height, 50);
    assert.equal(wideImage.wasShrunk, true);
    // elle commence au bord gauche de la zone
    assert.equal(wideImage.centerX, 240 + 250);
    // sous-lignes : 0 (h 100), 110 (h 50), 170 (h 100)
    assert.deepEqual(
      layout.lines.map((line) => line.top),
      [20, 130, 190],
    );
    assert.equal(layout.rowHeight, 270 + 40);
  });

  test('une proportion absurde est traitée comme une image carrée', () => {
    const layout = layoutOf([0, -3, Number.NaN, undefined]);
    for (const placement of layout.placements) {
      assert.equal(placement.width, 100);
    }
  });

  test('élargir la ligne met plus d\'images par sous-ligne', () => {
    const narrow = layoutOf([1, 1, 1, 1, 1, 1]);
    const wide = layoutOf([1, 1, 1, 1, 1, 1], { rowWidth: 1160 });
    assert.deepEqual(imagesPerLine(narrow), [4, 2]);
    assert.deepEqual(imagesPerLine(wide), [6]);
    assert.ok(wide.rowHeight < narrow.rowHeight);
  });

  test('formats très variés : rien ne dépasse, rien ne se chevauche, les proportions sont gardées', () => {
    // Suite pseudo-aléatoire reproductible.
    let seed = 42;
    function nextRandom() {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    }
    const aspectRatios = [];
    for (let index = 0; index < 80; index += 1) {
      // de 0.2 (très vertical) à 12 (bande très large)
      aspectRatios.push(0.2 + nextRandom() * nextRandom() * 11.8);
    }
    const layout = layoutOf(aspectRatios);
    const zone = layout.imageZone;
    const tolerance = 0.02;

    assert.equal(layout.placements.length, 80);
    layout.placements.forEach((placement, index) => {
      const left = placement.centerX - placement.width / 2;
      const right = placement.centerX + placement.width / 2;
      const top = placement.centerY - placement.height / 2;
      const bottom = placement.centerY + placement.height / 2;
      assert.ok(left >= zone.left - tolerance, `image ${index} dépasse à gauche`);
      assert.ok(right <= zone.left + zone.width + tolerance, `image ${index} dépasse à droite`);
      assert.ok(top >= zone.top - tolerance, `image ${index} dépasse en haut`);
      assert.ok(bottom <= layout.rowHeight - 20 + tolerance, `image ${index} dépasse de la frame`);
      if (!placement.wasShrunk) assert.equal(placement.height, 100);
      assert.ok(
        Math.abs(placement.width / placement.height - aspectRatios[index]) < 0.01,
        `image ${index} déformée`,
      );
    });

    // Pas de chevauchement entre deux images.
    for (let first = 0; first < layout.placements.length; first += 1) {
      for (let second = first + 1; second < layout.placements.length; second += 1) {
        const a = layout.placements[first];
        const b = layout.placements[second];
        const overlapX = Math.abs(a.centerX - b.centerX) < (a.width + b.width) / 2 - tolerance;
        const overlapY = Math.abs(a.centerY - b.centerY) < (a.height + b.height) / 2 - tolerance;
        assert.ok(!(overlapX && overlapY), `images ${first} et ${second} se chevauchent`);
      }
    }

    // L'ordre de lecture du résultat est bien l'ordre d'entrée.
    assert.deepEqual(
      readingOrder(layout.placements),
      layout.placements.map((placement) => placement.id),
    );
  });
});

describe('insertion à l\'endroit du dépôt', () => {
  // 6 images carrées : sous-ligne 0 = images 0 à 3 (centres x 290, 400, 510, 620, y 70),
  // sous-ligne 1 = images 4 et 5 (centres x 290, 400, y 180).
  const layout = layoutOf([1, 1, 1, 1, 1, 1]);

  test('entre la deuxième et la troisième image', () => {
    assert.equal(findInsertionIndex(layout, { x: 455, y: 70 }), 2);
  });

  test('au tout début', () => {
    assert.equal(findInsertionIndex(layout, { x: 250, y: 70 }), 0);
  });

  test('au début de la deuxième sous-ligne', () => {
    assert.equal(findInsertionIndex(layout, { x: 250, y: 180 }), 4);
  });

  test('tout à droite de la première sous-ligne', () => {
    assert.equal(findInsertionIndex(layout, { x: 900, y: 70 }), 4);
  });

  test('sous toutes les images : à la fin', () => {
    assert.equal(findInsertionIndex(layout, { x: 300, y: 1000 }), 6);
  });

  test('lâchée sur la colonne titre : en début de sous-ligne', () => {
    assert.equal(findInsertionIndex(layout, { x: 50, y: 180 }), 4);
  });

  test('au-dessus des images : première sous-ligne', () => {
    assert.equal(findInsertionIndex(layout, { x: 455, y: -50 }), 2);
  });

  test('dans l\'espace entre deux sous-lignes : la plus proche', () => {
    // bas de la sous-ligne 0 = 120, demi-marge = 5
    assert.equal(findInsertionIndex(layout, { x: 250, y: 124 }), 0);
    assert.equal(findInsertionIndex(layout, { x: 250, y: 126 }), 4);
  });

  test('ligne vide : position 0', () => {
    assert.equal(findInsertionIndex(layoutOf([]), { x: 400, y: 70 }), 0);
  });

  test('insertAt place l\'élément et reste dans les bornes', () => {
    assert.deepEqual(insertAt(['a', 'b', 'c'], 'x', 1), ['a', 'x', 'b', 'c']);
    assert.deepEqual(insertAt(['a', 'b'], 'x', 99), ['a', 'b', 'x']);
    assert.deepEqual(insertAt(['a', 'b'], 'x', -4), ['x', 'a', 'b']);
  });
});

describe('ordre de lecture', () => {
  test('sous-ligne par sous-ligne, de gauche à droite, même si les images sont un peu décalées', () => {
    const items = [
      { id: 'C', centerX: 500, centerY: 52, height: 100 },
      { id: 'A', centerX: 100, centerY: 48, height: 100 },
      { id: 'E', centerX: 300, centerY: 175, height: 100 },
      { id: 'B', centerX: 290, centerY: 60, height: 100 },
      { id: 'D', centerX: 90, centerY: 160, height: 100 },
    ];
    assert.deepEqual(readingOrder(items), ['A', 'B', 'C', 'D', 'E']);
  });
});

describe('empilement des lignes', () => {
  test('les lignes se suivent avec un espacement constant et gardent leur largeur', () => {
    const placedRows = stackRows({
      rows: [
        { id: 'row1', width: 1000, height: 250 },
        { id: 'row2', width: 1400, height: 400 },
        { id: 'row3', width: 800, height: 140 },
      ],
      anchor: { left: -500, top: 0 },
      rowGap: 48,
    });
    assert.deepEqual(
      placedRows.map((row) => row.top),
      [0, 298, 746],
    );
    assert.deepEqual(
      placedRows.map((row) => row.centerX),
      [0, 200, -100],
    );
    assert.deepEqual(
      placedRows.map((row) => row.centerY),
      [125, 498, 816],
    );
  });

  test('l\'ordre des lignes suit leur hauteur sur le board, à égalité l\'ordre précédent', () => {
    const order = rowOrderFromPositions([
      { id: 'row1', centerY: 100 },
      { id: 'row2', centerY: 500 },
      { id: 'row3', centerY: 50 },
      { id: 'row4', centerY: 500 },
    ]);
    assert.deepEqual(order, ['row3', 'row1', 'row2', 'row4']);
  });

  test('aligner les largeurs prend la plus large', () => {
    assert.equal(alignedRowWidth([{ width: 900 }, { width: 1500 }, { width: 1200 }]), 1500);
    assert.equal(alignedRowWidth([]), 0);
  });
});

describe('déplacement du moodboard entier', () => {
  const before = [
    { id: 'row1', centerX: 0, centerY: 0, width: 1000, height: 200 },
    { id: 'row2', centerX: 100, centerY: 300, width: 1200, height: 300 },
  ];

  test('toutes les lignes décalées pareil : c\'est un déplacement du moodboard', () => {
    const after = before.map((frame) => ({ ...frame, centerX: frame.centerX + 50, centerY: frame.centerY - 20 }));
    assert.deepEqual(detectWholeMoodboardMove(before, after), { moved: true, deltaX: 50, deltaY: -20 });
  });

  test('une seule ligne déplacée : ce n\'en est pas un', () => {
    const after = [before[0], { ...before[1], centerY: -400 }];
    assert.equal(detectWholeMoodboardMove(before, after).moved, false);
  });

  test('une ligne redimensionnée : ce n\'en est pas un', () => {
    const after = before.map((frame) => ({ ...frame, centerX: frame.centerX + 50 }));
    after[1].width = 1300;
    assert.equal(detectWholeMoodboardMove(before, after).moved, false);
  });

  test('rien n\'a bougé : ce n\'en est pas un', () => {
    assert.equal(detectWholeMoodboardMove(before, before).moved, false);
  });
});

describe('ne modifier que ce qui change', () => {
  test('une différence sous le demi-dp est ignorée', () => {
    assert.equal(needsUpdate({ centerX: 10, centerY: 10, width: 100 }, { centerX: 10.3, centerY: 10, width: 100 }), false);
  });

  test('un déplacement ou une nouvelle taille déclenche une mise à jour', () => {
    assert.equal(needsUpdate({ centerX: 10, centerY: 10, width: 100 }, { centerX: 12, centerY: 10 }), true);
    assert.equal(needsUpdate({ centerX: 10, centerY: 10, width: 100 }, { width: 120 }), true);
  });

  test('une valeur inconnue déclenche une mise à jour', () => {
    assert.equal(needsUpdate({ centerX: 10 }, { centerY: 5 }), true);
  });
});

describe('largeur de la colonne titre', () => {
  test("hauteur du bloc d'images : une sous-ligne, deux sous-lignes, ligne vide", () => {
    assert.equal(imageBlockHeightFor({ images: makeImages([1]), rowWidth: 760, settings: testSettings }), 100);
    assert.equal(imageBlockHeightFor({ images: makeImages([1, 1, 1, 1, 1, 1]), rowWidth: 760, settings: testSettings }), 210);
    assert.equal(imageBlockHeightFor({ images: [], rowWidth: 760, settings: testSettings }), 100);
  });

  test('un texte qui tient déjà garde la largeur du réglage', () => {
    const width = estimateRequiredColumnWidth({
      images: makeImages([1]),
      rowWidth: 1200,
      settings: testSettings,
      measuredTextHeight: 80,
      measuredAtWidth: 200,
    });
    assert.equal(width, 200);
  });

  test('un texte deux fois trop haut double la largeur de la colonne', () => {
    // 200 de haut à 200 de large : il faut 400 de large pour tenir dans 100.
    const width = estimateRequiredColumnWidth({
      images: makeImages([1]),
      rowWidth: 1200,
      settings: testSettings,
      measuredTextHeight: 200,
      measuredAtWidth: 200,
    });
    assert.equal(width, 400);
  });

  test('élargir la colonne fait passer des images à la ligne, ce qui aide le texte', () => {
    // 8 images carrées : une sous-ligne à 200 de colonne, deux à partir de 290.
    const width = estimateRequiredColumnWidth({
      images: makeImages([1, 1, 1, 1, 1, 1, 1, 1]),
      rowWidth: 1200,
      settings: testSettings,
      measuredTextHeight: 300,
      measuredAtWidth: 200,
    });
    assert.equal(width, 290);
  });

  test('la colonne ne dépasse jamais la moitié de la ligne', () => {
    const width = estimateRequiredColumnWidth({
      images: makeImages([1]),
      rowWidth: 1200,
      settings: testSettings,
      measuredTextHeight: 5000,
      measuredAtWidth: 200,
    });
    assert.equal(width, 600);
  });

  test("la plus grande largeur demandée l'emporte pour tout le moodboard", () => {
    assert.equal(moodboardColumnWidth(360, [360, 480, undefined, 420]), 480);
    assert.equal(moodboardColumnWidth(360, []), 360);
  });
});

describe('échelle du moodboard', () => {
  test("à 100 %, les réglages ne changent pas", () => {
    const settings = scaledSettings({ imageHeight: 240 });
    assert.equal(settings.imageHeight, 240);
    assert.equal(settings.containerPadding, 60);
  });

  test('à 200 %, toutes les tailles doublent', () => {
    const settings = scaledSettings({ imageHeight: 240, titleFontSize: 48, scalePercent: 200 });
    assert.equal(settings.imageHeight, 480);
    assert.equal(settings.titleFontSize, 96);
    assert.equal(settings.descriptionFontSize, 44);
    assert.equal(settings.columnGap, 96);
    assert.equal(settings.containerPadding, 120);
    assert.equal(settings.scalePercent, 200);
  });

  test('une échelle absurde est ramenée à une valeur raisonnable', () => {
    assert.equal(safeScalePercent(undefined), 100);
    assert.equal(safeScalePercent(2), 10);
    assert.equal(safeScalePercent(5000), 1000);
    assert.equal(safeScalePercent(149.6), 150);
  });

  test("largeur et hauteur multipliées par le même facteur : c'est un scale", () => {
    const ratio = uniformScaleRatio({ width: 1800, height: 400 }, { width: 3600, height: 800 });
    assert.equal(ratio, 2);
  });

  test("largeur seule changée : c'est un redimensionnement, pas un scale", () => {
    assert.equal(uniformScaleRatio({ width: 1800, height: 400 }, { width: 2400, height: 400 }), null);
  });

  test('aucun changement notable : pas de scale', () => {
    assert.equal(uniformScaleRatio({ width: 1800, height: 400 }, { width: 1810, height: 402 }), null);
    assert.equal(uniformScaleRatio(undefined, { width: 10, height: 10 }), null);
  });
});
