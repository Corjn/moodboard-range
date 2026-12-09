# Moodboard rangé

App Miro qui range toute seule des moodboards organisés en lignes de catégories. Chaque moodboard est un cadre général (une frame Miro grise qui porte son nom), et chaque catégorie est une frame blanche à l'intérieur, avec à gauche le titre en gros et une description dessous (des textes Miro normaux, qu'on modifie directement sur le board), et à droite les images, toutes à la même hauteur, qui se suivent de gauche à droite et passent à la ligne quand elles dépassent la largeur de la frame. Les catégories sont empilées avec un espace constant, et quand l'une grandit ou rétrécit celles du dessous se décalent.

## ce qu'on peut faire sur le board

déposer des images : glisser des fichiers depuis le bureau dans une catégorie, ou glisser une image déjà posée sur le board dans une catégorie, elle s'insère là où on la lâche (l'ordre se lit sous-ligne par sous-ligne, de gauche à droite).

réorganiser : glisser une image entre deux autres, dans la même catégorie ou dans une autre, elle prend sa place et la catégorie qu'elle quitte se referme.

sortir une image : la glisser hors du moodboard, elle redevient une image libre à sa taille actuelle.

élargir ou rétrécir une catégorie : tirer le bord droit de sa frame, les images se réorganisent (plus ou moins d'images par sous-ligne).

réordonner les catégories : glisser une catégorie (en l'attrapant par un bord vide) au-dessus ou en dessous d'une autre, ou utiliser les flèches du panneau.

déplacer tout le moodboard : glisser le cadre général par son nom (l'étiquette au-dessus de son coin gauche), tout suit.

écrire : modifier le titre ou la description comme n'importe quel texte Miro, la catégorie s'ajuste quand on clique ailleurs (Miro ne prévient pas l'app pendant la frappe). Le bloc titre + description ne dépasse jamais la hauteur des images : s'il est trop long, la colonne de texte s'élargit (au plus la moitié de la catégorie), et toutes les catégories du moodboard prennent la même largeur de colonne, la plus grande, pour que les images partent toutes du même bord. Le réglage « Largeur colonne titre » est la largeur minimum.

## le panneau

On l'ouvre en cliquant sur l'icône de l'app dans la barre de gauche (ou par le « + » de la barre d'outils, en cherchant le nom de l'app). On y trouve la liste des moodboards du board et le bouton « + Nouveau », puis pour le moodboard choisi l'interrupteur « Rangement auto », « + Ajouter une catégorie », « Tout ranger » (au cas où), « Aligner les largeurs » (toutes les catégories prennent la largeur de la plus large) et « Voir » (cadre la vue sur le moodboard). La liste des catégories permet de les renommer, de les monter, de les descendre et de les supprimer (il faut cliquer deux fois sur la croix, et les images sont posées à droite du moodboard, jamais supprimées). En dessous, « Ajouter des images par adresse web » prend une adresse d'image par ligne (pratique avec un lien copié depuis Google Images ou Wikimedia), et « Réglages du moodboard » règle la hauteur des images, l'espace entre images, l'espace entre catégories, la largeur de la colonne titre et la taille du titre, plus l'échelle (en %) qui multiplie toutes ces tailles d'un coup (200 = tout deux fois plus grand, marges et textes compris). Pour agrandir un moodboard on peut aussi tout sélectionner et faire un scale avec Miro : l'app s'en rend compte et le traduit en nouvelle échelle, au lieu de tout ranger de travers.

Quand on sélectionne un élément d'un moodboard sur le board, le panneau passe tout seul sur ce moodboard.

## installer l'app

Il y a trois étapes : mettre les fichiers en ligne sur GitHub Pages, déclarer l'app dans Miro, puis l'installer sur l'équipe où sont tes vrais boards. L'app est déjà en ligne sur https://corjn.github.io/moodboard-range/ (dépôt https://github.com/Corjn/moodboard-range), l'étape 1 ne sert que pour refaire une installation ailleurs.

### 1. mettre en ligne sur GitHub Pages

1. Sur github.com, créer un nouveau dépôt (par exemple `moodboard-range`), public, sans README.
2. Envoyer le contenu de ce dossier dans le dépôt (avec git : `git remote add origin https://github.com/<compte>/moodboard-range.git` puis `git push -u origin main`, ou en glissant les fichiers dans la page du dépôt avec « Add file », « Upload files »).
3. Dans le dépôt, Settings, Pages, « Deploy from a branch », branche `main`, dossier `/ (root)`, Save.
4. Au bout d'une minute environ, l'app est servie sur `https://<compte>.github.io/moodboard-range/`. Ouvrir `https://<compte>.github.io/moodboard-range/index.html` dans le navigateur doit afficher une page blanche (c'est normal, c'est le script de fond).

### 2. déclarer l'app dans Miro

Une seule fois. Si l'app « Corjn's Moodboard » de développement existe déjà, il suffit de changer son adresse (point 3).

1. Dans Miro, avatar, Settings, onglet « Vos applications » (ou directement https://miro.com/app/settings/user-profile/apps), puis « + Create new app ». S'il n'y a pas encore d'équipe développeur, Miro propose d'en créer une (« Create a dev team »).
2. Donner un nom, garder la Dev team, laisser décochée la case sur l'expiration du jeton, « Créer l'application ».
3. Sur la page de l'app, « Edit in Manifest », coller le contenu de `manifest.yaml` puis Save. Les permissions demandées sont `boards:read` et `boards:write`, rien d'autre.
4. « Edit in UI », puis « Install app and get OAuth token », choisir la Dev team, « Install & authorize ». Le jeton affiché ne sert pas (l'app n'utilise que le Web SDK), il ne faut pas le partager.

### 3. l'installer sur ta vraie équipe

La Dev team ne sert qu'aux tests (c'est écrit dans la doc Miro). Pour tes vrais boards : sur la page de l'app (Settings, « Vos applications », l'app), descendre jusqu'à la partie « Share app », copier l'adresse d'installation, l'ouvrir dans le navigateur, choisir ton équipe habituelle dans la liste et autoriser. Ensuite, sur un board de cette équipe, l'app apparaît dans la barre de gauche (ou via le « + »).

## limites connues

L'événement Miro qui signale les déplacements et redimensionnements (`experimental:items:update`) est marqué expérimental dans la doc, c'est le cœur du rangement automatique, s'il change un jour il faudra adapter l'app (« Tout ranger » marchera toujours).

Miro limite le nombre d'appels d'une app : déplacer une image coûte cher, on peut en déplacer environ 200 par minute et 2000 par heure. L'app ne bouge que ce qui doit bouger (au dp près), ne relit le board que quand c'est nécessaire, et n'écrit ses enregistrements qu'une fois par geste. Si la limite approche, elle attend et affiche un message : un changement qui déplace toutes les images d'un très gros moodboard (largeur de colonne, hauteur des images) peut prendre une minute ou deux.

Le Ctrl+Z annule aussi les rangements de l'app, mais Miro ne la prévient pas : la catégorie est remise en ordre au prochain geste dans cette catégorie, ou avec « Tout ranger ».

Les événements n'arrivent qu'à l'onglet où l'on agit : si deux personnes travaillent en même temps, chacune doit avoir lancé l'app pour que ses propres gestes soient rangés.

Une frame lâchée presque entièrement sur une autre est emboîtée dedans par Miro, l'app la ressort aussitôt, mais on voit le mouvement.

Les frames n'acceptent pas de métadonnées dans Miro : une catégorie est reconnue grâce à la liste enregistrée par l'app sur le board et au texte titre qu'elle contient. Si on copie-colle une catégorie, la copie devient une frame normale que l'app ne range pas.

Supprimer le cadre général supprime tout son contenu (c'est le fonctionnement normal des frames dans Miro), Ctrl+Z le rétablit.

Il arrive que Miro mette longtemps à répondre à l'app (une fois, une lecture du stockage n'a plus jamais répondu). Chaque appel au stockage est donc limité à 10 secondes, et l'app reprend au prochain geste.

## comment c'est fait

Tout est en HTML et en modules JavaScript, sans outil de compilation, servi tel quel par GitHub Pages.

`index.html` et `src/headless.js` : le script de fond, qui tourne tant que le board est ouvert, écoute le board et range.

`src/engine.js` : le moteur, qui reçoit les événements (création, déplacement, redimensionnement, suppression, sélection), attend 400 ms sans nouvel événement, puis range les catégories touchées. Il ne réagit pas à ses propres modifications (Miro ne les lui renvoie pas, et il ignore ce qu'il a créé lui-même).

`src/layout.js` : le calcul de la mise en page, sans rien de Miro dedans, testé par `tests/layout.test.js`.

`panel.html`, `src/panel.js`, `styles/panel.css` : le panneau, qui envoie ses demandes au script de fond.

`src/storage.js` : l'enregistrement des moodboards sur le board (réglages, ordre des catégories).

`src/rate-limiter.js` : le respect du quota Miro.

Deux découvertes faites sur un vrai board ont demandé des contournements, elles sont expliquées dans le code : Miro vérifie un rétrécissement de frame autour de son ancien centre, donc l'app rétrécit par petites étapes, et quand on rétrécit une frame à la main Miro détache les images qui dépassent, donc l'app les retrouve et les rattache.

## développer en local

Il faut Node 18 ou plus, rien à installer. `npm test` lance les tests de la mise en page. `npm run serveur` sert le dossier sur http://localhost:3000/ : une app Miro de développement dont l'adresse est `http://localhost:3000/index.html` charge alors cette version (avec Chrome, Safari refuse le http en local). En local, le moteur écrit aussi son journal dans `journal-sonde.log`.

Le dossier `sonde/` contient l'outil qui a servi à vérifier le comportement réel de Miro avant d'écrire le moteur (son panneau note tous les événements reçus).
