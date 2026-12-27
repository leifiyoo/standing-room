#!/usr/bin/env python3
"""Trims the CC0 crowd recordings from FSD50K and writes the credits data.

Usage: python3 tools/build_crowd.py <folder with FSD50K WAVs> <folder with *_clips_info_FSD50K.json>
Needs numpy, scipy, soundfile and ffmpeg.
"""
import json
import os
import subprocess
import sys
import tempfile

import numpy as np
import soundfile as sf
from scipy.signal import butter, resample_poly, sosfiltfilt

OUT = os.path.join(os.path.dirname(__file__), "..", "public", "audio", "crowd")
# id: (from, to, high-pass)
PICK = {
    "ambience": {264377: (0, 24, 160), 397435: (1.5, 18, 160), 130568: (1, 19, 160), 214147: (1, 15, 160),
                410866: (0, 16, 220), 184833: (0, 8.4, 160), 242861: (0, 24.5, 320)},
    "murmur": {335585: (0, 13, 160), 266191: (0, 13.6, 260), 338254: (0, 16, 200), 346689: (0, 4.2, 160)},
    "cheers": {346685: (1, 22, 160), 346689: (4.4, 18, 160), 430046: (0, 9, 160), 365132: (.4, 9, 160),
              139973: (.4, 9.5, 160), 268103: (0, 7, 160), 400586: (0, 7.4, 160), 400587: (.2, 3.6, 160),
              182571: (.3, 7.5, 160), 354038: (0, 3.8, 160), 221568: (.8, 9.5, 160)},
    "applause": {17737: (0, 13.3, 200), 340361: (3.9, 11.4, 200), 221567: (.3, 7, 200), 182572: (0, 7.2, 200),
                108513: (2, 24, 200), 277024: (.6, 23, 200), 40719: (.7, 14, 200), 381366: (.3, 10.4, 200),
                182825: (0, 8, 200), 135191: (.3, 13, 200)},
    "shouts": {333421: (0, 5, 180), 333420: (0, 3.1, 180), 333418: (0, 1.1, 180), 333404: (0, 3.4, 180),
             333405: (0, 4.7, 180), 274510: (0, 2.1, 220), 221548: (0, 2.3, 180), 400356: (0, 1.2, 180),
             353923: (0, 3.4, 180), 340363: (0, 1.6, 180)},
    "claps": {i: (0, .5, 220) for i in (361706, 361708, 361710, 361712, 361713, 361714, 361715, 361717, 361719,
                                            361721, 361724, 361725, 361729, 361730, 361732, 361733, 361735, 361736,
                                            175041, 175043, 175044, 175046, 175048, 175049, 175052, 175054,
                                            351993, 351994, 351995, 351996)},
}


def main(clips, meta):
    info = {}
    for s in ("dev", "eval"):
        info.update(json.load(open(os.path.join(meta, f"{s}_clips_info_FSD50K.json"))))
    credits = []
    for kind, sel in PICK.items():
        d = os.path.join(OUT, kind)
        os.makedirs(d, exist_ok=True)
        for cid, (a, b, hp) in sel.items():
            m = info[str(cid)]
            assert "publicdomain/zero" in m["license"], cid
            x, sr = sf.read(os.path.join(clips, f"{cid}.wav"), always_2d=True)
            x = x.mean(1)
            x = resample_poly(x, 160, 147) if sr == 44100 else x
            x = sosfiltfilt(butter(2, hp, "high", fs=48000, output="sos"), x)
            if kind == "claps":
                p = int(np.argmax(np.abs(x)))
                on = p
                while on > 0 and np.abs(x[max(0, on - 96):on]).max() > .06 * abs(x[p]):
                    on -= 48
                x = x[max(0, on - 48):on + int(.28 * 48000)].copy()
                n = min(len(x), int(.12 * 48000))
                x[-n:] *= np.linspace(1, 0, n) ** 2
            else:
                x = x[int(a * 48000):int(b * 48000)].copy()
                n = int(.02 * 48000)
                x[:n] *= np.linspace(0, 1, n)
                x[-n:] *= np.linspace(1, 0, n)
            x *= .8 / np.abs(x).max()
            name = f"freesound-{cid}.mp3"
            with tempfile.NamedTemporaryFile(suffix=".wav") as t:
                sf.write(t.name, x, 48000, subtype="PCM_24")
                subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", t.name, "-ac", "1", "-c:a", "libmp3lame", "-q:a", "3",
                                "-map_metadata", "-1", os.path.join(d, name)], check=True)
            credits.append((kind, cid, m["title"].strip(), m["uploader"]))
    with open(os.path.join(OUT, "sources.json"), "w") as f:
        json.dump([dict(folder=k, id=i, title=t, author=u, license="CC0 1.0", url=f"https://freesound.org/s/{i}/")
                   for k, i, t, u in credits], f, ensure_ascii=False, indent=1)


main(*sys.argv[1:3])
