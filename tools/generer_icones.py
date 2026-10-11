#!/usr/bin/env python3
"""Génère les icônes PNG d'Épuisette (16, 32, 48 et 128 px).

Motif : une épuisette (cerceau, mailles du filet, manche ocre) sur un
carré arrondi vert-bleu profond. Le dessin est fait en grand (512 px)
puis réduit, ce qui donne un anticrénelage propre.

Usage : python3 tools/generer_icones.py   (nécessite Pillow)
"""

from pathlib import Path

from PIL import Image, ImageChops, ImageDraw

TAILLE_DESSIN = 512
TAILLES = (16, 32, 48, 128)

PROFOND = (14, 74, 82, 255)    # fond vert-bleu
EAU = (227, 242, 239, 255)     # cerceau et mailles
OCRE = (199, 138, 43, 255)     # manche

DOSSIER = Path(__file__).resolve().parent.parent / "icons"


def dessiner(s: int = TAILLE_DESSIN) -> Image.Image:
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    # Fond : carré arrondi.
    d.rounded_rectangle((0, 0, s - 1, s - 1), radius=int(s * 0.22), fill=PROFOND)

    # Cerceau de l'épuisette, en haut à droite.
    cx, cy, r = s * 0.60, s * 0.40, s * 0.26
    boite = (cx - r, cy - r, cx + r, cy + r)

    # Mailles : un quadrillage diagonal, découpé par un masque circulaire.
    mailles = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    dm = ImageDraw.Draw(mailles)
    pas = s * 0.105
    epais_maille = max(1, int(s * 0.022))
    for i in range(-12, 13):
        dec = i * pas
        dm.line((cx + dec - s, cy - s, cx + dec + s, cy + s), fill=EAU, width=epais_maille)
        dm.line((cx + dec + s, cy - s, cx + dec - s, cy + s), fill=EAU, width=epais_maille)
    masque = Image.new("L", (s, s), 0)
    ImageDraw.Draw(masque).ellipse(boite, fill=150)  # mailles légèrement transparentes
    alpha = ImageChops.multiply(mailles.getchannel("A"), masque)
    img.paste(mailles, (0, 0), alpha)

    # Manche : du cerceau vers le coin bas-gauche.
    angle_x, angle_y = 0.7071, 0.7071
    depart = (cx - r * angle_x, cy + r * angle_y)
    arrivee = (s * 0.14, s * 0.86)
    d.line((*depart, *arrivee), fill=OCRE, width=int(s * 0.085))
    bout = s * 0.045
    d.ellipse((arrivee[0] - bout, arrivee[1] - bout, arrivee[0] + bout, arrivee[1] + bout), fill=OCRE)

    # Cerceau par-dessus (bord épais pour rester lisible en 16 px).
    d.ellipse(boite, outline=EAU, width=int(s * 0.065))
    return img


def main() -> None:
    DOSSIER.mkdir(exist_ok=True)
    grande = dessiner()
    for t in TAILLES:
        chemin = DOSSIER / f"icon{t}.png"
        grande.resize((t, t), Image.LANCZOS).save(chemin, optimize=True)
        print(f"écrit : {chemin.relative_to(DOSSIER.parent)}")


if __name__ == "__main__":
    main()
