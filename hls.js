/*
 * Épuisette — module d'analyse des playlists HLS (.m3u8).
 *
 * Module sans dépendance, utilisable :
 *  - dans le service worker (importScripts('hls.js')) ;
 *  - dans les pages de l'extension (<script src="hls.js">) ;
 *  - dans Node.js pour les tests (require('./hls.js')).
 *
 * Il ne fait AUCUNE requête réseau : il analyse le texte d'une playlist
 * déjà téléchargée. Il signale les flux protégés (chiffrement, DRM) pour
 * que l'extension refuse de les récupérer ; il ne sait pas les déchiffrer
 * et n'essaie pas.
 */

(function (racine, fabrique) {
  'use strict';
  const module_ = fabrique();
  if (typeof module === 'object' && module.exports) module.exports = module_;
  else racine.EpuisetteHLS = module_;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /** Systèmes de DRM reconnus par leur KEYFORMAT (pour un message plus parlant). */
  const FORMATS_DRM = {
    'com.apple.streamingkeydelivery': 'FairPlay',
    'urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed': 'Widevine',
    'com.microsoft.playready': 'PlayReady',
    'urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95': 'PlayReady'
  };

  /** Balises propres à des systèmes de DRM, protégées même sans EXT-X-KEY. */
  const BALISES_DRM = ['#EXT-X-FAXS-CM', '#EXT-X-PLAYREADYHEADER', '#EXT-X-WIDEVINE'];

  /** Extension de segment → conteneur. */
  const CONTENEURS = {
    ts: 'ts', m4s: 'fmp4', mp4: 'fmp4', m4v: 'fmp4', m4a: 'fmp4', cmfv: 'fmp4', cmfa: 'fmp4',
    aac: 'aac', mp3: 'mp3'
  };

  /** Conteneur → extension et type MIME du fichier assemblé. */
  const SORTIES = {
    ts: { extension: 'ts', mime: 'video/mp2t' },
    fmp4: { extension: 'mp4', mime: 'video/mp4' },
    aac: { extension: 'aac', mime: 'audio/aac' },
    mp3: { extension: 'mp3', mime: 'audio/mpeg' }
  };

  // -------------------------------------------------------------------------
  // Utilitaires de lecture
  // -------------------------------------------------------------------------

  /**
   * Lit une liste d'attributs « CLE=valeur,CLE="valeur, avec virgule" ».
   * Renvoie un objet { CLE: 'valeur' } (guillemets retirés).
   */
  function lireAttributs(texte) {
    const attributs = {};
    const motif = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
    let m;
    while ((m = motif.exec(texte)) !== null) {
      let valeur = m[2].trim();
      if (valeur.startsWith('"') && valeur.endsWith('"')) valeur = valeur.slice(1, -1);
      attributs[m[1]] = valeur;
    }
    return attributs;
  }

  /** Résout une URL relative par rapport à l'URL de la playlist. */
  function resoudre(url, base) {
    return new URL(url, base).toString();
  }

  /**
   * Lit « longueur[@décalage] » (EXT-X-BYTERANGE ou attribut BYTERANGE).
   * Sans décalage, le morceau suit immédiatement le précédent du même fichier.
   */
  function lirePlage(texte, finPrecedente) {
    const m = /^(\d+)(?:@(\d+))?$/.exec(String(texte).trim());
    if (!m) return null;
    const longueur = Number(m[1]);
    const debut = m[2] !== undefined ? Number(m[2]) : (finPrecedente || 0);
    return { debut, longueur };
  }

  /** Extension (minuscules) du chemin d'une URL, ou ''. */
  function extensionDe(url) {
    try {
      const m = /\.([a-z0-9]{1,5})$/i.exec(new URL(url).pathname);
      return m ? m[1].toLowerCase() : '';
    } catch {
      return '';
    }
  }

  /** Décrit une clé de chiffrement (EXT-X-KEY / EXT-X-SESSION-KEY), ou null si METHOD=NONE. */
  function decrireCle(attributs) {
    const methode = (attributs.METHOD || 'NONE').toUpperCase();
    if (methode === 'NONE') return null;
    const format = (attributs.KEYFORMAT || '').toLowerCase();
    if (FORMATS_DRM[format]) return FORMATS_DRM[format];
    if ((attributs.URI || '').toLowerCase().startsWith('skd://')) return 'FairPlay';
    return methode; // AES-128, SAMPLE-AES, SAMPLE-AES-CTR…
  }

  // -------------------------------------------------------------------------
  // Analyse
  // -------------------------------------------------------------------------

  /**
   * Analyse le texte d'une playlist HLS.
   *
   * @param {string} texte  contenu de la playlist
   * @param {string} base   URL de la playlist (pour résoudre les URL relatives)
   * @returns playlist maître :
   *   { type: 'maitre', variantes, pistes, autresUrls, protection }
   * ou playlist média :
   *   { type: 'media', segments, duree, direct, conteneur, extension, mime,
   *     protection, init }
   * @throws si le texte n'est pas une playlist HLS.
   */
  function analyserPlaylist(texte, base) {
    const lignes = String(texte)
      .replace(/^﻿/, '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    if (!lignes.length || !lignes[0].startsWith('#EXTM3U')) {
      throw new Error('Ce fichier n’est pas une playlist HLS valide.');
    }

    const variantes = [];
    const pistes = [];       // #EXT-X-MEDIA (audio, sous-titres…)
    const autresUrls = [];   // playlists I-frame, utiles pour le dédoublonnage
    const segments = [];
    let protection = null;
    let finDeListe = false;
    let typePlaylist = null;
    let discontinuites = 0;  // ruptures de chronologie (publicités insérées, changement d'encodage…)

    let varianteEnAttente = null;
    let segmentEnAttente = null; // { duree }
    let plageEnAttente = null;
    let finPlage = 0;            // fin de la dernière plage, pour les BYTERANGE sans décalage
    let initCourant = null;      // dernier EXT-X-MAP rencontré
    let finPlageInit = 0;

    for (const ligne of lignes) {
      if (!ligne.startsWith('#')) {
        // Ligne d'URL : variante ou segment selon la balise qui précède.
        const url = resoudre(ligne, base);
        if (varianteEnAttente) {
          varianteEnAttente.url = url;
          variantes.push(varianteEnAttente);
          varianteEnAttente = null;
        } else if (segmentEnAttente) {
          const segment = { url, duree: segmentEnAttente.duree, plage: null, init: initCourant };
          if (plageEnAttente) {
            segment.plage = lirePlage(plageEnAttente, finPlage);
            if (segment.plage) finPlage = segment.plage.debut + segment.plage.longueur;
          }
          segments.push(segment);
          segmentEnAttente = null;
          plageEnAttente = null;
        }
        continue;
      }

      const deuxPoints = ligne.indexOf(':');
      const balise = (deuxPoints === -1 ? ligne : ligne.slice(0, deuxPoints)).toUpperCase();
      const valeur = deuxPoints === -1 ? '' : ligne.slice(deuxPoints + 1);

      switch (balise) {
        case '#EXT-X-STREAM-INF': {
          const a = lireAttributs(valeur);
          const resolution = /^(\d+)x(\d+)$/i.exec(a.RESOLUTION || '');
          varianteEnAttente = {
            url: null,
            debit: Number(a.BANDWIDTH) || 0,
            debitMoyen: Number(a['AVERAGE-BANDWIDTH']) || null,
            largeur: resolution ? Number(resolution[1]) : null,
            hauteur: resolution ? Number(resolution[2]) : null,
            codecs: a.CODECS || null,
            groupeAudio: a.AUDIO || null,
            audioSeparee: false
          };
          break;
        }
        case '#EXT-X-I-FRAME-STREAM-INF': {
          const a = lireAttributs(valeur);
          if (a.URI) autresUrls.push(resoudre(a.URI, base));
          break;
        }
        case '#EXT-X-MEDIA': {
          const a = lireAttributs(valeur);
          pistes.push({
            type: (a.TYPE || '').toUpperCase(),
            groupe: a['GROUP-ID'] || null,
            nom: a.NAME || null,
            langue: a.LANGUAGE || null,
            url: a.URI ? resoudre(a.URI, base) : null
          });
          if (a.URI) autresUrls.push(resoudre(a.URI, base));
          break;
        }
        case '#EXT-X-KEY':
        case '#EXT-X-SESSION-KEY': {
          const description = decrireCle(lireAttributs(valeur));
          if (description && !protection) protection = description;
          break;
        }
        case '#EXT-X-MAP': {
          const a = lireAttributs(valeur);
          if (a.URI) {
            initCourant = { url: resoudre(a.URI, base), plage: null };
            if (a.BYTERANGE) {
              initCourant.plage = lirePlage(a.BYTERANGE, finPlageInit);
              if (initCourant.plage) finPlageInit = initCourant.plage.debut + initCourant.plage.longueur;
            }
          }
          break;
        }
        case '#EXTINF':
          segmentEnAttente = { duree: parseFloat(valeur) || 0 };
          break;
        case '#EXT-X-BYTERANGE':
          plageEnAttente = valeur;
          break;
        case '#EXT-X-ENDLIST':
          finDeListe = true;
          break;
        case '#EXT-X-DISCONTINUITY':
          if (segments.length) discontinuites++;
          break;
        case '#EXT-X-PLAYLIST-TYPE':
          typePlaylist = valeur.trim().toUpperCase();
          break;
        default:
          if (BALISES_DRM.includes(balise) && !protection) protection = 'DRM';
      }
    }

    if (variantes.length) {
      // Une variante dépend d'une piste audio séparée si son groupe AUDIO
      // contient au moins une piste avec sa propre URL.
      for (const v of variantes) {
        if (v.groupeAudio) {
          v.audioSeparee = pistes.some((p) => p.type === 'AUDIO' && p.groupe === v.groupeAudio && p.url);
        }
      }
      return { type: 'maitre', variantes, pistes, autresUrls, protection };
    }

    // Playlist média : conteneur déduit du segment d'initialisation ou de l'extension.
    let conteneur = 'ts';
    if (segments.some((s) => s.init)) conteneur = 'fmp4';
    else if (segments.length) conteneur = CONTENEURS[extensionDe(segments[0].url)] || 'ts';

    const duree = segments.reduce((total, s) => total + s.duree, 0);
    return {
      type: 'media',
      segments,
      duree,
      direct: !finDeListe,
      typePlaylist,
      discontinuites,
      conteneur,
      extension: SORTIES[conteneur].extension,
      mime: SORTIES[conteneur].mime,
      protection,
      init: segments.length ? segments[0].init : null
    };
  }

  // -------------------------------------------------------------------------
  // Aides pour l'interface et le téléchargement
  // -------------------------------------------------------------------------

  /**
   * Indique pourquoi une playlist média ne peut pas être téléchargée,
   * ou renvoie null si elle peut l'être.
   */
  function raisonRefus(playlist) {
    if (playlist.protection) return 'Protégé, téléchargement impossible';
    if (playlist.type === 'media') {
      if (playlist.direct) return 'Direct, non pris en charge';
      if (!playlist.segments.length) return 'Playlist vide';
    }
    return null;
  }

  /** Variantes triées de la meilleure à la moins bonne (débit décroissant). */
  function trierVariantes(variantes) {
    return [...variantes].sort((a, b) => (b.hauteur || 0) - (a.hauteur || 0) || b.debit - a.debit);
  }

  /** Meilleure variante prise en charge (sans piste audio séparée), sinon la meilleure tout court. */
  function meilleureVariante(variantes) {
    const triees = trierVariantes(variantes);
    return triees.find((v) => !v.audioSeparee) || triees[0] || null;
  }

  /** Libellé d'une variante, par exemple « 1080p · 5,2 Mb/s ». */
  function libelleVariante(v) {
    const morceaux = [];
    if (v.hauteur) morceaux.push(`${v.hauteur}p`);
    if (v.debit) {
      morceaux.push(v.debit >= 1e6
        ? `${(v.debit / 1e6).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} Mb/s`
        : `${Math.round(v.debit / 1e3)} kb/s`);
    }
    return morceaux.join(' · ') || 'Qualité inconnue';
  }

  /** Durée lisible : « 42 s », « 3 min 05 s », « 1 h 02 min ». */
  function formaterDuree(secondes) {
    if (!Number.isFinite(secondes) || secondes <= 0) return 'durée inconnue';
    const s = Math.round(secondes);
    const h = Math.floor(s / 3600);
    const min = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    const deux = (n) => String(n).padStart(2, '0');
    if (h) return `${h} h ${deux(min)} min`;
    if (min) return `${min} min ${deux(sec)} s`;
    return `${sec} s`;
  }

  /**
   * Liste ordonnée des morceaux à télécharger pour une playlist média :
   * le segment d'initialisation (fMP4) est inséré avant le premier segment
   * qui l'utilise, et à nouveau chaque fois qu'il change.
   * Chaque morceau : { url, plage: { debut, longueur } | null, init: booléen }.
   */
  function planTelechargement(playlist) {
    const plan = [];
    let dernierInit = null;
    for (const s of playlist.segments) {
      if (s.init && (!dernierInit || s.init.url !== dernierInit.url ||
          JSON.stringify(s.init.plage) !== JSON.stringify(dernierInit.plage))) {
        plan.push({ url: s.init.url, plage: s.init.plage, init: true });
        dernierInit = s.init;
      }
      plan.push({ url: s.url, plage: s.plage, init: false });
    }
    return plan;
  }

  /** Taille estimée (octets) à partir du débit (bit/s) et de la durée (s). */
  function estimerTaille(debit, duree) {
    if (!debit || !duree) return null;
    return Math.round((debit / 8) * duree);
  }

  return {
    analyserPlaylist,
    raisonRefus,
    trierVariantes,
    meilleureVariante,
    libelleVariante,
    formaterDuree,
    planTelechargement,
    estimerTaille,
    lireAttributs
  };
});
