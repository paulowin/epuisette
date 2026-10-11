/*
 * Épuisette — popup.
 *
 * Demande au service worker la liste des médias de l'onglet actif et
 * l'affiche :
 *  - fichiers directs : téléchargement immédiat ou copie du lien ;
 *  - flux HLS : analyse de la playlist (qualités, durée, protection), puis
 *    ouverture de la page de téléchargement pour la qualité choisie ;
 *  - flux DASH : signalés, mais non pris en charge.
 *
 * Dépend de commun.js et hls.js (chargés avant dans popup.html).
 */

'use strict';

const elListe = document.getElementById('liste');
const elVide = document.getElementById('vide');
const elResume = document.getElementById('resume');
const elVider = document.getElementById('vider');
const elToast = document.getElementById('toast');
const modele = document.getElementById('modele-media');

/** Onglet actif (id + titre), renseigné au démarrage. */
let onglet = null;

/** Ordre d'affichage : flux HLS, puis fichiers, puis DASH. */
const RANG = { hls: 0, file: 1, dash: 2 };

const kindDe = (media) => media.kind || 'file';

// ---------------------------------------------------------------------------
// Petits retours visuels
// ---------------------------------------------------------------------------

let minuteurToast = null;

function afficherToast(texte, erreur = false) {
  elToast.textContent = texte;
  elToast.classList.toggle('toast-erreur', erreur);
  elToast.hidden = false;
  clearTimeout(minuteurToast);
  minuteurToast = setTimeout(() => { elToast.hidden = true; }, erreur ? 4500 : 2200);
}

// ---------------------------------------------------------------------------
// Actions communes
// ---------------------------------------------------------------------------

/** Nom de fichier final : titre de l'onglet (ou nom tiré de l'URL) + extension. */
function nomTelechargement(media, numero) {
  let base = nettoyerNomFichier(onglet && onglet.title);
  if (!base) base = nettoyerNomFichier(nomLisible(media.url).replace(/\.[a-z0-9]{1,5}$/i, ''));
  if (!base) base = 'media';
  // Plusieurs fichiers sur la même page : on les numérote pour les distinguer.
  if (numero) base += ` (${numero})`;
  return `${base}.${media.extension || 'bin'}`;
}

async function telechargerFichier(media, numero) {
  try {
    await chrome.downloads.download({
      url: media.url,
      filename: nomTelechargement(media, numero),
      saveAs: true
    });
  } catch (err) {
    console.error('[Épuisette]', err);
    afficherToast('Téléchargement impossible : le site refuse peut-être l’accès direct.', true);
  }
}

async function copierLien(url) {
  try {
    await navigator.clipboard.writeText(url);
  } catch {
    // Solution de repli si l'API presse-papiers est indisponible.
    const zone = document.createElement('textarea');
    zone.value = url;
    zone.setAttribute('readonly', '');
    zone.style.position = 'fixed';
    zone.style.opacity = '0';
    document.body.appendChild(zone);
    zone.select();
    const ok = document.execCommand('copy');
    zone.remove();
    if (!ok) {
      afficherToast('Impossible de copier le lien.', true);
      return;
    }
  }
  afficherToast('Lien copié dans le presse-papiers.');
}

async function viderListe() {
  await chrome.runtime.sendMessage({ type: 'clear', tabId: onglet.id });
  afficher([]);
  afficherToast('Liste vidée.');
}

// ---------------------------------------------------------------------------
// Flux HLS
// ---------------------------------------------------------------------------

/** Cache des playlists déjà lues pendant la vie du popup : url → promesse. */
const playlistsLues = new Map();

function lirePlaylist(url, referer) {
  if (!playlistsLues.has(url)) {
    const promesse = lireTexteAvecReferer(url, { referer })
      .then((texte) => EpuisetteHLS.analyserPlaylist(texte, url));
    // En cas d'échec, on autorise une nouvelle tentative plus tard.
    promesse.catch(() => playlistsLues.delete(url));
    playlistsLues.set(url, promesse);
  }
  return playlistsLues.get(url);
}

/**
 * Prépare la carte d'un flux HLS : lit la playlist, remplit le menu des
 * qualités et active le bouton si le flux est téléchargeable.
 */
async function preparerFluxHls(media, noeud) {
  const elEtat = noeud.querySelector('.media-etat');
  const elQualite = noeud.querySelector('.media-qualite');
  const elSelect = noeud.querySelector('select');
  const elDuree = noeud.querySelector('.media-taille');
  const btn = noeud.querySelector('[data-action="telecharger"]');

  const etat = (texte, classe) => {
    elEtat.textContent = texte;
    elEtat.className = `media-etat ${classe || ''}`;
    elEtat.hidden = !texte;
  };

  btn.disabled = true;
  elDuree.textContent = 'analyse du flux…';

  let racine;
  try {
    racine = await lirePlaylist(media.url, media.referer);
  } catch (err) {
    console.warn('[Épuisette]', err);
    elDuree.textContent = 'durée inconnue';
    etat('Lecture de la playlist impossible (le site refuse peut-être l’accès).', 'etat-erreur');
    return;
  }

  // Liste des qualités : variantes d'une playlist maître, ou qualité unique.
  const variantes = racine.type === 'maitre'
    ? EpuisetteHLS.trierVariantes(racine.variantes)
    : [{ url: media.url, debit: 0, hauteur: null, audioSeparee: false, unique: true }];
  const parDefaut = racine.type === 'maitre' ? EpuisetteHLS.meilleureVariante(racine.variantes) : variantes[0];

  if (racine.type === 'maitre') {
    variantes.forEach((v, i) => {
      const option = document.createElement('option');
      option.value = String(i);
      option.textContent = EpuisetteHLS.libelleVariante(v) + (v.audioSeparee ? ' (audio séparé)' : '');
      option.selected = v === parDefaut;
      elSelect.appendChild(option);
    });
    elQualite.hidden = false;
  }

  // Jeton anti-course : seule la dernière vérification lancée met à jour la carte.
  let jeton = 0;

  /** Vérifie la variante choisie et met à jour durée, état et bouton. */
  const verifier = async () => {
    const moi = ++jeton;
    const variante = racine.type === 'maitre' ? variantes[Number(elSelect.value)] || parDefaut : parDefaut;
    btn.disabled = true;
    etat('', '');

    if (racine.protection) {
      etat('Protégé, téléchargement impossible', 'etat-bloque');
      elDuree.textContent = '';
      return;
    }
    if (variante.audioSeparee) {
      etat('Piste audio séparée : non prise en charge dans cette version.', 'etat-bloque');
      return;
    }

    let playlist;
    try {
      playlist = variante.unique ? racine : await lirePlaylist(variante.url, media.referer);
    } catch (err) {
      console.warn('[Épuisette]', err);
      if (moi === jeton) etat('Lecture de la playlist impossible.', 'etat-erreur');
      return;
    }
    if (moi !== jeton) return;
    if (playlist.type !== 'media') {
      etat('Structure de playlist non reconnue.', 'etat-erreur');
      return;
    }

    elDuree.textContent = EpuisetteHLS.formaterDuree(playlist.duree);
    const refus = EpuisetteHLS.raisonRefus(playlist);
    if (refus) {
      etat(refus, 'etat-bloque');
      return;
    }

    const estimation = EpuisetteHLS.estimerTaille(variante.debit, playlist.duree);
    if (estimation) elDuree.textContent += ` · ≈ ${formaterTaille(estimation)}`;

    btn.disabled = false;
    btn.onclick = () => ouvrirPageTelechargement(media, variante, playlist);
  };

  elSelect.addEventListener('change', verifier);
  await verifier();
}

/** Ouvre la page de téléchargement HLS dans un nouvel onglet. */
async function ouvrirPageTelechargement(media, variante, playlist) {
  const params = new URLSearchParams({
    url: variante.url,
    titre: (onglet && onglet.title) || nomLisible(media.url),
    referer: media.referer || media.pageUrl || '',
    qualite: variante.unique ? '' : EpuisetteHLS.libelleVariante(variante),
    debit: String(variante.debit || ''),
    codecs: variante.codecs || '',
    duree: String(playlist.duree || '')
  });
  await chrome.tabs.create({ url: `download.html?${params}` });
  window.close();
}

// ---------------------------------------------------------------------------
// Affichage
// ---------------------------------------------------------------------------

function afficher(items) {
  elListe.replaceChildren();

  if (items.length === 0) {
    elVide.hidden = false;
    elVider.hidden = true;
    elResume.textContent = 'Aucun média détecté sur cette page';
    return;
  }

  elVide.hidden = true;
  elVider.hidden = false;

  const nbFlux = items.filter((m) => kindDe(m) !== 'file').length;
  const nbVideo = items.filter((m) => kindDe(m) === 'file' && m.type === 'video').length;
  const nbAudio = items.length - nbFlux - nbVideo;
  const morceaux = [];
  if (nbFlux) morceaux.push(`${nbFlux} flux`);
  if (nbVideo) morceaux.push(`${nbVideo} vidéo${nbVideo > 1 ? 's' : ''}`);
  if (nbAudio) morceaux.push(`${nbAudio} audio${nbAudio > 1 ? 's' : ''}`);
  elResume.textContent = `${morceaux.join(' · ')} dans le filet`;

  // Flux d'abord, puis les plus gros fichiers : ce sont en général ceux qu'on cherche.
  const tries = [...items].sort((a, b) =>
    RANG[kindDe(a)] - RANG[kindDe(b)] || (b.taille || 0) - (a.taille || 0));
  const nbFichiers = tries.filter((m) => kindDe(m) === 'file').length;
  let numeroFichier = 0;

  for (const media of tries) {
    const kind = kindDe(media);
    const noeud = modele.content.firstElementChild.cloneNode(true);
    const nom = nomLisible(media.url);

    noeud.classList.add(kind === 'file' ? `media-${media.type}` : `media-${kind}`);
    noeud.querySelector('.media-pastille').textContent =
      kind === 'file' ? (media.type === 'video' ? '▶' : '♪') : '≋';

    const elNom = noeud.querySelector('.media-nom');
    elNom.textContent = nom;
    elNom.title = media.url;

    const elType = noeud.querySelector('.etiquette-type');
    const elFormat = noeud.querySelector('.etiquette-format');
    const elTaille = noeud.querySelector('.media-taille');
    const btnTelecharger = noeud.querySelector('[data-action="telecharger"]');
    const btnCopier = noeud.querySelector('[data-action="copier"]');

    btnCopier.setAttribute('aria-label', `Copier le lien de ${nom}`);
    btnCopier.addEventListener('click', () => copierLien(media.url));
    btnTelecharger.setAttribute('aria-label', `Télécharger ${nom}`);

    if (kind === 'file') {
      const numero = nbFichiers > 1 ? ++numeroFichier : 0;
      elType.textContent = media.type === 'video' ? 'Vidéo' : 'Audio';
      elFormat.textContent = media.format || '?';
      elTaille.textContent = formaterTaille(media.taille);
      if (!media.taille) elTaille.classList.add('inconnue');
      btnTelecharger.addEventListener('click', () => telechargerFichier(media, numero));
    } else if (kind === 'hls') {
      elType.textContent = 'Flux HLS';
      elFormat.hidden = true;
      preparerFluxHls(media, noeud).catch((err) => console.error('[Épuisette]', err));
    } else {
      elType.textContent = 'Flux DASH';
      elFormat.hidden = true;
      elTaille.textContent = '';
      btnTelecharger.remove();
      const elEtat = noeud.querySelector('.media-etat');
      elEtat.textContent = 'Flux DASH, non pris en charge pour l’instant.';
      elEtat.className = 'media-etat etat-bloque';
      elEtat.hidden = false;
    }

    elListe.appendChild(noeud);
  }
}

// ---------------------------------------------------------------------------
// Démarrage
// ---------------------------------------------------------------------------

async function init() {
  try {
    const [actif] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!actif) throw new Error('Aucun onglet actif');
    onglet = { id: actif.id, title: actif.title || '' };

    const reponse = await chrome.runtime.sendMessage({ type: 'getMedia', tabId: onglet.id });
    if (!reponse || !reponse.ok) throw new Error(reponse ? reponse.erreur : 'Pas de réponse');
    afficher(reponse.items || []);
  } catch (err) {
    console.error('[Épuisette]', err);
    elResume.textContent = 'Impossible de lire la liste';
    elVide.hidden = false;
  }
}

elVider.addEventListener('click', () => {
  viderListe().catch((err) => {
    console.error('[Épuisette]', err);
    afficherToast('Impossible de vider la liste.', true);
  });
});

init();
