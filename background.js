/*
 * Épuisette — service worker.
 *
 * Observe les réponses réseau de chaque onglet, repère celles qui
 * ressemblent à un fichier vidéo ou audio complet, et tient à jour une
 * liste par onglet (stockée dans chrome.storage.session, car le service
 * worker peut être endormi puis réveillé à tout moment).
 */

'use strict';

// Parseur de playlists HLS, partagé avec les pages de l'extension.
importScripts('hls.js');

// ---------------------------------------------------------------------------
// Constantes de détection
// ---------------------------------------------------------------------------

/** Extensions reconnues comme médias, avec leur type. */
const EXTENSIONS_MEDIA = {
  mp4: 'video', m4v: 'video', webm: 'video', mkv: 'video', mov: 'video', ogv: 'video',
  mp3: 'audio', m4a: 'audio', aac: 'audio', ogg: 'audio', oga: 'audio',
  opus: 'audio', wav: 'audio', flac: 'audio'
};

/** Extensions de fragments de flux : jamais retenues. */
const EXTENSIONS_IGNOREES = new Set(['ts', 'm4s']);

/** Types MIME de fragments de flux : jamais retenus. */
const MIME_IGNORES = ['video/mp2t', 'video/iso.segment'];

/** Types MIME des playlists HLS. */
const MIME_HLS = ['application/vnd.apple.mpegurl', 'application/x-mpegurl', 'audio/mpegurl', 'audio/x-mpegurl'];

/** Types MIME des manifestes DASH. */
const MIME_DASH = ['application/dash+xml'];

/** Correspondance type MIME → extension de fichier, pour les URL sans extension. */
const MIME_VERS_EXTENSION = {
  'video/mp4': 'mp4', 'video/x-m4v': 'm4v', 'video/webm': 'webm',
  'video/x-matroska': 'mkv', 'video/quicktime': 'mov', 'video/ogg': 'ogv',
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a',
  'audio/aac': 'aac', 'audio/ogg': 'ogg', 'audio/opus': 'opus', 'audio/webm': 'webm',
  'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav',
  'audio/flac': 'flac', 'audio/x-flac': 'flac'
};

/** Taille minimale (en octets) d'un média, quand la taille est connue. */
const TAILLE_MIN = 150 * 1024;

/** Paramètres d'URL décrivant une plage d'octets, à retirer pour obtenir le fichier entier. */
const PARAMS_PLAGE = ['range', 'rn', 'rbuf', 'bytestart', 'byteend'];

/** Origine des pages de l'extension, pour ignorer ses propres requêtes. */
const ORIGINE_EXTENSION = `chrome-extension://${chrome.runtime.id}`;

/** Nombre maximal de médias conservés par onglet (garde-fou). */
const MAX_PAR_ONGLET = 200;

// ---------------------------------------------------------------------------
// État : cache mémoire + stockage de session + file d'écriture
// ---------------------------------------------------------------------------

/**
 * Cache mémoire : tabId → { pageUrl, items }.
 * Il est perdu quand le service worker s'endort ; chrome.storage.session
 * fait alors office de source de vérité.
 */
const cache = new Map();

/**
 * File de promesses : chaque lecture-modification-écriture passe par ici,
 * l'une après l'autre, pour éviter que deux réponses réseau simultanées
 * n'écrasent mutuellement leurs ajouts.
 */
let file = Promise.resolve();

function enFile(tache) {
  const resultat = file.then(tache);
  // La file continue même si une tâche échoue.
  file = resultat.catch((err) => console.error('[Épuisette]', err));
  return resultat;
}

const cleStockage = (tabId) => `onglet:${tabId}`;

/** Lit l'état d'un onglet (cache, sinon stockage de session). */
async function lireOnglet(tabId) {
  if (cache.has(tabId)) return cache.get(tabId);
  const cle = cleStockage(tabId);
  const donnees = await chrome.storage.session.get(cle);
  const etat = donnees[cle] || { pageUrl: null, items: [] };
  cache.set(tabId, etat);
  return etat;
}

/** Enregistre l'état d'un onglet et met à jour le badge. */
async function ecrireOnglet(tabId, etat) {
  cache.set(tabId, etat);
  await chrome.storage.session.set({ [cleStockage(tabId)]: etat });
  await majBadge(tabId, etat.items.length);
}

/** Oublie complètement un onglet (fermeture). */
async function oublierOnglet(tabId) {
  cache.delete(tabId);
  await chrome.storage.session.remove(cleStockage(tabId));
}

/** Affiche le nombre de médias trouvés sur l'icône de l'onglet. */
async function majBadge(tabId, nombre) {
  try {
    await chrome.action.setBadgeText({ tabId, text: nombre > 0 ? String(nombre) : '' });
    if (nombre > 0) {
      await chrome.action.setBadgeBackgroundColor({ tabId, color: '#B7791F' });
      // setBadgeTextColor n'existe qu'à partir de Chrome 110.
      if (chrome.action.setBadgeTextColor) {
        await chrome.action.setBadgeTextColor({ tabId, color: '#FFFFFF' });
      }
    }
  } catch {
    // L'onglet a pu être fermé entre-temps : rien à faire.
  }
}

// ---------------------------------------------------------------------------
// Utilitaires d'analyse
// ---------------------------------------------------------------------------

/** Renvoie la valeur d'un en-tête (insensible à la casse), ou null. */
function entete(headers, nom) {
  if (!headers) return null;
  const cible = nom.toLowerCase();
  const trouve = headers.find((h) => h.name.toLowerCase() === cible);
  return trouve ? (trouve.value || '') : null;
}

/** Extension (en minuscules, sans le point) du chemin de l'URL, ou ''. */
function extensionDe(url) {
  try {
    const chemin = new URL(url).pathname;
    const m = /\.([a-z0-9]{1,5})$/i.exec(chemin);
    return m ? m[1].toLowerCase() : '';
  } catch {
    return '';
  }
}

/** Retire les paramètres de plage d'octets d'une URL. */
function nettoyerUrl(url) {
  try {
    const u = new URL(url);
    for (const p of PARAMS_PLAGE) u.searchParams.delete(p);
    return u.toString();
  } catch {
    return url;
  }
}

/** URL de page sans l'ancre (#…), pour comparer deux navigations. */
function sansAncre(url) {
  return typeof url === 'string' ? url.split('#')[0] : url;
}

/**
 * Taille réelle du fichier :
 *  - Content-Range « bytes 0-1023/987654 » → 987654 (taille totale) ;
 *  - sinon Content-Length ;
 *  - sinon null (inconnue).
 */
function tailleDe(headers) {
  const plage = entete(headers, 'content-range');
  if (plage) {
    const m = /\/\s*(\d+)\s*$/.exec(plage);
    if (m) return Number(m[1]);
    // « bytes 0-1023/* » : taille totale inconnue, on ne se fie pas à Content-Length
    // qui ne décrirait que le morceau reçu.
    return null;
  }
  const longueur = entete(headers, 'content-length');
  if (longueur && /^\d+$/.test(longueur.trim())) return Number(longueur.trim());
  return null;
}

/**
 * Analyse une réponse réseau. Renvoie un objet média, ou null si la réponse
 * n'est pas un média à retenir. Le champ « kind » vaut :
 *  - 'file' : fichier vidéo/audio complet, téléchargeable directement ;
 *  - 'hls'  : playlist HLS (.m3u8) ;
 *  - 'dash' : manifeste DASH (.mpd), affiché mais non pris en charge.
 */
function analyserReponse(details) {
  const mime = (entete(details.responseHeaders, 'content-type') || '')
    .split(';')[0].trim().toLowerCase();
  const ext = extensionDe(details.url);
  const url = details.url.toLowerCase();

  // Playlists HLS et manifestes DASH : pas de filtre de taille (ce sont de
  // petits fichiers texte qui décrivent le flux).
  if (MIME_HLS.includes(mime) || url.includes('.m3u8')) {
    return { kind: 'hls', url: details.url, type: 'video', mime: mime || null, format: 'HLS', taille: null, vuLe: Date.now() };
  }
  if (MIME_DASH.includes(mime) || ext === 'mpd') {
    return { kind: 'dash', url: details.url, type: 'video', mime: mime || null, format: 'DASH', taille: null, vuLe: Date.now() };
  }

  // Fragments de flux (segments HLS/DASH) : ignorés.
  if (EXTENSIONS_IGNOREES.has(ext) || MIME_IGNORES.includes(mime)) return null;

  // Détection par type MIME, sinon par extension.
  let type = null;
  if (mime.startsWith('video/')) type = 'video';
  else if (mime.startsWith('audio/')) type = 'audio';
  else if (EXTENSIONS_MEDIA[ext]) type = EXTENSIONS_MEDIA[ext];
  if (!type) return null;

  // Trop petit pour être un vrai média (sons d'interface, aperçus…).
  const taille = tailleDe(details.responseHeaders);
  if (taille !== null && taille < TAILLE_MIN) return null;

  // Format affiché et extension utilisée pour le nom du fichier téléchargé.
  const extension = EXTENSIONS_MEDIA[ext] ? ext : (MIME_VERS_EXTENSION[mime] || ext || (type === 'video' ? 'mp4' : 'mp3'));

  return {
    kind: 'file',
    url: nettoyerUrl(details.url),
    type,
    mime: mime || null,
    extension,
    format: extension.toUpperCase(),
    taille,
    vuLe: Date.now()
  };
}

/**
 * Referer à utiliser pour un flux : l'URL de l'onglet si la requête vient du
 * document principal, sinon l'origine du cadre (iframe) qui l'a faite — c'est
 * ce que le navigateur envoie lui-même dans ce cas.
 */
async function refererPour(details) {
  let pageUrl = null;
  try {
    pageUrl = (await chrome.tabs.get(details.tabId)).url || null;
  } catch {
    // Onglet introuvable : on se rabat sur l'initiateur.
  }
  const referer = details.frameId === 0 || !details.initiator
    ? pageUrl
    : `${details.initiator}/`;
  return { pageUrl, referer: referer || pageUrl };
}

// ---------------------------------------------------------------------------
// Mutations de la liste (toujours via la file)
// ---------------------------------------------------------------------------

/** Ajoute (ou met à jour) un média pour un onglet, dédupliqué par URL. */
function ajouterMedia(tabId, media) {
  return enFile(async () => {
    const etat = await lireOnglet(tabId);
    const existant = etat.items.find((it) => it.url === media.url);
    if (existant) {
      // Même fichier vu plusieurs fois (plages successives) : on garde la plus grande taille.
      const plusGrande = Math.max(existant.taille || 0, media.taille || 0);
      if (plusGrande > (existant.taille || 0)) {
        existant.taille = plusGrande;
        await ecrireOnglet(tabId, etat);
      }
      return false;
    }
    // Sous-playlist (variante de qualité, piste audio) d'une playlist maître déjà connue : on ne l'affiche pas.
    if (media.kind === 'hls' && etat.items.some((it) => it.sousPlaylists && it.sousPlaylists.includes(media.url))) {
      return false;
    }
    etat.items.push(media);
    if (etat.items.length > MAX_PAR_ONGLET) etat.items.shift();
    await ecrireOnglet(tabId, etat);
    return true;
  });
}

/**
 * Télécharge une playlist HLS nouvellement repérée pour savoir si c'est une
 * playlist maître. Si oui, on mémorise ses sous-playlists et on retire de la
 * liste celles qui y figurent déjà, pour n'afficher qu'une entrée par vidéo.
 * Le navigateur vient de la charger : elle est en général servie par le cache.
 */
async function examinerPlaylist(tabId, media) {
  let playlist;
  try {
    const reponse = await fetch(media.url, { credentials: 'include' });
    if (!reponse.ok) return;
    playlist = EpuisetteHLS.analyserPlaylist(await reponse.text(), media.url);
  } catch {
    return; // Accès refusé ou contenu illisible : l'entrée reste telle quelle.
  }
  if (playlist.type !== 'maitre') return;

  const sousPlaylists = [...playlist.variantes.map((v) => v.url), ...playlist.autresUrls];
  await enFile(async () => {
    const etat = await lireOnglet(tabId);
    const maitre = etat.items.find((it) => it.url === media.url);
    if (!maitre) return; // liste vidée entre-temps
    maitre.maitre = true;
    maitre.sousPlaylists = sousPlaylists;
    etat.items = etat.items.filter((it) => !(it.kind === 'hls' && sousPlaylists.includes(it.url)));
    await ecrireOnglet(tabId, etat);
  });
}

/** Ajoute un flux HLS ou DASH, avec l'URL de la page et le Referer à utiliser. */
async function ajouterFlux(details, media) {
  Object.assign(media, await refererPour(details));
  const ajoute = await ajouterMedia(details.tabId, media);
  if (ajoute && media.kind === 'hls') await examinerPlaylist(details.tabId, media);
}

/** Vide la liste d'un onglet ; si pageUrl est fourni, il devient la page de référence. */
function viderOnglet(tabId, pageUrl) {
  return enFile(async () => {
    const etat = await lireOnglet(tabId);
    await ecrireOnglet(tabId, {
      pageUrl: pageUrl !== undefined ? sansAncre(pageUrl) : etat.pageUrl,
      items: []
    });
  });
}

/** Vide la liste si l'onglet affiche désormais une autre page. */
function surChangementUrl(tabId, nouvelleUrl) {
  return enFile(async () => {
    const etat = await lireOnglet(tabId);
    const url = sansAncre(nouvelleUrl);
    if (etat.pageUrl === url) return;
    await ecrireOnglet(tabId, { pageUrl: url, items: [] });
  });
}

// ---------------------------------------------------------------------------
// Écouteurs (enregistrés au niveau supérieur pour réveiller le service worker)
// ---------------------------------------------------------------------------

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    // Requêtes hors onglet (service workers, autres extensions…) : ignorées.
    if (details.tabId < 0) return;
    // Requêtes faites par Épuisette elle-même (page de téléchargement) : ignorées.
    if (details.initiator === ORIGINE_EXTENSION) return;

    // Nouveau document principal : on repart d'une liste vide.
    // (Un lien direct vers un .mp4 ouvert dans l'onglet sera ajouté juste après.)
    if (details.type === 'main_frame') {
      viderOnglet(details.tabId, details.url);
    }

    // Réponses en erreur : ignorées.
    if (details.statusCode >= 400) return;

    const media = analyserReponse(details);
    if (!media) return;
    if (media.kind === 'file') ajouterMedia(details.tabId, media);
    else ajouterFlux(details, media).catch((err) => console.error('[Épuisette]', err));
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders']
);

// Changement d'URL de l'onglet (y compris navigation interne des sites « une page »).
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) surChangementUrl(tabId, changeInfo.url);
  // Chrome peut réinitialiser le badge à la fin d'un chargement : on le réaffiche.
  if (changeInfo.status === 'complete') {
    enFile(async () => majBadge(tabId, (await lireOnglet(tabId)).items.length));
  }
});

// Onglet fermé : on oublie sa liste.
chrome.tabs.onRemoved.addListener((tabId) => {
  enFile(() => oublierOnglet(tabId));
});

// Onglet remplacé (préchargement, page instantanée) : l'ancien identifiant disparaît.
chrome.tabs.onReplaced.addListener((_ajoute, retire) => {
  enFile(() => oublierOnglet(retire));
});

// Messages du popup : « getMedia » et « clear ».
chrome.runtime.onMessage.addListener((message, sender, repondre) => {
  // On n'accepte que les messages venant de l'extension elle-même.
  if (sender.id !== chrome.runtime.id || !message || typeof message.tabId !== 'number') {
    return false;
  }

  if (message.type === 'getMedia') {
    enFile(() => lireOnglet(message.tabId))
      .then((etat) => repondre({ ok: true, items: etat.items }))
      .catch((err) => repondre({ ok: false, erreur: String(err) }));
    return true; // réponse asynchrone
  }

  if (message.type === 'clear') {
    viderOnglet(message.tabId)
      .then(() => repondre({ ok: true }))
      .catch((err) => repondre({ ok: false, erreur: String(err) }));
    return true;
  }

  return false;
});
