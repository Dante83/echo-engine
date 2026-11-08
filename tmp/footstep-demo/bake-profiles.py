#bake-profiles.py: STEP PROFILES for core/texture/Footstep, learned from recordings.
#
#v4 fitted each surface to ONE number (its A-weighted spectral centroid) and lost everything else: how a step
#unfolds in its first milliseconds, the lows under the highs, the texture (David: stone like "wet meat", bare feet
#like palm fronds, mud like a skin drum). A profile keeps the shape: per step, the energy in 27 third-octave bands
#every 2.5 ms from 10 ms before the impact, the recording's own background subtracted, NOT A-weighted, and the
#MEDIAN over every clean step in the recording (many steps, across the whole clip). Footstep.js shapes fresh noise
#to follow it, so a step sounds like the recording without ever being the recording.
#
#  python3 -I bake-profiles.py OUT.js  id=path.wav:window_s:gait  ...
#  (16-bit WAV, any rate; mono or stereo; convert others with ffmpeg -i in.mp3 -ac 1 -ar 44100 out.wav)
#
#Output: a JS file setting Echo.core.texture.FOOTSTEP_PROFILES[id] = { hop, bands, frames, db (base64 Int8, frame-
#major, dB re the profile's loudest cell, floor -80), spread (per band, dB), steps, gait, source }.
import sys, wave, base64, numpy as np

BANDS = [40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150,
         4000, 5000, 6300, 8000, 10000, 12500, 16000]
HOP_S = 0.0025
PRE_S = 0.01

def load(p):
    w = wave.open(p); n = w.getnframes(); sr = w.getframerate(); ch = w.getnchannels(); sw = w.getsampwidth()
    raw = w.readframes(n)
    if sw == 2: x = np.frombuffer(raw, dtype=np.int16).astype(np.float64) / 32768
    else: raise SystemExit(p + ': 16-bit WAV please')
    if ch > 1: x = x.reshape(-1, ch).mean(1)
    return x, sr

def band_env(seg, sr, nf):
    #each band's power envelope: an FFT mask with raised-cosine edges (a third-octave around the centre), back to
    #time, squared, averaged over 2.5 ms, sampled every 2.5 ms
    n = len(seg); F = np.fft.rfft(seg); f = np.fft.rfftfreq(n, 1 / sr); hop = int(round(sr * HOP_S))
    out = np.zeros((nf, len(BANDS)))
    for b, fc in enumerate(BANDS):
        lo, hi = fc / 2 ** (1 / 6), fc * 2 ** (1 / 6)
        m = np.clip((np.log2(np.maximum(f, 1)) - np.log2(lo / 1.06)) / np.log2(1.06 * 1.06), 0, 1) * \
            np.clip((np.log2(hi * 1.06) - np.log2(np.maximum(f, 1))) / np.log2(1.06 * 1.06), 0, 1)
        y = np.fft.irfft(F * m, n); p = y * y
        k = np.convolve(p, np.ones(hop) / hop, 'same')
        out[:, b] = k[::hop][:nf]
    return out

def profile(path, win, gait):
    x, sr = load(path); hop = int(round(sr * HOP_S)); nf = int(round((win + PRE_S) / HOP_S)); L = nf * hop
    e = np.array([np.sqrt(np.mean(x[i:i + hop] ** 2)) for i in range(0, len(x) - hop, hop)])
    #background: the quietest fifth of 260 ms windows
    W = int(0.26 * sr); wins = [x[i:i + W] for i in range(0, len(x) - W, W // 2)]
    rms = np.array([np.sqrt(np.mean(w ** 2)) for w in wins]); q = np.argsort(rms)[:max(3, len(wins) // 5)]
    bgb = np.median([band_env(wins[i], sr, W // hop).mean(0) for i in q], axis=0); bgr = np.median(rms[q])
    thr = max(e.max() * 0.15, bgr * 4); on = []; i = 0
    while i < len(e):
        if e[i] > thr and (not on or (i - on[-1]) * HOP_S > 0.25): on.append(i); i += int(0.25 / HOP_S)
        else: i += 1
    steps = []
    for j, o in enumerate(on):
        #refine the onset: the first frame within the step above 20 % of its own peak
        s0 = max(0, o * hop - int(0.03 * sr)); look = x[s0: s0 + int(0.08 * sr)]
        if len(look) < hop * 4: continue
        le = np.array([np.sqrt(np.mean(look[k:k + hop] ** 2)) for k in range(0, len(look) - hop, hop)])
        start = s0 + int(np.argmax(le > 0.2 * le.max())) * hop - int(PRE_S * sr)
        if start < 0 or start + L > len(x): continue
        seg = x[start: start + L]
        snr = 10 * np.log10(np.mean(seg[: int(0.1 * sr)] ** 2) / (bgr ** 2 + 1e-20))
        if snr < 10: continue
        env = np.maximum(band_env(seg, sr, nf) - bgb, 1e-14)
        #the next step, if it comes inside the window, is not this step: leave those frames out
        if j + 1 < len(on):
            nxt = (on[j + 1] * hop - start) // hop - 4
            if nxt < nf: env[max(0, nxt):, :] = np.nan
        steps.append(10 * np.log10(env))
    S = np.array(steps)
    med = np.nanmedian(S, axis=0)
    med = np.where(np.isnan(med), np.nanmin(med), med)
    spread = np.nanmedian(np.nanstd(S[:, : int(0.15 / HOP_S), :], axis=0), axis=0)
    db = np.clip(np.round(med - med.max()), -80, 0).astype(np.int8)
    return { 'db': base64.b64encode(db.tobytes()).decode(), 'frames': nf, 'spread': [round(float(v), 1) for v in spread],
             'steps': len(steps), 'gait': gait, 'sr': sr }

if __name__ == '__main__':
    out = sys.argv[1]; lines = []
    for spec in sys.argv[2:]:
        pid, rest = spec.split('=', 1); path, win, gait = rest.rsplit(':', 2)
        p = profile(path, float(win), gait)
        print('%-11s %3d steps  %d frames x %d bands  (%s)' % (pid, p['steps'], p['frames'], len(BANDS), path.split('/')[-1]))
        lines.append("  %s: { gait: '%s', steps: %d, frames: %d, spread: %s,\n    db: '%s' }" % (pid, p['gait'], p['steps'], p['frames'], p['spread'], p['db']))
    js = """//core/texture/footstep-profiles: STEP PROFILES learned from recordings, for core/texture/Footstep. GENERATED by
//tmp/footstep-demo/bake-profiles.py from CC0 recordings David shared (2026-11-03); the recordings are not in the repo,
//only these measurements: per step, the energy in 27 third-octave bands every 2.5 ms from 10 ms before the impact,
//background subtracted, the median over every clean step (db: base64 Int8, frame-major, dB re the loudest cell,
//floor -80; spread: how much each band varies step to step, dB).
Echo.core = Echo.core || {};
Echo.core.texture = Echo.core.texture || {};
Echo.core.texture.FOOTSTEP_PROFILE_BANDS = %s;
Echo.core.texture.FOOTSTEP_PROFILE_HOP = %s;
Echo.core.texture.FOOTSTEP_PROFILES = {
%s
};
if(typeof module !== 'undefined' && module.exports){ module.exports = Echo.core.texture.FOOTSTEP_PROFILES; }
""" % (BANDS, HOP_S, ',\n'.join(lines))
    open(out, 'w').write(js)
    print('wrote', out, len(js) // 1024, 'KB')
