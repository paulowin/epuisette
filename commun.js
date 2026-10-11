/*
 * Épuisette — fonctions partagées par le popup et la page de téléchargement.
 */

'use strict';

/** Longueur maximale d'un nom de fichier proposé (sans l'extension). */
const LONGUEUR_NOM_MAX = 100;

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

// ---------------------------------------------------------------------------
// Referer / Origin : règle de session declarativeNetRequest
// ---------------------------------------------------------------------------

/**
 * Les requêtes faites par une page d'extension partent sans le Referer de la
 * page d'origine. Certains serveurs le vérifient : on ajoute alors une règle
 * de session qui le remet, limitée aux domaines indiqués et à l'onglet qui
 * télécharge (ou aux requêtes hors onglet, cas du popup : tabId = -1).
 * La règle doit être retirée avec retirerRegleReferer() dès qu'elle ne sert plus.
 *
 * @returns l'identifiant de la règle créée
 */
async function poserRegleReferer({ referer, domaines, tabId }) {
  const origine = new URL(referer).origin;
  // Identifiant pseudo-aléatoire pour ne pas entrer en collision avec une
  // autre page de téléchargement ouverte en même temps.
  const id = 1 + Math.floor(Math.random() * 1e9);
  await chrome.declarativeNetRequest.updateSessionRules({
    addRules: [{
      id,
      priority: 1,
      action: {
        type: 'modifyHeaders',
        requestHeaders: [
          { header: 'referer', operation: 'set', value: referer },
          { header: 'origin', operation: 'set', value: origine }
        ]
      },
      condition: {
        requestDomains: [...new Set(domaines)],
        tabIds: [tabId],
        resourceTypes: ['xmlhttprequest', 'other']
      }
    }]
  });
  return id;
}

/** Retire une règle posée par poserRegleReferer (sans erreur si elle n'existe plus). */
async function retirerRegleReferer(id) {
  if (!id) return;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id] });
  } catch (err) {
    console.warn('[Épuisette] règle non retirée', err);
  }
}

/** Domaine (nom d'hôte) d'une URL, ou null. */
function domaineDe(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

/**
 * Onglet de la page courante, ou -1 (chrome.tabs.TAB_ID_NONE) pour le popup,
 * dont les requêtes ne sont rattachées à aucun onglet.
 */
async function ongletCourant() {
  const tab = await chrome.tabs.getCurrent();
  return tab ? tab.id : chrome.tabs.TAB_ID_NONE;
}

/**
 * Télécharge le texte d'une playlist. Si le serveur refuse (401/403) et
 * qu'un Referer est connu, réessaie une fois en posant temporairement la
 * règle Referer/Origin (retirée aussitôt après).
 */
async function lireTexteAvecReferer(url, { referer, signal } = {}) {
  const essayer = async () => fetch(url, { credentials: 'include', signal });
  let reponse = await essayer();
  if ((reponse.status === 401 || reponse.status === 403) && referer) {
    const id = await poserRegleReferer({ referer, domaines: [domaineDe(url)], tabId: await ongletCourant() });
    try {
      reponse = await essayer();
    } finally {
      await retirerRegleReferer(id);
    }
  }
  if (!reponse.ok) throw new Error(`le serveur a répondu ${reponse.status}`);
  return reponse.text();
}
