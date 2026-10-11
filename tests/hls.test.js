/*
 * Tests du parseur HLS (hls.js).
 * Lancement : node --test tests/
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const HLS = require('../hls.js');

const BASE = 'https://cdn.exemple.fr/videos/film/master.m3u8?jeton=abc';

const MAITRE = `#EXTM3U
#EXT-X-VERSION:4
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2"
360p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5200000,AVERAGE-BANDWIDTH=4800000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"
https://autre-cdn.exemple.fr/1080p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720
/videos/film/720p/index.m3u8
#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=90000,URI="iframes.m3u8"
`;

const MEDIA_TS = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:10
#EXT-X-PLAYLIST-TYPE:VOD
#EXTINF:10.0,
seg0.ts
#EXTINF:10.0,
seg1.ts
#EXTINF:4.5,
seg2.ts
#EXT-X-ENDLIST
`;

const MEDIA_FMP4 = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:6
#EXT-X-MAP:URI="init.mp4"
#EXTINF:6.006,
seg_1.m4s
#EXTINF:6.006,
seg_2.m4s
#EXTINF:2.002,
seg_3.m4s
#EXT-X-ENDLIST
`;

test('playlist maître : variantes, débits, résolutions et URL résolues', () => {
  const p = HLS.analyserPlaylist(MAITRE, BASE);
  assert.equal(p.type, 'maitre');
  assert.equal(p.variantes.length, 3);
  assert.equal(p.protection, null);

  const [v360, v1080, v720] = p.variantes;
  assert.equal(v360.url, 'https://cdn.exemple.fr/videos/film/360p/index.m3u8');
  assert.equal(v1080.url, 'https://autre-cdn.exemple.fr/1080p/index.m3u8');
  assert.equal(v720.url, 'https://cdn.exemple.fr/videos/film/720p/index.m3u8');
  assert.equal(v1080.debit, 5200000);
  assert.equal(v1080.hauteur, 1080);
  assert.equal(v1080.largeur, 1920);
  // Virgules à l'intérieur des guillemets : CODECS doit rester entier.
  assert.equal(v360.codecs, 'avc1.4d401e,mp4a.40.2');
  assert.deepEqual(p.autresUrls, ['https://cdn.exemple.fr/videos/film/iframes.m3u8']);

  assert.equal(HLS.meilleureVariante(p.variantes), v1080);
  assert.deepEqual(HLS.trierVariantes(p.variantes).map((v) => v.hauteur), [1080, 720, 360]);
  assert.equal(HLS.libelleVariante(v1080), '1080p · 5,2 Mb/s');
  assert.equal(HLS.libelleVariante({ debit: 128000 }), '128 kb/s');
});

test('playlist maître avec piste audio séparée', () => {
  const texte = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="Français",LANGUAGE="fr",DEFAULT=YES,URI="audio/fr.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="inclus",NAME="Principal",DEFAULT=YES
#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,AUDIO="aud"
1080.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,AUDIO="inclus"
720.m3u8
`;
  const p = HLS.analyserPlaylist(texte, BASE);
  assert.equal(p.variantes[0].audioSeparee, true, 'le groupe « aud » a sa propre URL');
  assert.equal(p.variantes[1].audioSeparee, false, 'piste sans URI : audio multiplexé');
  // La meilleure variante PRISE EN CHARGE est choisie par défaut.
  assert.equal(HLS.meilleureVariante(p.variantes).hauteur, 720);
  assert.ok(p.autresUrls.includes('https://cdn.exemple.fr/videos/film/audio/fr.m3u8'));
});

test('playlist média MPEG-TS : segments, durée, conteneur', () => {
  const p = HLS.analyserPlaylist(MEDIA_TS, 'https://cdn.exemple.fr/v/720p/index.m3u8');
  assert.equal(p.type, 'media');
  assert.equal(p.segments.length, 3);
  assert.equal(p.segments[2].url, 'https://cdn.exemple.fr/v/720p/seg2.ts');
  assert.equal(p.duree, 24.5);
  assert.equal(p.direct, false);
  assert.equal(p.conteneur, 'ts');
  assert.equal(p.extension, 'ts');
  assert.equal(p.init, null);
  assert.equal(p.discontinuites, 0);
  assert.equal(HLS.raisonRefus(p), null);
  assert.equal(HLS.planTelechargement(p).length, 3);
  assert.equal(HLS.formaterDuree(p.duree), '25 s');
});

test('playlist média fMP4 : segment d’initialisation en tête du plan', () => {
  const p = HLS.analyserPlaylist(MEDIA_FMP4, 'https://cdn.exemple.fr/v/1080/index.m3u8');
  assert.equal(p.conteneur, 'fmp4');
  assert.equal(p.extension, 'mp4');
  assert.equal(p.init.url, 'https://cdn.exemple.fr/v/1080/init.mp4');
  assert.ok(Math.abs(p.duree - 14.014) < 1e-9);
  assert.equal(HLS.raisonRefus(p), null);

  const plan = HLS.planTelechargement(p);
  assert.equal(plan.length, 4, 'init + 3 segments, init une seule fois');
  assert.deepEqual(plan.map((m) => m.init), [true, false, false, false]);
  assert.equal(plan[0].url, 'https://cdn.exemple.fr/v/1080/init.mp4');
});

test('playlist chiffrée AES-128 : refusée', () => {
  const texte = `#EXTM3U
#EXT-X-TARGETDURATION:10
#EXT-X-KEY:METHOD=AES-128,URI="https://cles.exemple.fr/cle.bin",IV=0x1234
#EXTINF:10,
seg0.ts
#EXT-X-ENDLIST
`;
  const p = HLS.analyserPlaylist(texte, BASE);
  assert.equal(p.protection, 'AES-128');
  assert.equal(HLS.raisonRefus(p), 'Protégé, téléchargement impossible');
});

test('DRM (FairPlay, Widevine, SAMPLE-AES, session key, balise propriétaire) : refusés', () => {
  const cas = [
    ['#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://cle",KEYFORMAT="com.apple.streamingkeydelivery"', 'FairPlay'],
    ['#EXT-X-KEY:METHOD=SAMPLE-AES-CTR,KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed",URI="data:..."', 'Widevine'],
    ['#EXT-X-KEY:METHOD=SAMPLE-AES,URI="https://k/1"', 'SAMPLE-AES'],
    ['#EXT-X-FAXS-CM:MIIa...', 'DRM']
  ];
  for (const [ligne, attendu] of cas) {
    const p = HLS.analyserPlaylist(`#EXTM3U\n${ligne}\n#EXTINF:4,\ns.ts\n#EXT-X-ENDLIST\n`, BASE);
    assert.equal(p.protection, attendu, ligne);
    assert.equal(HLS.raisonRefus(p), 'Protégé, téléchargement impossible');
  }

  // Clé de session dans une playlist maître.
  const maitre = HLS.analyserPlaylist(`#EXTM3U
#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://x",KEYFORMAT="com.apple.streamingkeydelivery"
#EXT-X-STREAM-INF:BANDWIDTH=1
a.m3u8
`, BASE);
  assert.equal(maitre.protection, 'FairPlay');

  // METHOD=NONE n'est pas une protection.
  const clair = HLS.analyserPlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=NONE\n#EXTINF:4,\ns.ts\n#EXT-X-ENDLIST\n', BASE);
  assert.equal(clair.protection, null);
});

test('flux en direct (sans EXT-X-ENDLIST) : refusé', () => {
  const texte = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:2680
#EXTINF:6.0,
live2680.ts
#EXTINF:6.0,
live2681.ts
`;
  const p = HLS.analyserPlaylist(texte, BASE);
  assert.equal(p.direct, true);
  assert.equal(HLS.raisonRefus(p), 'Direct, non pris en charge');
});

test('plages d’octets (EXT-X-BYTERANGE et EXT-X-MAP BYTERANGE)', () => {
  const texte = `#EXTM3U
#EXT-X-MAP:URI="film.mp4",BYTERANGE="720@0"
#EXTINF:6,
#EXT-X-BYTERANGE:1000@720
film.mp4
#EXTINF:6,
#EXT-X-BYTERANGE:2000
film.mp4
#EXT-X-ENDLIST
`;
  const p = HLS.analyserPlaylist(texte, BASE);
  assert.deepEqual(p.init.plage, { debut: 0, longueur: 720 });
  assert.deepEqual(p.segments[0].plage, { debut: 720, longueur: 1000 });
  assert.deepEqual(p.segments[1].plage, { debut: 1720, longueur: 2000 }, 'suite du morceau précédent');
});

test('fichier qui n’est pas une playlist : erreur', () => {
  assert.throws(() => HLS.analyserPlaylist('<html>403</html>', BASE), /pas une playlist HLS/);
});

test('aides de formatage', () => {
  assert.equal(HLS.formaterDuree(185), '3 min 05 s');
  assert.equal(HLS.formaterDuree(3725), '1 h 02 min');
  assert.equal(HLS.formaterDuree(0), 'durée inconnue');
  assert.equal(HLS.estimerTaille(8000000, 10), 10000000);
});

test('discontinuités comptées (une en tête de playlist ne compte pas)', () => {
  const texte = `#EXTM3U
#EXT-X-DISCONTINUITY
#EXTINF:6,
a.ts
#EXT-X-DISCONTINUITY
#EXTINF:6,
pub.ts
#EXT-X-DISCONTINUITY
#EXTINF:6,
b.ts
#EXT-X-ENDLIST
`;
  assert.equal(HLS.analyserPlaylist(texte, BASE).discontinuites, 2);
});
