/*
 * Épuisette — page de téléchargement d'un flux HLS.
 *
 * Le service worker MV3 ne peut pas créer d'URL de Blob : l'assemblage du
 * fichier se fait donc ici, dans une page d'extension ouverte dans un onglet.
 *
 * Paramètres d'URL (fournis par le popup) :
 *   url      playlist à télécharger (variante choisie)
 *   titre    titre de la page, pour nommer le fichier
 *   referer  page d'origine, envoyée comme Referer si le serveur l'exige
 *   qualite  libellé de la qualité (affichage)
 *   debit    débit annoncé en bit/s (estimation de la taille)
 *   codecs   codecs annoncés par la playlist maître (ex. « avc1.640028,mp4a.40.2 »)
 *
 * Les flux MPEG-TS sont convertis en MP4 avec mux.js (vendor/mux.min.js,
 * inclus dans l'extension) quand c'est possible ; sinon le fichier reste en .ts.
 *
 * Dépend de commun.js, hls.js et vendor/mux.min.js.
 */

'use strict';

/** Nombre de segments téléchargés en parallèle. */
const PARALLELE = 5;

/** Nombre de nouvelles tentatives par segment après un échec. */
const NOUVELLES_TENTATIVES = 3;

/** Au-delà de cette taille, la mémoire du navigateur risque de saturer. */
const SEUIL_MEMOIRE = 2 * 1024 ** 3;

/** Fenêtre (ms) sur laquelle la vitesse est calculée. */
const FENETRE_VITESSE = 4000;

const params = new URLSearchParams(location.search);
const source = {
  url: params.get('url') || '',
  titre: params.get('titre') || '',
  referer: params.get('referer') || '',
  qualite: params.get('qualite') || '',
  debit: Number(params.get('debit')) || 0,
  codecs: params.get('codecs') || ''
};

const $ = (id) => document.getElementById(id);
const el = {
  carte: document.querySelector('.carte'),
  titre: $('titre'),
  details: $('details'),
  etape: $('etape'),
  barre: $('barre'),
  barreRemplie: $('barre-remplie'),
  segments: $('stat-segments'),
  recu: $('stat-recu'),
  vitesse: $('stat-vitesse'),
  alerte: $('alerte'),
  message: $('message'),
  continuer: $('continuer'),
  enregistrer: $('enregistrer'),
  annuler: $('annuler'),
  fermer: $('fermer')
};

/** État du téléchargement. */
const etat = {
  controleur: new AbortController(),
  annuleParUtilisateur: false,
  enCours: false,
  tabId: null,
  regleId: null,             // règle declarativeNetRequest active (Referer/Origin)
  domainesRegle: new Set(),  // domaines couverts par cette règle
  octetsRecus: 0,
  echantillons: [],          // [{ t, octets }] pour le calcul de la vitesse
  alerteMemoireAffichee: false,
  seuilMemoire: SEUIL_MEMOIRE, // abaissé quand une conversion MP4 est prévue
  blobUrl: null,
  nomFichier: null,
  noteFormat: null           // explication si le fichier reste en .ts
};

// ---------------------------------------------------------------------------
// Interface
// ---------------------------------------------------------------------------

function afficherEtape(texte) {
  el.etape.textContent = texte;
}

function afficherMessage(texte, erreur = false) {
  el.message.textContent = texte;
  el.message.classList.toggle('erreur', erreur);
  el.message.hidden = !texte;
}

function afficherAlerte(texte) {
  el.alerte.textContent = texte;
  el.alerte.hidden = !texte;
}

function majProgression(faits, total) {
  const pourcent = total ? Math.round((faits / total) * 100) : 0;
  el.barreRemplie.style.width = `${pourcent}%`;
  el.barre.setAttribute('aria-valuenow', String(pourcent));
  el.segments.textContent = `${faits} / ${total}`;
  el.recu.textContent = formaterTaille(etat.octetsRecus);
}

function majVitesse() {
  const maintenant = performance.now();
  etat.echantillons = etat.echantillons.filter((e) => maintenant - e.t <= FENETRE_VITESSE);
  const octets = etat.echantillons.reduce((somme, e) => somme + e.octets, 0);
  const duree = Math.max(1000, Math.min(FENETRE_VITESSE, maintenant - (etat.echantillons[0]?.t ?? maintenant)));
  el.vitesse.textContent = octets ? `${formaterTaille(octets / (duree / 1000))}/s` : '—';
}

/** Fin de parcours : boutons adaptés et (si erreur) style d'échec. */
function terminer({ succes }) {
  etat.enCours = false;
  el.annuler.hidden = true;
  el.continuer.hidden = true;
  el.fermer.hidden = false;
  el.carte.classList.toggle('termine', succes);
  el.carte.classList.toggle('echec', !succes);
  el.vitesse.textContent = '—';
}

function echouer(texte) {
  afficherEtape('Téléchargement impossible');
  afficherMessage(texte, true);
  terminer({ succes: false });
}

// ---------------------------------------------------------------------------
// Réseau : Referer, nouvelles tentatives
// ---------------------------------------------------------------------------

/** Attente interruptible par le bouton « Annuler ». */
function attendre(ms, signal) {
  return new Promise((resoudre, rejeter) => {
    const minuteur = setTimeout(resoudre, ms);
    signal.addEventListener('abort', () => {
      clearTimeout(minuteur);
      rejeter(signal.reason);
    }, { once: true });
  });
}

/**
 * S'assure que la règle Referer/Origin couvre ce domaine. Renvoie true si
 * la règle vient d'être (re)créée — il vaut alors la peine de réessayer.
 */
async function couvrirParReferer(url) {
  const domaine = domaineDe(url);
  if (!source.referer || !domaine || etat.domainesRegle.has(domaine)) return false;
  etat.domainesRegle.add(domaine);
  const ancienne = etat.regleId;
  etat.regleId = await poserRegleReferer({
    referer: source.referer,
    domaines: [...etat.domainesRegle],
    tabId: etat.tabId
  });
  await retirerRegleReferer(ancienne);
  return true;
}

/**
 * Télécharge une ressource (texte ou binaire), avec :
 *  - ajout du Referer/Origin si le serveur répond 401/403 ;
 *  - jusqu'à NOUVELLES_TENTATIVES nouvelles tentatives en cas d'échec ;
 *  - prise en charge des plages d'octets (EXT-X-BYTERANGE).
 */
async function recuperer(url, { plage = null, texte = false } = {}) {
  const { signal } = etat.controleur;
  const entetes = plage ? { Range: `bytes=${plage.debut}-${plage.debut + plage.longueur - 1}` } : undefined;
  let derniereErreur = null;

  for (let tentative = 0; tentative <= NOUVELLES_TENTATIVES; tentative++) {
    if (tentative > 0) await attendre(500 * 2 ** (tentative - 1), signal);
    try {
      let reponse = await fetch(url, { credentials: 'include', signal, headers: entetes });
      if ((reponse.status === 401 || reponse.status === 403) && await couvrirParReferer(url)) {
        reponse = await fetch(url, { credentials: 'include', signal, headers: entetes });
      }
      if (!reponse.ok) throw new Error(`le serveur a répondu ${reponse.status}`);
      if (texte) return await reponse.text();

      let donnees = await reponse.arrayBuffer();
      // Serveur qui ignore l'en-tête Range : on découpe nous-mêmes.
      if (plage && reponse.status === 200 && donnees.byteLength > plage.longueur) {
        donnees = donnees.slice(plage.debut, plage.debut + plage.longueur);
      }
      return donnees;
    } catch (err) {
      if (signal.aborted) throw err;
      derniereErreur = err;
    }
  }
  const raison = derniereErreur && derniereErreur.message === 'Failed to fetch'
    ? 'erreur réseau'
    : (derniereErreur ? derniereErreur.message : 'erreur inconnue');
  throw new Error(`${NOUVELLES_TENTATIVES + 1} essais infructueux (${raison})`);
}

// ---------------------------------------------------------------------------
// Étapes
// ---------------------------------------------------------------------------

/** Lit la playlist ; si c'est une playlist maître, choisit la meilleure variante. */
async function chargerPlaylistMedia() {
  let url = source.url;
  let playlist = EpuisetteHLS.analyserPlaylist(await recuperer(url, { texte: true }), url);

  if (playlist.type === 'maitre') {
    if (playlist.protection) return { playlist, url };
    const variante = EpuisetteHLS.meilleureVariante(playlist.variantes);
    if (!variante || variante.audioSeparee) {
      throw new Error('Ce flux utilise une piste audio séparée, non prise en charge dans cette version.');
    }
    url = variante.url;
    if (!source.debit) source.debit = variante.debit;
    if (!source.codecs) source.codecs = variante.codecs || '';
    if (!source.qualite) source.qualite = EpuisetteHLS.libelleVariante(variante);
    playlist = EpuisetteHLS.analyserPlaylist(await recuperer(url, { texte: true }), url);
    if (playlist.type !== 'media') throw new Error('Structure de playlist non reconnue.');
  }
  return { playlist, url };
}

/** Attend que l'utilisateur confirme (bouton « Continuer quand même ») ou annule. */
function attendreConfirmation() {
  return new Promise((resoudre, rejeter) => {
    el.continuer.hidden = false;
    el.continuer.focus();
    el.continuer.addEventListener('click', () => {
      el.continuer.hidden = true;
      resoudre();
    }, { once: true });
    etat.controleur.signal.addEventListener('abort', () => rejeter(etat.controleur.signal.reason), { once: true });
  });
}

/**
 * Télécharge tous les morceaux du plan, PARALLELE à la fois, et renvoie
 * leurs données dans l'ordre de la playlist.
 */
async function telechargerMorceaux(plan) {
  const morceaux = new Array(plan.length);
  let prochain = 0;
  let faits = 0;
  majProgression(0, plan.length);

  const ouvrier = async () => {
    while (prochain < plan.length) {
      const i = prochain++;
      let donnees;
      try {
        donnees = await recuperer(plan[i].url, { plage: plan[i].plage });
      } catch (err) {
        if (etat.controleur.signal.aborted) throw err;
        throw new Error(`Le segment ${i + 1} sur ${plan.length} n’a pas pu être téléchargé : ${err.message}.`);
      }
      morceaux[i] = donnees;
      faits++;
      etat.octetsRecus += donnees.byteLength;
      etat.echantillons.push({ t: performance.now(), octets: donnees.byteLength });
      majProgression(faits, plan.length);

      if (etat.octetsRecus > etat.seuilMemoire && !etat.alerteMemoireAffichee) {
        etat.alerteMemoireAffichee = true;
        afficherAlerte(`Plus de ${formaterTaille(etat.seuilMemoire)} reçus : la mémoire du navigateur peut saturer. ` +
          'Si l’onglet plante, choisissez une qualité plus basse.');
      }
    }
  };

  const minuteurVitesse = setInterval(majVitesse, 500);
  try {
    // Au premier échec, on arrête les autres requêtes.
    await Promise.all(Array.from({ length: Math.min(PARALLELE, plan.length) }, () =>
      ouvrier().catch((err) => {
        etat.controleur.abort(err);
        throw err;
      })));
  } finally {
    clearInterval(minuteurVitesse);
  }
  return morceaux;
}

/** Propose l'enregistrement du fichier assemblé (boîte « Enregistrer sous »). */
async function enregistrer() {
  el.enregistrer.hidden = true;
  try {
    const id = await chrome.downloads.download({
      url: etat.blobUrl,
      filename: etat.nomFichier,
      saveAs: true
    });
    afficherMessage('Enregistrement en cours…');

    const suivre = (delta) => {
      if (delta.id !== id || !delta.state) return;
      if (delta.state.current === 'complete') {
        chrome.downloads.onChanged.removeListener(suivre);
        liberer();
        afficherMessage(etat.noteFormat ? `Fichier enregistré. ${etat.noteFormat}` : 'Fichier enregistré.');
      } else if (delta.state.current === 'interrupted') {
        chrome.downloads.onChanged.removeListener(suivre);
        proposerNouvelEnregistrement();
      }
    };
    chrome.downloads.onChanged.addListener(suivre);
  } catch (err) {
    // Boîte « Enregistrer sous » fermée sans valider, par exemple.
    console.warn('[Épuisette]', err);
    proposerNouvelEnregistrement();
  }
}

function proposerNouvelEnregistrement() {
  afficherMessage('Le fichier n’a pas été enregistré. Il est toujours en mémoire : vous pouvez réessayer.');
  el.enregistrer.hidden = false;
}

/** Libère la mémoire occupée par le fichier assemblé. */
function liberer() {
  if (etat.blobUrl) {
    URL.revokeObjectURL(etat.blobUrl);
    etat.blobUrl = null;
  }
}

// ---------------------------------------------------------------------------
// Conversion MPEG-TS → MP4 (mux.js)
// ---------------------------------------------------------------------------

/**
 * Indique pourquoi un flux TS ne peut pas être converti en MP4, ou null.
 * mux.js ne sait remuxer que la vidéo H.264 et l'audio AAC.
 */
function raisonSansConversion(playlist) {
  if (playlist.conteneur !== 'ts') return 'pas un flux MPEG-TS';
  if (typeof muxjs === 'undefined') return 'module de conversion indisponible';
  if (playlist.discontinuites) return 'le flux contient des ruptures (publicités, changement d’encodage…)';
  const codecs = source.codecs.split(',').map((c) => c.trim()).filter(Boolean);
  const inconnus = codecs.filter((c) => !/^(avc1|avc3|mp4a\.40)/i.test(c));
  if (inconnus.length) return `codec non pris en charge par la conversion (${inconnus.join(', ')})`;
  return null;
}

/** Laisse respirer l'interface pendant un long traitement. */
const pause = () => new Promise((resoudre) => setTimeout(resoudre, 0));

/**
 * Convertit les segments MPEG-TS en un MP4 (fragmenté), sans réencodage :
 * seul l'« emballage » change, l'image et le son restent identiques.
 * Les segments d'entrée sont libérés au fur et à mesure pour limiter la
 * mémoire. Renvoie { morceaux, audioSeul }.
 */
async function convertirEnMp4(morceaux) {
  const transmuxer = new muxjs.mp4.Transmuxer({ remux: true });
  let init = null;
  let pistes = null;
  const fragments = [];

  transmuxer.on('trackinfo', (info) => { pistes = info; });
  transmuxer.on('data', (segment) => {
    if (!init && segment.initSegment && segment.initSegment.byteLength) init = segment.initSegment;
    if (segment.data && segment.data.byteLength) fragments.push(segment.data);
  });

  const total = morceaux.length;
  let octetsEntree = 0;
  for (let i = 0; i < total; i++) {
    if (etat.controleur.signal.aborted) throw etat.controleur.signal.reason;
    octetsEntree += morceaux[i].byteLength;
    // Un segment = un fragment MP4 : mux.js garde la continuité des horodatages.
    transmuxer.push(new Uint8Array(morceaux[i]));
    transmuxer.flush();
    morceaux[i] = null;
    if (i % 8 === 7 || i === total - 1) {
      majProgression(i + 1, total);
      await pause();
    }
  }
  if (transmuxer.dispose) transmuxer.dispose();

  const octetsSortie = fragments.reduce((somme, f) => somme + f.byteLength, 0);
  if (!init || !octetsSortie) throw new Error('aucune piste audio ou vidéo reconnue');
  // Garde-fou : un MP4 beaucoup plus petit que le TS signale une piste perdue.
  if (octetsSortie < octetsEntree * 0.6) throw new Error('une partie du flux n’a pas été reconnue');

  return { morceaux: [init, ...fragments], audioSeul: !!(pistes && !pistes.hasVideo && pistes.hasAudio) };
}

// ---------------------------------------------------------------------------
// Déroulement
// ---------------------------------------------------------------------------

async function demarrer() {
  el.titre.textContent = source.titre || nomLisible(source.url);
  document.title = `Épuisette — ${source.titre || 'téléchargement'}`;

  if (!source.url) {
    echouer('Aucun flux à télécharger : ouvrez cette page depuis le popup d’Épuisette.');
    return;
  }

  etat.enCours = true;
  etat.tabId = await ongletCourant();

  // 1. Playlist
  afficherEtape('Lecture de la playlist…');
  let playlist;
  try {
    ({ playlist } = await chargerPlaylistMedia());
  } catch (err) {
    if (etat.controleur.signal.aborted) throw err;
    throw new Error(`Lecture de la playlist impossible : ${err.message}`);
  }

  // Flux protégé ou en direct : on s'arrête là, sans rien récupérer d'autre.
  const refus = EpuisetteHLS.raisonRefus(playlist);
  if (refus) {
    echouer(playlist.protection
      ? `${refus} : ce flux est chiffré (${playlist.protection}). Épuisette ne contourne aucune protection.`
      : refus);
    return;
  }

  const plan = EpuisetteHLS.planTelechargement(playlist);
  const estimation = EpuisetteHLS.estimerTaille(source.debit, playlist.duree);
  const sansConversion = raisonSansConversion(playlist);
  let format = `.${playlist.extension}`;
  if (playlist.conteneur === 'fmp4') format = 'fMP4 → .mp4';
  else if (playlist.conteneur === 'ts' && !sansConversion) format = 'TS → .mp4';
  el.details.textContent = [
    source.qualite,
    EpuisetteHLS.formaterDuree(playlist.duree),
    format,
    estimation ? `≈ ${formaterTaille(estimation)}` : null
  ].filter(Boolean).join(' · ');
  const nomBase = nettoyerNomFichier(source.titre) || 'video';
  // La conversion garde temporairement le TS et le MP4 en mémoire : seuil divisé par deux.
  const conversionPrevue = playlist.conteneur === 'ts' && !sansConversion;
  if (conversionPrevue) etat.seuilMemoire = SEUIL_MEMOIRE / 2;

  // 2. Avertissement mémoire pour les très gros fichiers.
  if (estimation && estimation > etat.seuilMemoire) {
    etat.alerteMemoireAffichee = true;
    afficherEtape('En attente de confirmation');
    afficherAlerte(`Ce fichier pèsera environ ${formaterTaille(estimation)}. Au-delà de ` +
      `${formaterTaille(etat.seuilMemoire)}${conversionPrevue ? ' (la conversion en MP4 double temporairement la mémoire utilisée)' : ''}, ` +
      'la mémoire du navigateur peut saturer et l’onglet planter. ' +
      'Choisir une qualité plus basse dans le popup est plus sûr.');
    await attendreConfirmation();
  }

  // 3. Segments
  afficherEtape(`Téléchargement des segments (${PARALLELE} en parallèle)…`);
  let morceaux = await telechargerMorceaux(plan);
  await retirerRegleReferer(etat.regleId);
  etat.regleId = null;

  // 4. Conversion TS → MP4 quand c'est possible, sinon on garde le .ts.
  let extension = playlist.extension;
  let mime = playlist.mime;
  let noteFormat = null;
  if (playlist.conteneur === 'ts') {
    if (sansConversion) {
      noteFormat = `Fichier gardé en .ts : ${sansConversion}. VLC le lit directement.`;
    } else {
      afficherEtape('Conversion en MP4…');
      // On garde une copie des références : en cas d'échec, on revient au .ts.
      const originaux = morceaux.slice();
      try {
        const resultat = await convertirEnMp4(morceaux);
        // mux.js produit un MP4 fragmenté (fait pour le streaming) que beaucoup
        // de lecteurs refusent : on le réécrit en MP4 classique.
        morceaux = EpuisetteMP4.defragmenter(resultat.morceaux).parties;
        extension = resultat.audioSeul ? 'm4a' : 'mp4';
        mime = resultat.audioSeul ? 'audio/mp4' : 'video/mp4';
      } catch (err) {
        if (etat.controleur.signal.aborted) throw err;
        console.warn('[Épuisette] conversion impossible', err);
        morceaux = originaux;
        noteFormat = `Conversion en MP4 impossible (${err.message}) : fichier gardé en .ts, lisible avec VLC.`;
      }
    }
  } else if (playlist.conteneur === 'fmp4') {
    // Flux déjà en fMP4 : même réécriture en MP4 classique. En cas d'échec,
    // on garde la simple concaténation (lisible avec VLC).
    afficherEtape('Finalisation du MP4…');
    try {
      morceaux = EpuisetteMP4.defragmenter(morceaux).parties;
    } catch (err) {
      console.warn('[Épuisette] défragmentation impossible', err);
      noteFormat = `MP4 laissé au format « fragmenté » (${err.message}) : s’il ne se lit pas, essayez VLC.`;
    }
  }
  etat.nomFichier = `${nomBase}.${extension}`;
  etat.noteFormat = noteFormat;

  // 5. Assemblage : concaténation dans l'ordre (init fMP4 déjà en tête du plan).
  afficherEtape('Assemblage du fichier…');
  const blob = new Blob(morceaux, { type: mime });
  morceaux = null; // les données vivent désormais dans le Blob
  etat.blobUrl = URL.createObjectURL(blob);
  if (noteFormat) afficherMessage(noteFormat);

  afficherEtape('Téléchargement terminé');
  majProgression(plan.length, plan.length);
  terminer({ succes: true });
  await enregistrer();
}

el.annuler.addEventListener('click', () => {
  etat.annuleParUtilisateur = true;
  etat.controleur.abort(new DOMException('Annulé', 'AbortError'));
});

el.enregistrer.addEventListener('click', () => enregistrer());

el.fermer.addEventListener('click', () => window.close());

// Évite de perdre un téléchargement en cours en fermant l'onglet par mégarde.
window.addEventListener('beforeunload', (e) => {
  if (etat.enCours) e.preventDefault();
});

// Fermeture de l'onglet : on retire la règle Referer et on libère la mémoire.
window.addEventListener('pagehide', () => {
  retirerRegleReferer(etat.regleId);
  liberer();
});

demarrer()
  .catch((err) => {
    if (etat.annuleParUtilisateur) {
      afficherEtape('Téléchargement annulé');
      afficherMessage('Aucun fichier n’a été enregistré.');
      terminer({ succes: false });
    } else {
      console.error('[Épuisette]', err);
      echouer(err && err.message ? err.message : String(err));
    }
  })
  .finally(() => {
    retirerRegleReferer(etat.regleId);
    etat.regleId = null;
  });
