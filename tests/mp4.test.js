/*
 * Tests de la défragmentation MP4 (mp4.js).
 * Lancement : node --test tests/mp4.test.js
 *
 * tests/exemples/fragmente.mp4 : 1 s de mire 64×48 (H.264 avec images B)
 * + son AAC, en MP4 fragmenté (3 fragments), généré avec :
 *   ffmpeg -f lavfi -i testsrc=size=64x48:rate=25 -f lavfi -i sine=frequency=440:sample_rate=48000 \
 *     -t 1 -c:v libx264 -preset veryfast -bf 2 -g 25 -c:a aac -b:a 32k \
 *     -movflags frag_keyframe+empty_moov+default_base_moof -frag_duration 400000 fragmente.mp4
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { defragmenter } = require('../mp4.js');

const ENTREE = new Uint8Array(fs.readFileSync(path.join(__dirname, 'exemples', 'fragmente.mp4')));

// --- Petits outils de lecture pour vérifier le résultat -------------------

const vue = (u) => new DataView(u.buffer, u.byteOffset, u.byteLength);
const type = (u, p) => String.fromCharCode(...u.subarray(p + 4, p + 8));

/** Boîtes de premier niveau entre debut et fin : [{ type, debut, fin }]. */
function boites(u, debut = 0, fin = u.byteLength) {
  const liste = [];
  for (let p = debut; p + 8 <= fin;) {
    const taille = vue(u).getUint32(p);
    liste.push({ type: type(u, p), debut: p, fin: p + taille });
    p += taille;
  }
  return liste;
}

/** Recherche récursive des boîtes d'un type donné. */
function trouver(u, cible, debut = 0, fin = u.byteLength, conteneurs = ['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts']) {
  const resultats = [];
  for (const b of boites(u, debut, fin)) {
    if (b.type === cible) resultats.push(b);
    if (conteneurs.includes(b.type)) resultats.push(...trouver(u, cible, b.debut + 8, b.fin, conteneurs));
  }
  return resultats;
}

const assembler = (parties) => {
  const sortie = new Uint8Array(parties.reduce((s, p) => s + p.byteLength, 0));
  let pos = 0;
  for (const p of parties) {
    sortie.set(p, pos);
    pos += p.byteLength;
  }
  return sortie;
};

/** Contenu (sans en-têtes) de toutes les boîtes mdat, mis bout à bout. */
const contenuMdat = (u) => assembler(boites(u).filter((b) => b.type === 'mdat').map((b) => u.subarray(b.debut + 8, b.fin)));

// --- Tests ------------------------------------------------------------------

test('produit un MP4 classique : ftyp + moov + mdat, sans fragment', () => {
  const { parties, duree } = defragmenter([ENTREE]);
  const sortie = assembler(parties);
  assert.deepEqual(boites(sortie).map((b) => b.type), ['ftyp', 'moov', 'mdat']);
  assert.equal(trouver(sortie, 'mvex').length, 0, 'plus de mvex');
  assert.ok(Math.abs(duree - 1) < 0.1, `durée ≈ 1 s (obtenu ${duree})`);

  // Durée réelle dans mvhd (échelle 1000) au lieu de 0 / inconnue.
  const mvhd = trouver(sortie, 'mvhd')[0];
  assert.ok(Math.abs(vue(sortie).getUint32(mvhd.debut + 24) - 1000) < 100);
});

test('les données des échantillons sont reprises à l’identique et bien indexées', () => {
  const sortie = assembler(defragmenter([ENTREE]).parties);
  // Mêmes octets d'échantillons, dans le même ordre.
  assert.deepEqual(contenuMdat(sortie), contenuMdat(ENTREE));

  // La somme des tailles (stsz) couvre exactement le mdat.
  const total = trouver(sortie, 'stsz').reduce((somme, b) => {
    const n = vue(sortie).getUint32(b.debut + 16);
    let s = 0;
    for (let i = 0; i < n; i++) s += vue(sortie).getUint32(b.debut + 20 + i * 4);
    return somme + s;
  }, 0);
  assert.equal(total, contenuMdat(sortie).byteLength);

  // Le premier morceau commence juste après l'en-tête du mdat.
  const mdat = boites(sortie).find((b) => b.type === 'mdat');
  const premiers = trouver(sortie, 'stco').map((b) => vue(sortie).getUint32(b.debut + 16));
  assert.equal(Math.min(...premiers), mdat.debut + 8);
});

test('images B : ctts conservé, images clés listées, listes d’édition écrites', () => {
  const sortie = assembler(defragmenter([ENTREE]).parties);
  assert.equal(trouver(sortie, 'trak').length, 2);
  assert.equal(trouver(sortie, 'ctts').length, 1, 'décalages de composition de la vidéo');
  assert.equal(trouver(sortie, 'stss').length, 1, 'images clés de la vidéo seulement');
  assert.equal(trouver(sortie, 'elst').length, 2);
});

test('même résultat si l’en-tête et les fragments arrivent en morceaux séparés', () => {
  // Découpe façon HLS fMP4 : init (ftyp + moov), puis un morceau par fragment.
  const liste = boites(ENTREE);
  const finInit = liste.find((b) => b.type === 'moov').fin;
  const parties = [ENTREE.slice(0, finInit)];
  for (const b of liste.filter((x) => x.type === 'moof')) {
    const mdat = liste.find((x) => x.debut === b.fin);
    parties.push(ENTREE.slice(b.debut, mdat.fin));
  }
  assert.equal(parties.length, 4);

  const unBloc = assembler(defragmenter([ENTREE]).parties);
  const morcele = assembler(defragmenter(parties).parties);
  assert.equal(morcele.byteLength, unBloc.byteLength);
  assert.deepEqual(contenuMdat(morcele), contenuMdat(unBloc));
});

test('segments qui se chevauchent : les échantillons répétés ne sont gardés qu’une fois', () => {
  // Certains sites répètent au début d'un segment la fin du précédent.
  // Simulation extrême : le 2ᵉ fragment est envoyé deux fois de suite.
  const liste = boites(ENTREE);
  const finInit = liste.find((b) => b.type === 'moov').fin;
  const fragments = liste.filter((x) => x.type === 'moof').map((b) => {
    const mdat = liste.find((x) => x.debut === b.fin);
    return ENTREE.slice(b.debut, mdat.fin);
  });
  const init = ENTREE.slice(0, finInit);

  const normal = defragmenter([init, ...fragments]);
  const repete = defragmenter([init, fragments[0], fragments[1], fragments[1], fragments[2]]);
  assert.equal(repete.duree, normal.duree, 'la durée ne s’allonge pas');
  assert.deepEqual(assembler(repete.parties), assembler(normal.parties));
});

test('refuse ce qui n’est pas un MP4 fragmenté', () => {
  assert.throws(() => defragmenter([new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9])]));
  // Un MP4 déjà classique n'a aucun fragment à réindexer.
  const classique = assembler(defragmenter([ENTREE]).parties);
  assert.throws(() => defragmenter([classique]), /aucun échantillon/);
});
