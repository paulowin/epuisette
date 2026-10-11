# Épuisette

Extension Chrome (Manifest V3) qui repère les fichiers **vidéo** et **audio**
chargés par une page web et permet de les télécharger en un clic.

Aucune dépendance externe : du JavaScript, du HTML et du CSS, c'est tout.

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

La liste est propre à chaque onglet et se vide automatiquement quand l'onglet
change de page ou est fermé.

## Comment ça marche

- `background.js` (service worker) écoute `chrome.webRequest.onHeadersReceived`
  sans bloquer les requêtes. Une réponse est retenue si son `Content-Type`
  commence par `video/` ou `audio/`, ou si l'URL se termine par une extension
  connue (`.mp4`, `.m4v`, `.webm`, `.mkv`, `.mov`, `.ogv`, `.mp3`, `.m4a`, `.aac`,
  `.ogg`, `.oga`, `.opus`, `.wav`, `.flac`).
- Sont ignorés : les fragments de flux (`.ts`, `.m4s`, `video/mp2t`,
  `video/iso.segment`), les listes de lecture HLS/DASH, les réponses en erreur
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

## Limites

- **Pas de contournement des DRM ni d'aucune protection.** Les vidéos des
  plateformes protégées (Netflix, Disney+, Prime Video, etc.) sont chiffrées ;
  elles ne sont pas téléchargeables et l'extension n'essaie pas de les récupérer.
- **Les flux HLS / DASH (`.m3u8`, `.mpd`) ne sont pas pris en charge** dans cette
  version : ces vidéos sont découpées en centaines de petits fragments, qui sont
  volontairement ignorés. C'est le cas de nombreux grands sites de vidéo.
- **Referer et cookies** : certains sites vérifient l'origine de la requête ou
  exigent une session ; le téléchargement direct peut alors être refusé (erreur
  ou fichier vide). Une vidéo lue via un lien temporaire peut aussi expirer.
- La taille affichée peut être « inconnue » quand le serveur ne l'indique pas.
- Les médias générés dans la page (`blob:`, MediaSource) ne passent pas par le
  réseau sous forme de fichier complet et ne sont donc pas repérés.

## Usage responsable

Ne téléchargez que des contenus que vous avez le droit d'enregistrer : vos
propres fichiers, des contenus libres de droits ou sous licence permissive, ou
avec l'autorisation de leurs auteurs. Respectez les conditions d'utilisation des
sites que vous visitez.

## Structure

```
manifest.json            Déclaration de l'extension (MV3)
background.js            Service worker : détection et stockage des médias
popup.html / .css / .js  Interface du popup
icons/                   Icônes 16, 32, 48 et 128 px
tools/generer_icones.py  Script de génération des icônes (Pillow)
```

Pour régénérer les icônes : `pip install Pillow` puis
`python3 tools/generer_icones.py`.
