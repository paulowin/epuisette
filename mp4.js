/*
 * Épuisette — défragmentation MP4.
 *
 * mux.js (conversion TS → MP4) et les flux HLS en fMP4 produisent un MP4
 * « fragmenté » : un en-tête presque vide (durée inconnue, tables
 * d'échantillons vides) suivi de fragments moof + mdat. C'est fait pour le
 * streaming, et beaucoup de lecteurs (lecteur Windows, QuickTime, téléphones,
 * logiciels de montage) refusent ou lisent mal ce genre de fichier.
 *
 * Ce module le transforme en MP4 classique :
 *   ftyp + moov (vraie durée, tables complètes) + mdat (les mêmes données).
 * Aucune image ni aucun son n'est réencodé : les échantillons sont
 * simplement réindexés. Les données ne sont pas recopiées : le résultat est
 * une liste de vues (Uint8Array) sur les morceaux d'origine, prête pour un Blob.
 *
 * Module sans dépendance, utilisable dans une page (EpuisetteMP4) ou dans
 * Node.js (require('./mp4.js')).
 */

(function (racine, fabrique) {
  'use strict';
  const module_ = fabrique();
  if (typeof module === 'object' && module.exports) module.exports = module_;
  else racine.EpuisetteMP4 = module_;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /** Boîtes qui ne contiennent que d'autres boîtes. */
  const CONTENEURS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'mvex', 'moof', 'traf', 'dinf']);

  /** Échelle de temps du film (millisecondes). */
  const ECHELLE_FILM = 1000;

  const MAX_U32 = 0xffffffff;

  /** Date actuelle au format MP4 (secondes depuis le 1er janvier 1904). */
  const maintenantMp4 = () => Math.floor(Date.now() / 1000) + 2082844800;

  // -------------------------------------------------------------------------
  // Lecture des boîtes
  // -------------------------------------------------------------------------

  /** Vue DataView sur un Uint8Array (en respectant son décalage). */
  const vueDe = (u) => new DataView(u.buffer, u.byteOffset, u.byteLength);

  const lire64 = (vue, pos) => vue.getUint32(pos) * 2 ** 32 + vue.getUint32(pos + 4);

  const typeDe = (u, pos) => String.fromCharCode(u[pos], u[pos + 1], u[pos + 2], u[pos + 3]);

  /**
   * Liste les boîtes entre debut et fin :
   * [{ type, debut, fin, contenu }] où contenu est le début de la charge utile.
   */
  function boites(u, debut, fin) {
    const vue = vueDe(u);
    const liste = [];
    let pos = debut;
    while (pos + 8 <= fin) {
      let taille = vue.getUint32(pos);
      const type = typeDe(u, pos + 4);
      let entete = 8;
      if (taille === 1) {
        taille = lire64(vue, pos + 8);
        entete = 16;
      } else if (taille === 0) {
        taille = fin - pos;
      }
      if (taille < entete || pos + taille > fin) throw new Error(`boîte « ${type} » tronquée`);
      liste.push({ type, debut: pos, fin: pos + taille, contenu: pos + entete });
      pos += taille;
    }
    return liste;
  }

  /** Premier enfant d'un type donné (ou null). */
  function enfant(u, parent, type) {
    return boites(u, parent.contenu, parent.fin).find((b) => b.type === type) || null;
  }

  /** Chemin d'enfants : chemin(u, trak, 'mdia', 'minf', 'stbl'). */
  function chemin(u, parent, ...types) {
    let courant = parent;
    for (const type of types) {
      courant = courant && enfant(u, courant, type);
    }
    return courant;
  }

  /** Copie brute d'une boîte (en-tête compris). */
  const copie = (u, b) => u.slice(b.debut, b.fin);

  // -------------------------------------------------------------------------
  // Écriture des boîtes
  // -------------------------------------------------------------------------

  /** Concatène des Uint8Array. */
  function concat(morceaux) {
    const total = morceaux.reduce((s, m) => s + m.byteLength, 0);
    const sortie = new Uint8Array(total);
    let pos = 0;
    for (const m of morceaux) {
      sortie.set(m, pos);
      pos += m.byteLength;
    }
    return sortie;
  }

  /** Boîte simple : taille + type + contenus. */
  function boite(type, ...contenus) {
    const corps = concat(contenus);
    const sortie = new Uint8Array(8 + corps.byteLength);
    const vue = vueDe(sortie);
    vue.setUint32(0, sortie.byteLength);
    for (let i = 0; i < 4; i++) sortie[4 + i] = type.charCodeAt(i);
    sortie.set(corps, 8);
    return sortie;
  }

  /** Charge utile construite avec un DataView : ecrire(vue) remplit `taille` octets. */
  function octets(taille, ecrire) {
    const u = new Uint8Array(taille);
    ecrire(vueDe(u));
    return u;
  }

  /** Boîte « pleine » (version + drapeaux). */
  function boitePleine(type, version, drapeaux, ...contenus) {
    return boite(type, octets(4, (v) => v.setUint32(0, (version << 24) | drapeaux)), ...contenus);
  }

  /** Table d'entiers 32 bits précédée de son nombre d'entrées (lignes de `colonnes` valeurs). */
  function table(lignes, colonnes, signee = false) {
    return octets(4 + lignes.length * colonnes * 4, (v) => {
      v.setUint32(0, lignes.length);
      let pos = 4;
      for (const ligne of lignes) {
        for (let c = 0; c < colonnes; c++) {
          const valeur = colonnes === 1 ? ligne : ligne[c];
          if (signee) v.setInt32(pos, valeur);
          else v.setUint32(pos, valeur);
          pos += 4;
        }
      }
    });
  }

  /** Regroupe les valeurs successives identiques : [[nombre, valeur], …]. */
  function plages(valeurs) {
    const sortie = [];
    for (const valeur of valeurs) {
      const dernier = sortie[sortie.length - 1];
      if (dernier && dernier[1] === valeur) dernier[0]++;
      else sortie.push([1, valeur]);
    }
    return sortie;
  }

  // -------------------------------------------------------------------------
  // Analyse de l'en-tête (moov d'initialisation)
  // -------------------------------------------------------------------------

  function lireInit(u, moov) {
    const pistes = new Map();
    const mvhd = enfant(u, moov, 'mvhd');
    const echelleFilm = mvhd ? vueDe(u).getUint32(mvhd.contenu + (u[mvhd.contenu] === 1 ? 20 : 12)) || 1000 : 1000;
    const defauts = new Map(); // trex : valeurs par défaut des fragments

    const mvex = enfant(u, moov, 'mvex');
    if (mvex) {
      for (const trex of boites(u, mvex.contenu, mvex.fin).filter((b) => b.type === 'trex')) {
        const v = vueDe(u);
        const p = trex.contenu;
        defauts.set(v.getUint32(p + 4), {
          duree: v.getUint32(p + 12),
          taille: v.getUint32(p + 16),
          drapeaux: v.getUint32(p + 20)
        });
      }
    }

    for (const trak of boites(u, moov.contenu, moov.fin).filter((b) => b.type === 'trak')) {
      const v = vueDe(u);
      const tkhd = enfant(u, trak, 'tkhd');
      const mdhd = chemin(u, trak, 'mdia', 'mdhd');
      const hdlr = chemin(u, trak, 'mdia', 'hdlr');
      const minf = chemin(u, trak, 'mdia', 'minf');
      const stsd = chemin(u, trak, 'mdia', 'minf', 'stbl', 'stsd');
      if (!tkhd || !mdhd || !hdlr || !minf || !stsd) throw new Error('en-tête de piste incomplet');

      const versionTkhd = u[tkhd.contenu];
      const id = v.getUint32(tkhd.contenu + (versionTkhd === 1 ? 20 : 12));
      const versionMdhd = u[mdhd.contenu];
      const echelle = v.getUint32(mdhd.contenu + (versionMdhd === 1 ? 20 : 12));
      const gestionnaire = typeDe(u, hdlr.contenu + 8);

      // Liste d'édition d'origine éventuelle : son point de départ sert à
      // retrouver le calage d'origine entre les pistes (voir calerPistes).
      // On retient le blanc initial (entrées « vides ») et le point de départ
      // dans le média de la première entrée normale.
      let debutMedia = 0;
      let blancOrigine = 0;
      const elst = chemin(u, trak, 'edts', 'elst');
      if (elst) {
        const version = u[elst.contenu];
        const nb = v.getUint32(elst.contenu + 4);
        let pos = elst.contenu + 8;
        for (let i = 0; i < nb; i++) {
          const duree = version === 1 ? lire64(v, pos) : v.getUint32(pos);
          const temps = version === 1
            ? Number(v.getBigInt64(pos + 8))
            : v.getInt32(pos + 4);
          if (temps >= 0) {
            debutMedia = temps;
            break;
          }
          blancOrigine += duree / echelleFilm;
          pos += version === 1 ? 20 : 12;
        }
      }

      const enTeteMedia = boites(u, minf.contenu, minf.fin)
        .find((b) => ['vmhd', 'smhd', 'sthd', 'nmhd', 'hmhd'].includes(b.type));

      pistes.set(id, {
        id,
        echelle,
        gestionnaire,
        debutMedia,
        blancOrigine,
        defauts: defauts.get(id) || { duree: 0, taille: 0, drapeaux: 0 },
        boitesCopiees: {
          tkhd: copie(u, tkhd),
          mdhd: copie(u, mdhd),
          hdlr: copie(u, hdlr),
          enTeteMedia: enTeteMedia ? copie(u, enTeteMedia) : null,
          dinf: enfant(u, minf, 'dinf') ? copie(u, enfant(u, minf, 'dinf')) : null,
          stsd: copie(u, stsd)
        },
        // Échantillons rassemblés depuis les fragments
        tailles: [],
        durees: [],
        decalages: [],     // décalages de composition (images B)
        synchro: [],       // indices (base 1) des images clés
        morceaux: [],      // [{ partie, debut, longueur, nombre }]
        dtsSuivant: null,
        dtsDebutFragment: null, // horodatage du début du dernier fragment
        dtsInitial: null
      });
    }
    return pistes;
  }

  // -------------------------------------------------------------------------
  // Analyse des fragments (moof)
  // -------------------------------------------------------------------------

  /**
   * Retire les derniers échantillons d'une piste dont l'horodatage de
   * décodage est ≥ t (ils sont répétés au début du fragment suivant).
   */
  function retirerFin(piste, t, ordreMorceaux) {
    while (piste.durees.length && piste.dtsSuivant - piste.durees[piste.durees.length - 1] >= t) {
      const morceau = piste.morceaux[piste.morceaux.length - 1];
      const taille = piste.tailles.pop();
      piste.dtsSuivant -= piste.durees.pop();
      piste.decalages.pop();
      if (piste.synchro[piste.synchro.length - 1] > piste.tailles.length) piste.synchro.pop();
      morceau.longueur -= taille;
      morceau.nombre -= 1;
      if (!morceau.nombre) {
        piste.morceaux.pop();
        ordreMorceaux.splice(ordreMorceaux.lastIndexOf(morceau), 1);
      }
    }
  }

  function lireFragment(u, moof, pistes, ordreMorceaux) {
    const v = vueDe(u);
    let finDonneesPrecedentes = null;

    for (const traf of boites(u, moof.contenu, moof.fin).filter((b) => b.type === 'traf')) {
      const tfhd = enfant(u, traf, 'tfhd');
      if (!tfhd) throw new Error('fragment sans tfhd');
      const drapeauxTfhd = v.getUint32(tfhd.contenu) & 0xffffff;
      const piste = pistes.get(v.getUint32(tfhd.contenu + 4));
      if (!piste) throw new Error('fragment d’une piste inconnue');

      // Valeurs par défaut du fragment (tfhd), sinon de l'en-tête (trex).
      let pos = tfhd.contenu + 8;
      let base = null;
      const defauts = { ...piste.defauts };
      if (drapeauxTfhd & 0x1) { base = lire64(v, pos); pos += 8; }
      if (drapeauxTfhd & 0x2) pos += 4; // index de description d'échantillon
      if (drapeauxTfhd & 0x8) { defauts.duree = v.getUint32(pos); pos += 4; }
      if (drapeauxTfhd & 0x10) { defauts.taille = v.getUint32(pos); pos += 4; }
      if (drapeauxTfhd & 0x20) { defauts.drapeaux = v.getUint32(pos); pos += 4; }
      if (base === null) {
        base = (drapeauxTfhd & 0x20000) || finDonneesPrecedentes === null ? moof.debut : finDonneesPrecedentes;
      }

      // Horodatage de décodage du fragment (tfdt).
      const tfdt = enfant(u, traf, 'tfdt');
      if (tfdt) {
        const t = u[tfdt.contenu] === 1 ? lire64(v, tfdt.contenu + 4) : v.getUint32(tfdt.contenu + 4);
        if (piste.dtsInitial === null) piste.dtsInitial = t;
        // Chevauchement : certains sites découpent leurs segments HLS de façon
        // qu'ils se recouvrent (le début d'un segment répète la fin du
        // précédent). Garder les deux copies allongerait la vidéo et
        // décalerait le son de plus en plus : on retire donc la fin du
        // fragment précédent. Le nouveau fragment commence par une image clé,
        // et couper en ordre de décodage ne casse aucune référence.
        if (piste.dtsSuivant !== null && t < piste.dtsSuivant &&
            piste.dtsDebutFragment !== null && t >= piste.dtsDebutFragment) {
          retirerFin(piste, t, ordreMorceaux);
        }
        // Trou (ou recul inexpliqué, par exemple une remise à zéro des
        // horodatages) : on corrige la durée du dernier échantillon pour
        // garder la chronologie exacte.
        if (piste.dtsSuivant !== null && t !== piste.dtsSuivant && piste.durees.length) {
          const corrigee = piste.durees[piste.durees.length - 1] + (t - piste.dtsSuivant);
          if (corrigee > 0) piste.durees[piste.durees.length - 1] = corrigee;
        }
        piste.dtsSuivant = t;
        piste.dtsDebutFragment = t;
      } else if (piste.dtsInitial === null) {
        piste.dtsInitial = 0;
        piste.dtsSuivant = 0;
      }

      let finRunPrecedent = base;
      for (const trun of boites(u, traf.contenu, traf.fin).filter((b) => b.type === 'trun')) {
        const version = u[trun.contenu];
        const drapeaux = v.getUint32(trun.contenu) & 0xffffff;
        const nombre = v.getUint32(trun.contenu + 4);
        let p = trun.contenu + 8;
        let debutDonnees = finRunPrecedent;
        if (drapeaux & 0x1) { debutDonnees = base + v.getInt32(p); p += 4; }
        let drapeauxPremier = null;
        if (drapeaux & 0x4) { drapeauxPremier = v.getUint32(p); p += 4; }

        let longueur = 0;
        for (let i = 0; i < nombre; i++) {
          let duree = defauts.duree;
          let taille = defauts.taille;
          let drapeauxEch = i === 0 && drapeauxPremier !== null ? drapeauxPremier : defauts.drapeaux;
          let decalage = 0;
          if (drapeaux & 0x100) { duree = v.getUint32(p); p += 4; }
          if (drapeaux & 0x200) { taille = v.getUint32(p); p += 4; }
          if (drapeaux & 0x400) {
            drapeauxEch = v.getUint32(p);
            if (i === 0 && drapeauxPremier !== null) drapeauxEch = drapeauxPremier;
            p += 4;
          }
          if (drapeaux & 0x800) { decalage = version === 1 ? v.getInt32(p) : v.getUint32(p); p += 4; }

          piste.tailles.push(taille);
          piste.durees.push(duree);
          piste.decalages.push(decalage);
          // Bit « sample_is_non_sync_sample » à 0 → image clé.
          if (!((drapeauxEch >> 16) & 1)) piste.synchro.push(piste.tailles.length);
          piste.dtsSuivant += duree;
          longueur += taille;
        }

        if (debutDonnees < 0 || debutDonnees + longueur > u.byteLength) {
          throw new Error('données d’échantillons hors du fichier');
        }
        if (nombre) {
          const morceau = { piste, partie: u, debut: debutDonnees, longueur, nombre };
          piste.morceaux.push(morceau);
          ordreMorceaux.push(morceau);
        }
        finRunPrecedent = debutDonnees + longueur;
      }
      finDonneesPrecedentes = finRunPrecedent;
    }
  }

  // -------------------------------------------------------------------------
  // Construction du MP4 classique
  // -------------------------------------------------------------------------

  /** Remplace la durée d'une boîte tkhd ou mdhd copiée (versions 0 et 1). */
  function avecDuree(copieBoite, type, duree) {
    const u = copieBoite.slice();
    const v = vueDe(u);
    const version = u[8];
    let pos;
    if (type === 'tkhd') pos = version === 1 ? 8 + 28 : 8 + 20;
    else pos = version === 1 ? 8 + 24 : 8 + 16; // mdhd
    if (version === 1) {
      v.setUint32(pos, Math.floor(duree / 2 ** 32));
      v.setUint32(pos + 4, duree >>> 0);
    } else {
      v.setUint32(pos, Math.min(duree, MAX_U32));
    }
    if (type === 'tkhd') v.setUint32(8, v.getUint32(8) | 0x3); // piste activée et utilisée
    // Dates de création et de modification : celles du jour (mux.js écrit
    // des valeurs factices, proches de 1904).
    const date = maintenantMp4();
    for (const p of version === 1 ? [12, 20] : [12, 16]) {
      if (version === 1) {
        v.setUint32(p, 0);
        v.setUint32(p + 4, date);
      } else {
        v.setUint32(p, date);
      }
    }
    return u;
  }

  function construireStbl(piste, offsets, co64) {
    const enfants = [piste.boitesCopiees.stsd];

    // stts : durées de décodage
    enfants.push(boitePleine('stts', 0, 0, table(plages(piste.durees), 2)));

    // ctts : décalages de composition (images B), seulement s'il y en a
    if (piste.decalages.some((d) => d !== 0)) {
      const signe = piste.decalages.some((d) => d < 0);
      enfants.push(boitePleine('ctts', signe ? 1 : 0, 0, table(plages(piste.decalages), 2, signe)));
    }

    // stss : images clés (inutile si tous les échantillons en sont, cas de l'audio)
    if (piste.gestionnaire === 'vide' && piste.synchro.length < piste.tailles.length) {
      enfants.push(boitePleine('stss', 0, 0, table(piste.synchro, 1)));
    }

    // stsc : nombre d'échantillons par morceau (une entrée à chaque changement)
    const stsc = [];
    piste.morceaux.forEach((m, i) => {
      const dernier = stsc[stsc.length - 1];
      if (!dernier || dernier[1] !== m.nombre) stsc.push([i + 1, m.nombre, 1]);
    });
    enfants.push(boitePleine('stsc', 0, 0, table(stsc, 3)));

    // stsz : taille de chaque échantillon
    enfants.push(boitePleine('stsz', 0, 0, octets(4, (v) => v.setUint32(0, 0)), table(piste.tailles, 1)));

    // stco / co64 : position de chaque morceau dans le fichier
    if (co64) {
      enfants.push(boitePleine('co64', 0, 0, octets(4 + offsets.length * 8, (v) => {
        v.setUint32(0, offsets.length);
        offsets.forEach((o, i) => {
          v.setUint32(4 + i * 8, Math.floor(o / 2 ** 32));
          v.setUint32(8 + i * 8, o >>> 0);
        });
      })));
    } else {
      enfants.push(boitePleine('stco', 0, 0, table(offsets, 1)));
    }
    return boite('stbl', ...enfants);
  }

  /**
   * Calage des pistes dans le temps. Pour chaque piste :
   *  - debutAffiche / finAffiche : premier et dernier instants affichés, en
   *    temps média (avec les images B, l'affichage suit le décodage) ;
   *  - depart : instant (s) où ce premier échantillon s'affichait dans le
   *    fichier fragmenté d'origine.
   * La liste d'édition saute le délai de composition puis décale chaque
   * piste du même écart qu'à l'origine : la synchronisation est conservée.
   */
  function calerPistes(pistes) {
    for (const piste of pistes) {
      let dts = 0;
      let premier = Infinity;
      let dernier = 0;
      for (let i = 0; i < piste.durees.length; i++) {
        premier = Math.min(premier, dts + piste.decalages[i]);
        dernier = Math.max(dernier, dts + piste.decalages[i] + piste.durees[i]);
        dts += piste.durees[i];
      }
      piste.debutAffiche = Math.max(0, premier);
      piste.finAffiche = Math.max(dernier, piste.debutAffiche);
      piste.depart = piste.blancOrigine +
        ((piste.dtsInitial || 0) + piste.debutAffiche - piste.debutMedia) / piste.echelle;
    }
    const origine = Math.min(...pistes.map((p) => p.depart));
    for (const piste of pistes) piste.blanc = piste.depart - origine;
  }

  function construireMoov(pistes, offsetsParPiste, co64) {
    const traks = [];
    let dureeFilm = 0;
    let prochainId = 1;
    calerPistes(pistes);

    for (const piste of pistes) {
      const dureeMedia = piste.durees.reduce((s, d) => s + d, 0);
      const versFilm = (t) => Math.round((t / piste.echelle) * ECHELLE_FILM);
      // Retard de cette piste par rapport à la première (en temps du film).
      const blanc = Math.round(piste.blanc * ECHELLE_FILM);
      const debutMedia = piste.debutAffiche;
      const dureeEdition = versFilm(piste.finAffiche - debutMedia);
      const dureePiste = blanc + dureeEdition;
      dureeFilm = Math.max(dureeFilm, dureePiste);
      prochainId = Math.max(prochainId, piste.id + 1);

      const entrees = [];
      if (blanc > 0) entrees.push([blanc, -1, 0x00010000]);
      entrees.push([dureeEdition, debutMedia, 0x00010000]);
      const elst = boitePleine('elst', 0, 0, octets(4 + entrees.length * 12, (v) => {
        v.setUint32(0, entrees.length);
        entrees.forEach(([duree, temps, vitesse], i) => {
          v.setUint32(4 + i * 12, Math.min(duree, MAX_U32));
          v.setInt32(8 + i * 12, temps);
          v.setUint32(12 + i * 12, vitesse);
        });
      }));

      const c = piste.boitesCopiees;
      const minf = boite('minf', ...[c.enTeteMedia, c.dinf].filter(Boolean),
        construireStbl(piste, offsetsParPiste.get(piste), co64));
      const mdia = boite('mdia', avecDuree(c.mdhd, 'mdhd', dureeMedia), c.hdlr, minf);
      traks.push(boite('trak', avecDuree(c.tkhd, 'tkhd', dureePiste), boite('edts', elst), mdia));
    }

    const mvhd = boitePleine('mvhd', 0, 0, octets(96, (v) => {
      v.setUint32(0, maintenantMp4()); // date de création
      v.setUint32(4, maintenantMp4()); // date de modification
      v.setUint32(8, ECHELLE_FILM);
      v.setUint32(12, Math.min(dureeFilm, MAX_U32));
      v.setUint32(16, 0x00010000); // vitesse 1.0
      v.setUint16(20, 0x0100);     // volume 1.0
      // Matrice identité
      v.setUint32(32, 0x00010000);
      v.setUint32(48, 0x00010000);
      v.setUint32(64, 0x40000000);
      v.setUint32(92, prochainId);
    }));

    return { moov: boite('moov', mvhd, ...traks), dureeFilm };
  }

  // -------------------------------------------------------------------------
  // Point d'entrée
  // -------------------------------------------------------------------------

  /**
   * Transforme un MP4 fragmenté (donné en un ou plusieurs morceaux, dans
   * l'ordre : en-tête puis fragments) en MP4 classique.
   *
   * @param {Array<ArrayBuffer|Uint8Array>} parties
   * @returns {{ parties: Uint8Array[], duree: number }} morceaux du nouveau
   *   fichier (à passer à new Blob) et durée en secondes.
   * @throws si la structure n'est pas reconnue.
   */
  function defragmenter(parties) {
    let pistes = null;
    let moovInitial = null;
    const ordreMorceaux = [];

    for (const partie of parties) {
      const u = partie instanceof Uint8Array ? partie : new Uint8Array(partie);
      for (const b of boites(u, 0, u.byteLength)) {
        if (b.type === 'moov') {
          const brut = u.subarray(b.debut, b.fin);
          if (!pistes) {
            pistes = lireInit(u, b);
            moovInitial = brut;
          } else if (brut.byteLength !== moovInitial.byteLength || brut.some((x, i) => x !== moovInitial[i])) {
            throw new Error('le flux change d’en-tête en cours de route');
          }
        } else if (b.type === 'moof') {
          if (!pistes) throw new Error('fragment avant l’en-tête');
          lireFragment(u, b, pistes, ordreMorceaux);
        }
        // ftyp, styp, sidx, mdat, emsg, free… : ignorés (les données des
        // mdat sont reprises via les positions indiquées dans les moof).
      }
    }

    if (!pistes || !pistes.size) throw new Error('aucune piste trouvée');
    const listePistes = [...pistes.values()].filter((p) => p.tailles.length);
    if (!listePistes.length) throw new Error('aucun échantillon trouvé');

    const ftyp = boite('ftyp',
      new Uint8Array([0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0]), // « isom », version 512
      new Uint8Array([...'isomiso2avc1mp41'].map((c) => c.charCodeAt(0))));

    const tailleDonnees = ordreMorceaux.reduce((s, m) => s + m.longueur, 0);
    const grandFichier = tailleDonnees + 16 > MAX_U32 - 1024 * 1024;
    const enteteMdat = grandFichier
      ? octets(16, (v) => {
        v.setUint32(0, 1);
        v.setUint32(4, 0x6d646174); // « mdat »
        v.setUint32(8, Math.floor((tailleDonnees + 16) / 2 ** 32));
        v.setUint32(12, (tailleDonnees + 16) >>> 0);
      })
      : octets(8, (v) => {
        v.setUint32(0, tailleDonnees + 8);
        v.setUint32(4, 0x6d646174);
      });

    // Positions des morceaux : on construit d'abord le moov avec des positions
    // provisoires pour connaître sa taille (elle n'en dépend pas).
    const calculerOffsets = (debutDonnees) => {
      const parPiste = new Map(listePistes.map((p) => [p, []]));
      let pos = debutDonnees;
      for (const m of ordreMorceaux) {
        if (parPiste.has(m.piste)) parPiste.get(m.piste).push(pos);
        pos += m.longueur;
      }
      return parPiste;
    };
    const provisoire = construireMoov(listePistes, calculerOffsets(0), grandFichier);
    const debutDonnees = ftyp.byteLength + provisoire.moov.byteLength + enteteMdat.byteLength;
    const { moov, dureeFilm } = construireMoov(listePistes, calculerOffsets(debutDonnees), grandFichier);

    const sortie = [ftyp, moov, enteteMdat];
    for (const m of ordreMorceaux) {
      if (listePistes.includes(m.piste)) sortie.push(m.partie.subarray(m.debut, m.debut + m.longueur));
    }
    return { parties: sortie, duree: dureeFilm / ECHELLE_FILM };
  }

  return { defragmenter };
});
