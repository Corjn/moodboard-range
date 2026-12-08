# Moodboard rangé

App Miro (Web SDK v2) qui range automatiquement des moodboards organisés en lignes de catégories : chaque catégorie est une frame Miro, avec le titre et la description à gauche (des textes Miro normaux, modifiables sur le board) et les images à droite, toutes à la même hauteur, qui passent à la ligne quand elles dépassent la largeur de la frame.

état : le module de mise en page est écrit et testé, la sonde est prête à être essayée sur un board, le script headless et le panneau ne sont pas encore écrits.

## contenu du dossier

`src/layout.js` : le calcul de la mise en page, sans rien de Miro dedans (il reçoit des tailles, il rend des positions), ce qui permet de le tester sans board.

`tests/layout.test.js` : les tests de ce calcul (images carrées, panoramas, verticales, images plus larges que la zone, ligne vide, texte plus haut que les images, insertion à l'endroit du dépôt, empilement des lignes...). On les lance avec `npm test`, il faut juste Node (18 ou plus), rien à installer.

`sonde/` : une petite app de test qui écrit dans un journal tout ce que Miro envoie comme événements, pour vérifier sur un vrai board les points que la doc du SDK ne précise pas.

`outils/serveur-local.mjs` : un serveur web minimal pour faire tourner l'app en local (`npm run serveur`, puis tout est servi sur http://localhost:3000/).

## essayer la sonde

Il faut Chrome (Safari refuse le http en local, d'après la doc Miro), puis :

1. lancer le serveur local, dans le dossier du projet : `npm run serveur` (laisser la fenêtre ouverte) ;
2. dans Miro, cliquer sur son avatar, Settings, onglet « Your apps », puis « + Create new app » (si on n'a pas encore d'équipe développeur, Miro propose d'en créer une, il faut cocher les conditions et valider « Create team »), nommer l'app « Moodboard rangé (sonde) » et valider « Create app » ;
3. sur la page de l'app, cliquer « Edit in Manifest », remplacer le contenu par celui de `sonde/manifest-sonde.yaml`, « Save », puis revenir avec « Edit in UI » ;
4. dans la partie Permissions, cliquer « Install app and get OAuth token », choisir l'équipe développeur (Dev team), « Install & authorize », puis « Close » (le jeton affiché ne sert à rien ici) ;
5. ouvrir un board de l'équipe développeur (la doc Miro demande de ne s'en servir que pour tester), ouvrir les apps depuis la barre d'outils de gauche, lancer « Moodboard rangé (sonde) » et accepter les permissions la première fois ;
6. cliquer sur l'icône de l'app pour ouvrir le panneau, l'épingler, et suivre les étapes affichées dans le panneau, puis « Copier le journal ».

## ce qui a été vérifié dans la doc Miro

Les frames n'acceptent pas de métadonnées (seulement les images, textes, formes, cartes...), donc une frame de l'app est reconnue grâce au texte titre qu'elle contient, qui porte les métadonnées, et grâce à la liste des lignes de chaque moodboard rangée dans le stockage de l'app sur le board.

L'événement qui signale les déplacements et redimensionnements (`experimental:items:update`) est encore expérimental et ne se déclenche pas quand on tape du texte, la hauteur d'un texte est donc relue quand la sélection change.

Déplacer ou redimensionner une image coûte 500 crédits sur un quota de 100 000 par minute (et 1 000 000 par heure), soit environ 200 images par minute, d'où l'idée de ne toucher qu'aux images qui doivent vraiment bouger, et de laisser les frames déplacer leurs images d'un seul coup quand une ligne se décale.
