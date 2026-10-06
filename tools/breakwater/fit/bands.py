#!/usr/bin/env python3
# breakwater/fit/bands.py — a recording's OCTAVE-BAND SHAPE, the target the water recipes are fitted to.
#
#   python3 bands.py <name>=<audio file> [...]  > targets.json
#
# Decodes with ffmpeg (mono, 48 kHz, skipping the first second, up to 60 s), then per octave band
# (31.5 Hz … 16 kHz): power relative to the total (dB), and kurtosis (3 = fused noise; far above it
# = separate events you can hear — the trickle/creek/rapids question). Only the SHAPE is used: a
# recording's absolute level is the microphone's distance, not the water's.
import json, subprocess, sys
import numpy as np
SR = 48000
BANDS = [31.5, 63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]
out = {}
for arg in sys.argv[1:]:
    name, path = arg.split('=', 1)
    raw = subprocess.run(['ffmpeg', '-v', 'error', '-ss', '1', '-t', '60', '-i', path, '-ac', '1', '-ar', str(SR), '-f', 'f32le', '-'],
                         capture_output=True, check=True).stdout
    x = np.frombuffer(raw, dtype=np.float32).astype(np.float64)
    X = np.fft.rfft(x); f = np.fft.rfftfreq(len(x), 1 / SR); tot = np.mean(x ** 2)
    rec = {'seconds': round(len(x) / SR, 1), 'dBFS': round(10 * np.log10(tot + 1e-20), 1), 'bands': {}, 'kurtosis': {}}
    for c in BANDS:
        Y = X.copy(); Y[(f < c / np.sqrt(2)) | (f >= c * np.sqrt(2))] = 0
        y = np.fft.irfft(Y, len(x)); p = np.mean(y ** 2)
        rec['bands'][str(c)] = round(10 * np.log10(p / tot + 1e-20), 2)
        rec['kurtosis'][str(c)] = round(float(np.mean(y ** 4) / (p ** 2 + 1e-30)), 1)
    out[name] = rec
json.dump(out, sys.stdout, indent=1)
