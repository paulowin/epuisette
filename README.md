# Épuisette

Extension Chrome (Manifest V3) qui repère les fichiers **vidéo** et **audio**
chargés par une page web et permet de les télécharger en un clic — y compris
les flux **HLS** (`.m3u8`) non chiffrés de vidéo à la demande.

Aucune dépendance à installer : du JavaScript, du HTML et du CSS. La seule
librairie, [mux.js](https://github.com/videojs/mux.js) (conversion TS → MP4),
est incluse dans le dossier `vendor/` ; rien n'est chargé depuis Internet.

## Installation

1. Téléchargez ou clonez ce dépôt sur votre ordinateur.
2. Dans Chrome, ouvrez `chrome://extensions`.
3. Activez le **Mode développeur** (interrupteur en haut à droite).
4. Cliquez sur **« Charger l'extension non empaquetée »** et choisissez le
   dossier du dépôt (celui qui contient `manifest.json`).
5. Épinglez l'icône d'Épuisette dans la barre d'outils (menu « pièce de puzzle »)
   pour l'avoir sous la main.

Après une modification du code, cliquez sur le bouton ↻ de la carte de
l'extension dans `chrome://extensions` pour la recharger.

## Utilisation

1. Ouvrez la page qui contient la vidéo ou le son.
2. **Lancez la lecture** : c'est à ce moment que le navigateur charge le fichier
   et qu'Épuisette peut le repérer.
3. Le nombre de médias trouvés s'affiche en badge sur l'icône.
4. Cliquez sur l'icône : pour chaque média, vous voyez son nom, son type
   (vidéo / audio), son format et sa taille.
   - **Télécharger** ouvre la boîte « Enregistrer sous » avec un nom construit à
     partir du titre de la page.
   - **Copier le lien** place l'adresse du fichier dans le presse-papiers.
   - **Vider la liste** efface les médias repérés pour cet onglet.

### Flux HLS

Beaucoup de sites ne servent pas un fichier unique mais un flux HLS : une
playlist `.m3u8` qui pointe vers des centaines de petits segments. Pour ces
entrées (« Flux HLS ») :

1. Le popup lit la playlist et affiche la **durée**, une estimation de la taille
   et un menu des **qualités** (par exemple « 1080p · 5,2 Mb/s ») ; la meilleure
   est sélectionnée par défaut.
2. **Télécharger** ouvre la page de téléchargement d'Épuisette dans un nouvel
   onglet. Elle récupère les segments (5 en parallèle, 3 nouvelles tentatives
   par segment), affiche la progression, les Mo reçus et la vitesse, et propose
   un bouton **Annuler**.
3. Une fois les segments reçus, le fichier est assemblé puis la boîte
   « Enregistrer sous » s'ouvre :
   - segments MPEG-TS → convertis automatiquement en **`.mp4`** (ou `.m4a` pour
     un flux audio seul), sans réencodage : l'image et le son restent identiques,
     seul l'« emballage » change ;
   - segments fMP4 → fichier **`.mp4`** (segment d'initialisation + segments).

   Dans les deux cas, le MP4 est ensuite réécrit en **MP4 classique** (vraie
   durée, index complet) : le format « fragmenté » produit par la conversion,
   fait pour le streaming, est refusé par beaucoup de lecteurs (lecteur
   Windows, QuickTime, téléphones, logiciels de montage).

   La conversion n'est possible que pour la vidéo H.264 et l'audio AAC (le cas
   de la grande majorité des flux HLS). Sinon — autre codec (HEVC, AC-3…), flux
   avec ruptures (`#EXT-X-DISCONTINUITY`, souvent des publicités insérées) ou
   échec de la conversion — le fichier est gardé en **`.ts`**, la page explique
   pourquoi, et il reste lisible avec [VLC](https://www.videolan.org/) ou
   convertible avec `ffmpeg -i video.ts -c copy video.mp4`.

Laissez l'onglet de téléchargement ouvert jusqu'à la fin : c'est lui qui tient
le fichier en mémoire. Au-delà d'environ **2 Go**, la mémoire du navigateur peut
saturer ; Épuisette vous prévient et demande confirmation. Quand une conversion
en MP4 est prévue, le seuil est d'environ **1 Go**, car la conversion garde
brièvement le TS et le MP4 en mémoire. Choisir une qualité
plus basse est alors plus sûr.

Si le serveur exige un `Referer`, Épuisette pose pendant le téléchargement une
règle de session `declarativeNetRequest` qui renvoie l'adresse de la page
d'origine, limitée aux domaines du flux et à l'onglet de téléchargement, puis la
retire à la fin.

La liste est propre à chaque onglet et se vide automatiquement quand l'onglet
change de page ou est fermé.

## Comment ça marche

- `background.js` (service worker) écoute `chrome.webRequest.onHeadersReceived`
  sans bloquer les requêtes. Une réponse est retenue si son `Content-Type`
  commence par `video/` ou `audio/`, ou si l'URL se termine par une extension
  connue (`.mp4`, `.m4v`, `.webm`, `.mkv`, `.mov`, `.ogv`, `.mp3`, `.m4a`, `.aac`,
  `.ogg`, `.oga`, `.opus`, `.wav`, `.flac`).
- Les playlists HLS sont repérées par leur URL (`.m3u8`) ou leur type
  (`application/vnd.apple.mpegurl`, `application/x-mpegurl`, `audio/mpegurl`),
  les manifestes DASH par `.mpd` ou `application/dash+xml`. Quand une playlist
  « maître » est repérée, ses sous-playlists (qualités, pistes audio) ne sont
  pas affichées séparément.
- Sont ignorés : les fragments de flux (`.ts`, `.m4s`, `video/mp2t`,
  `video/iso.segment`), les réponses en erreur
  (statut ≥ 400), les requêtes qui ne viennent pas d'un onglet, et les fichiers
  de moins de 150 Ko quand leur taille est connue.
- La taille est lue dans `Content-Range` (taille totale du fichier) ou, à défaut,
  dans `Content-Length`.
- Les paramètres de plage d'octets (`range`, `rn`, `rbuf`, `bytestart`,
  `byteend`) sont retirés de l'URL, et les doublons fusionnés (on garde la plus
  grande taille vue).
- La liste est stockée dans `chrome.storage.session` (avec un cache en mémoire et
  une file d'écriture), pour survivre à la mise en veille du service worker.
- Le popup dialogue avec le service worker par les messages `getMedia` et `clear`.
- `hls.js` analyse les playlists (variantes, segments, durée, segment
  d'initialisation, plages d'octets, chiffrement) sans faire de requête ; il est
  partagé par le service worker, le popup et la page de téléchargement.
- `download.html` / `download.js` téléchargent et assemblent les segments : un
  service worker MV3 ne peut pas créer d'URL de Blob, d'où cette page dédiée.

## Ce qui est pris en charge… ou pas

| Pris en charge | Non pris en charge |
| --- | --- |
| Fichiers vidéo/audio directs (MP4, WebM, MP3…) | Contenus protégés par DRM (Netflix, Disney+, Prime Video… : Widevine, FairPlay, PlayReady) |
| Flux HLS **non chiffrés** de vidéo à la demande | Flux HLS **chiffrés** (`#EXT-X-KEY` AES-128, SAMPLE-AES…) |
| Segments MPEG-TS (→ `.mp4`, ou `.ts` si non convertible) et fMP4 (→ `.mp4`) | Flux **en direct** (playlist sans `#EXT-X-ENDLIST`) |
| Plages d'octets (`#EXT-X-BYTERANGE`) | Flux **DASH** (`.mpd`) : affichés, mais non téléchargeables pour l'instant |
| Sites qui vérifient le `Referer` | Qualités dont l'audio est une **piste séparée** (`#EXT-X-MEDIA TYPE=AUDIO` avec URI) |

## Limites

- **Pas de contournement des DRM ni d'aucune protection.** Dès qu'une playlist
  contient une clé de chiffrement (`#EXT-X-KEY` ou `#EXT-X-SESSION-KEY` avec une
  méthode autre que `NONE`) ou une balise de DRM, le flux est marqué « Protégé,
  téléchargement impossible » : Épuisette ne télécharge ni la clé ni les
  segments, et n'essaie jamais de déchiffrer quoi que ce soit.
- **Directs** : les flux en direct ne sont pas pris en charge (« Direct, non pris
  en charge »).
- **DASH** : les manifestes `.mpd` sont repérés mais pas téléchargeables dans
  cette version.
- **Pistes audio séparées** : si la qualité choisie dépend d'une piste audio
  distincte, elle est signalée comme non prise en charge (une autre qualité du
  menu peut convenir).
- **Mémoire** : un flux HLS est assemblé en mémoire avant l'enregistrement ;
  au-delà d'environ 2 Go, l'onglet peut planter.
- **Conversion MP4** : limitée au H.264 + AAC et aux flux sans rupture ; dans
  les autres cas le fichier reste en `.ts` (VLC le lit directement, `ffmpeg` le
  convertit sans perte).
- **Referer et cookies** : pour les fichiers directs, certains sites qui
  vérifient l'origine de la requête ou exigent une session peuvent refuser le
  téléchargement. Un lien temporaire peut aussi expirer.
- La taille affichée peut être « inconnue » quand le serveur ne l'indique pas.
- Les médias générés dans la page (`blob:`, MediaSource) qui ne passent ni par
  un fichier complet ni par une playlist HLS ne sont pas repérés.

## Usage responsable

Ne téléchargez que des contenus que vous avez le droit d'enregistrer : vos
propres fichiers, des contenus libres de droits ou sous licence permissive, ou
avec l'autorisation de leurs auteurs. Respectez les conditions d'utilisation des
sites que vous visitez.

## Structure

```
manifest.json               Déclaration de l'extension (MV3)
background.js               Service worker : détection et stockage des médias
hls.js                      Analyse des playlists HLS (module réutilisable)
commun.js / commun.css      Fonctions et styles partagés (noms de fichiers, Referer…)
popup.html / .css / .js     Interface du popup
download.html / .css / .js  Page de téléchargement, conversion et assemblage des flux HLS
vendor/mux.min.js           mux.js 7.1.0 (Apache-2.0), conversion MPEG-TS → MP4
mp4.js                      Réécriture du MP4 fragmenté en MP4 classique
icons/                      Icônes 16, 32, 48 et 128 px
tests/                      Tests du parseur HLS et de la réécriture MP4
tools/generer_icones.py     Script de génération des icônes (Pillow)
```

Pour lancer les tests (Node.js 18 ou plus) :
`node --test tests/hls.test.js tests/mp4.test.js`.

Pour régénérer les icônes : `pip install Pillow` puis
`python3 tools/generer_icones.py`.
