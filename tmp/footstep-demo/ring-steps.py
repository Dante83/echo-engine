# How long each third-octave band rings after a step's impact (ms from the band's peak to -20 dB), and how PEAKY the
# 150-700 Hz spectrum is (a hollow / boxy sound = one narrow low-mid range that rings on). Median over steps.
import sys, wave, numpy as np
def load(p):
    w = wave.open(p); sr = w.getframerate(); ch = w.getnchannels(); x = np.frombuffer(w.readframes(w.getnframes()), np.int16).astype(float) / 32768
    if ch > 1: x = x.reshape(-1, ch).mean(1)
    return x, sr
BANDS = [125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1600, 2500]
def steps(x, sr):
    hop = int(sr * 0.0025); e = np.array([np.sqrt(np.mean(x[i:i + hop] ** 2)) for i in range(0, len(x) - hop, hop)])
    thr = e.max() * 0.2; on = []; i = 0
    while i < len(e):
        if e[i] > thr and (not on or i - on[-1] > 0.3 / 0.0025): on.append(i); i += int(0.3 / 0.0025)
        else: i += 1
    return [o * hop for o in on]
def analyse(p):
    x, sr = load(p); res = []; peaky = []
    for s0 in steps(x, sr):
        seg = x[max(0, s0 - int(0.005 * sr)): s0 + int(0.25 * sr)]
        if len(seg) < int(0.2 * sr): continue
        F = np.fft.rfft(seg * np.hanning(len(seg)), 1 << 15); f = np.fft.rfftfreq(1 << 15, 1 / sr); P = np.abs(F) ** 2
        m = (f > 150) & (f < 700); pm = P[m]; peaky.append(10 * np.log10(pm.max() / np.median(pm)))
        row = []
        for fc in BANDS:
            Fs = np.fft.rfft(seg); fr = np.fft.rfftfreq(len(seg), 1 / sr); mask = (fr > fc / 2 ** (1 / 6)) & (fr < fc * 2 ** (1 / 6))
            y = np.fft.irfft(Fs * mask, len(seg)); L = int(0.002 * sr); env = np.convolve(y * y, np.ones(L) / L, 'same')
            pk = env.argmax(); below = np.where(env[pk:] < env[pk] * 0.01)[0]
            row.append((below[0] if len(below) else len(env) - pk) / sr * 1000)
        res.append(row)
    R = np.median(np.array(res), 0)
    return R, np.median(peaky), len(res)
for p in sys.argv[1:]:
    R, pk, n = analyse(p)
    print('%-28s n=%2d  peaky %4.1f dB | ring ms: ' % (p.split('/')[-1], n, pk) + ' '.join('%d:%3.0f' % (b, r) for b, r in zip(BANDS, R)))
