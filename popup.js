/*
 * Épuisette — popup.
 *
 * Demande au service worker la liste des médias de l'onglet actif,
 * l'affiche, et propose de les télécharger ou d'en copier le lien.
 */

'use strict';

/** Longueur maximale du nom de fichier proposé (sans l'extension). */
const LONGUEUR_NOM_MAX = 100;

const elListe = document.getElementById('liste');
const elVide = document.getElementById('vide');
const elResume = document.getElementById('resume');
const elVider = document.getElementById('vider');
const elToast = document.getElementById('toast');
const modele = document.getElementById('modele-media');

/** Onglet actif (id + titre), renseigné au démarrage. */
let onglet = null;

// ---------------------------------------------------------------------------
// Mise en forme
// ---------------------------------------------------------------------------

/** Taille lisible en Ko / Mo / Go (unités françaises, base 1024). */
function formaterTaille(octets) {
  if (typeof octets !== 'number' || !Number.isFinite(octets) || octets <= 0) {
    return 'taille inconnue';
  }
  const unites = ['octets', 'Ko', 'Mo', 'Go', 'To'];
  let valeur = octets;
  let i = 0;
  while (valeur >= 1024 && i < unites.length - 1) {
    valeur /= 1024;
    i++;
  }
  const chiffres = i === 0 ? 0 : (valeur < 10 ? 1 : 0);
  return `${valeur.toLocaleString('fr-FR', { maximumFractionDigits: chiffres })} ${unites[i]}`;
}

/** Nom de fichier lisible tiré de l'URL (dernier segment décodé, ou nom d'hôte). */
function nomLisible(url) {
  try {
    const u = new URL(url);
    const segments = u.pathname.split('/').filter(Boolean);
    let nom = segments.length ? segments[segments.length - 1] : '';
    try {
      nom = decodeURIComponent(nom);
    } catch {
      // Encodage invalide : on garde le segment brut.
    }
    return nom || u.hostname;
  } catch {
    return url;
  }
}

/**
 * Nettoie un texte pour en faire un nom de fichier valide :
 * retire \ / : * ? " < > | et les caractères de contrôle,
 * compacte les espaces et limite la longueur.
 */
function nettoyerNomFichier(texte) {
  let nom = String(texte || '')
    .replace(/[\\/:*?"<>|]/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  // Les points ou espaces en début/fin posent problème sous Windows.
  nom = nom.replace(/^[.\s]+|[.\s]+$/g, '');
  if (nom.length > LONGUEUR_NOM_MAX) {
    nom = nom.slice(0, LONGUEUR_NOM_MAX).replace(/[.\s]+$/, '');
  }
  return nom;
}

/** Nom de fichier final : titre de l'onglet (ou nom tiré de l'URL) + extension. */
function nomTelechargement(media, index, total) {
  let base = nettoyerNomFichier(onglet && onglet.title);
  if (!base) base = nettoyerNomFichier(nomLisible(media.url).replace(/\.[a-z0-9]{1,5}$/i, ''));
  if (!base) base = 'media';
  // Plusieurs médias sur la même page : on les numérote pour les distinguer.
  if (total > 1) base += ` (${index + 1})`;
  return `${base}.${media.extension || 'bin'}`;
}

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
// Actions
// ---------------------------------------------------------------------------

async function telecharger(media, index, total) {
  try {
    await chrome.downloads.download({
      url: media.url,
      filename: nomTelechargement(media, index, total),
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
// Affichage
// ---------------------------------------------------------------------------

function afficher(items) {
  elListe.replaceChildren();

  const nbVideo = items.filter((m) => m.type === 'video').length;
  const nbAudio = items.length - nbVideo;

  if (items.length === 0) {
    elVide.hidden = false;
    elVider.hidden = true;
    elResume.textContent = 'Aucun média détecté sur cette page';
    return;
  }

  elVide.hidden = true;
  elVider.hidden = false;
  const morceaux = [];
  if (nbVideo) morceaux.push(`${nbVideo} vidéo${nbVideo > 1 ? 's' : ''}`);
  if (nbAudio) morceaux.push(`${nbAudio} audio${nbAudio > 1 ? 's' : ''}`);
  elResume.textContent = `${morceaux.join(' · ')} dans le filet`;

  // Les plus gros fichiers d'abord : ce sont en général ceux qu'on cherche.
  const tries = [...items].sort((a, b) => (b.taille || 0) - (a.taille || 0));

  tries.forEach((media, index) => {
    const noeud = modele.content.firstElementChild.cloneNode(true);
    const nom = nomLisible(media.url);

    noeud.classList.add(`media-${media.type}`);
    noeud.querySelector('.media-pastille').textContent = media.type === 'video' ? '▶' : '♪';

    const elNom = noeud.querySelector('.media-nom');
    elNom.textContent = nom;
    elNom.title = media.url;

    noeud.querySelector('.etiquette-type').textContent = media.type === 'video' ? 'Vidéo' : 'Audio';
    noeud.querySelector('.etiquette-format').textContent = media.format || '?';

    const elTaille = noeud.querySelector('.media-taille');
    elTaille.textContent = formaterTaille(media.taille);
    if (!media.taille) elTaille.classList.add('inconnue');

    const btnTelecharger = noeud.querySelector('[data-action="telecharger"]');
    btnTelecharger.setAttribute('aria-label', `Télécharger ${nom}`);
    btnTelecharger.addEventListener('click', () => telecharger(media, index, tries.length));

    const btnCopier = noeud.querySelector('[data-action="copier"]');
    btnCopier.setAttribute('aria-label', `Copier le lien de ${nom}`);
    btnCopier.addEventListener('click', () => copierLien(media.url));

    elListe.appendChild(noeud);
  });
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
