#Per-step spectra with the recording's own BACKGROUND subtracted and A-weighting (what is heard), then octave
#shares, centroid, attack/decay, and how far the step stands above the background (SNR).
import sys, wave, numpy as np
def load(p):
    w = wave.open(p); n = w.getnframes(); sr = w.getframerate()
    x = np.frombuffer(w.readframes(n), dtype=np.int16).astype(np.float64) / 32768
    if w.getnchannels() > 1: x = x.reshape(-1, w.getnchannels()).mean(1)
    return x, sr
def aweight(f):
    f2 = f * f
    ra = (12194**2 * f2**2) / ((f2 + 20.6**2) * np.sqrt((f2 + 107.7**2) * (f2 + 737.9**2)) * (f2 + 12194**2))
    return (ra / 0.7943)**2          #power gain, 0 dB at 1 kHz
L = int(0.26 * 44100)
def psd(seg, sr):
    n = len(seg); w = np.ones(n); t = max(1, int(0.004 * sr)); w[:t] = np.linspace(0, 1, t); w[-t:] = np.linspace(1, 0, t)
    return np.abs(np.fft.rfft(seg * w, L))**2
def analyse(p):
    x, sr = load(p); hop = int(sr * 0.005)
    env = np.array([np.sqrt(np.mean(x[i:i+hop]**2)) for i in range(0, len(x) - hop, hop)])
    #background: the quietest 20 % of 260 ms windows
    wins = [x[i:i+L] for i in range(0, len(x) - L, L // 2)]
    rms = np.array([np.sqrt(np.mean(w**2)) for w in wins]); q = np.argsort(rms)[:max(3, len(wins) // 5)]
    bg = np.median([psd(wins[i], sr) for i in q], axis=0); bgr = np.median(rms[q])
    thr = max(env.max() * 0.15, bgr * 4); on = []; i = 0
    while i < len(env):
        if env[i] > thr and (not on or (i - on[-1]) * hop / sr > 0.25): on.append(i); i += int(0.25 * sr / hop)
        else: i += 1
    f = np.fft.rfftfreq(L, 1 / sr); aw = aweight(np.maximum(f, 1))
    edges = [31, 63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]
    rows = []
    for o in on:
        s0 = o * hop - int(0.01 * sr); seg = x[max(0, s0): max(0, s0) + L]
        if len(seg) < L: continue
        sp = np.maximum(psd(seg, sr) - bg, 0) * aw
        e = [sp[(f >= edges[k]) & (f < edges[k+1])].sum() for k in range(len(edges) - 1)]; tot = sum(e) + 1e-30
        snr = 10 * np.log10(np.mean(seg**2) / (bgr**2 + 1e-20))
        a = np.abs(seg); sm = np.convolve(a, np.ones(int(sr * 0.002)) / int(sr * 0.002), 'same'); pk = sm.argmax()
        i10 = np.where(sm[:pk+1] > 0.1 * sm[pk])[0][0]; dec = np.where(sm[pk:] < 0.1 * sm[pk])[0]
        rows.append(([100 * v / tot for v in e], (f * sp).sum() / (sp.sum() + 1e-30), 1000 * (pk - i10) / sr, 1000 * dec[0] / sr if len(dec) else 250, snr))
    if not rows: print('==', p, 'no steps'); return
    m = np.array([r[0] for r in rows]).mean(0)
    print('== %-34s %3d steps  SNR %4.1f dB  centroid(A) %5.0f Hz  attack %4.1f ms  decay %5.1f ms' % (p.split('/')[-1], len(rows), np.median([r[4] for r in rows]),
          np.median([r[1] for r in rows]), np.median([r[2] for r in rows]), np.median([r[3] for r in rows])))
    print('   octaves(A, bg removed) 31|63|125|250|500|1k|2k|4k|8k:', ' '.join('%4.1f' % v for v in m))
for p in sys.argv[1:]: analyse(p)
