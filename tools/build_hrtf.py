#!/usr/bin/env python3
"""Builds public/audio/hrtf.bin from SADIE II, subject D1 (Neumann KU100).

Usage: python3 tools/build_hrtf.py D1_48K_24bit_256tap_FIR_SOFA.sofa public/audio/hrtf.bin

Steps: diffuse-field equalisation, flatten the low frequencies (no HRTF below
the crossover), split into minimum-phase filters + delay, pick evenly spread
directions. Needs numpy, scipy, h5py.

Format (little endian): uint32 nDir, uint32 nTaps, uint32 sampleRate, then per
direction float32 x,y,z (x front, y left, z up), float32 delay L/R in samples,
followed by float32 taps [direction][ear][tap].
"""
import sys
import h5py
import numpy as np
from scipy.signal import correlate, butter, sosfilt

N, TAPS, NDIR, SR = 1024, 128, 400, 48000
COLOUR = 0.6


def minphase(mag):
    """mag: rfft magnitude (..., N/2+1) -> minimum-phase impulse response."""
    cep = np.fft.irfft(np.log(np.maximum(mag, 1e-6)), N)
    w = np.zeros(N)
    w[0] = w[N // 2] = 1
    w[1:N // 2] = 2
    return np.fft.irfft(np.exp(np.fft.rfft(cep * w, N)), N)


def smooth_oct(p, f, frac):
    out = np.empty_like(p)
    for i, fc in enumerate(f):
        lo, hi = fc * 2 ** (-frac / 2), fc * 2 ** (frac / 2)
        sel = (f >= lo) & (f <= hi)
        out[..., i] = p[..., sel].mean(-1) if sel.any() else p[..., i]
    return out


def main(src, dst):
    with h5py.File(src, "r") as h:
        ir = np.array(h["Data.IR"], float)
        pos = np.array(h["SourcePosition"], float)
        assert int(np.ravel(h["Data.SamplingRate"])[0]) == SR
    az, el = np.radians(pos[:, 0]), np.radians(pos[:, 1])
    xyz = np.stack([np.cos(el) * np.cos(az), np.cos(el) * np.sin(az), np.sin(el)], 1)
    left = np.argmax(xyz[:, 1])
    assert (ir[left, 0] ** 2).sum() > (ir[left, 1] ** 2).sum(), "Kanalreihenfolge"

    # even selection (Fibonacci sphere, without the zone directly below the feet)
    i = np.arange(NDIR * 2)
    z = 1 - (i + .5) / NDIR
    ph = i * np.pi * (3 - 5 ** .5)
    fib = np.stack([np.sqrt(np.maximum(0, 1 - z * z)) * np.cos(ph), np.sqrt(np.maximum(0, 1 - z * z)) * np.sin(ph), z], 1)
    fib_idx = np.unique(np.argmax(fib @ xyz.T, 1))

    f = np.fft.rfftfreq(N, 1 / SR)
    mag = np.abs(np.fft.rfft(ir, N, -1))
    df = np.sqrt(smooth_oct((mag[fib_idx] ** 2).mean((0, 1)), f, 1 / 3))
    eq = 1 / df
    ref = np.exp(np.log(eq[(f > 300) & (f < 3000)]).mean())
    eq = np.clip(eq / ref, 10 ** (-14 / 20), 10 ** (12 / 20)) * ref
    eq[f > 17000] = eq[np.searchsorted(f, 17000)]
    mag = mag * eq
    mag = np.sqrt(smooth_oct(mag[fib_idx] ** 2, f, 1 / 12))
    # below 200 Hz to 0 dB, blend up to 500 Hz
    w = np.clip(np.log2(np.maximum(f, 1) / 200) / np.log2(500 / 200), 0, 1)
    mag = np.exp(np.log(mag) * w)
    # Reduce colouration, keep the differences between the ears: the dummy head never
    # matches the listener exactly, and its notch at 8 kHz would be too strong.
    lm = np.log(mag)
    common = lm.mean(1, keepdims=True)
    mag = np.exp(common * COLOUR + (lm - common))
    mp = minphase(mag)

    # Delay: cross-correlation of the measured and the minimum-phase response
    sos = butter(4, 3000, fs=SR, output="sos")
    itd = np.zeros((len(fib_idx), 2))
    for k, d in enumerate(fib_idx):
        for e in range(2):
            a = sosfilt(sos, np.pad(ir[d, e], (0, N - ir.shape[-1])))
            b = sosfilt(sos, mp[k, e])
            c = correlate(a, b, "full")
            p = int(np.argmax(c))
            y0, y1, y2 = c[p - 1:p + 2]
            itd[k, e] = p - (N - 1) + .5 * (y0 - y2) / (y0 - 2 * y1 + y2)
    itd -= itd.min(1, keepdims=True)

    fade = np.ones(TAPS)
    fade[-24:] = np.cos(np.linspace(0, np.pi / 2, 24)) ** 2
    taps = (mp[..., :TAPS] * fade).astype("<f4")
    with open(dst, "wb") as o:
        o.write(np.array([len(fib_idx), TAPS, SR], "<u4").tobytes())
        o.write(np.concatenate([xyz[fib_idx], itd], 1).astype("<f4").tobytes())
        o.write(taps.tobytes())
    lat = np.degrees(np.arcsin(xyz[fib_idx, 1]))
    print(len(fib_idx), "directions; max. delay difference %.0f us" % (1e6 / SR * np.abs(itd[:, 0] - itd[:, 1]).max()))
    fr = np.argmax(xyz[fib_idx, 0])
    M = 20 * np.log10(np.abs(np.fft.rfft(taps, N, -1)))
    for q in (100, 300, 1000, 2000, 4000, 8000, 12000, 16000):
        b = np.searchsorted(f, q)
        print(q, "Hz  front L/R %.1f %.1f | left L/R %.1f %.1f" % (*M[fr, :, b], *M[np.argmax(lat), :, b]))


if __name__ == "__main__":
    main(*sys.argv[1:3])
