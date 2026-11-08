# tmp/footstep-demo: listening and fitting tools for the footstep synth (temporary)

Kept so the work on `src/js/core/texture/Footstep.js` survives a session ending. Temporary: fold into `tools/`
(or drop) once the synth has settled.

- `footstep-synth-demo-matched.mp3`: the CURRENT synth (in-world levels, 2026-11-09), every section at the same loudness,
  as an MP3 (~1.5 MB). The per-version WAVs (v4-v24, ~8 MB each, 248 MB in all) were removed to keep the repo small;
  any version can be rendered again from its commit: `node tmp/footstep-demo/render-demo.js out.wav [--matched]`
  (WAVs here are git-ignored). Sections and timestamps: as printed by render-demo.js.

  ```
  0:00 stone, hard shoes   0:04 stone barefoot   0:09 rock   0:13 wood in shoes   0:18 wood barefoot
  0:22 ice   0:27 gravel   0:31 gravel running   0:35 sand   0:39 snow   0:44 dry leaves
  0:48 grass in shoes   0:53 grass barefoot   0:57 soil   1:02 moss   1:06 mud (plays as dirt)   1:11 puddle
  1:15 wood, 40 kg child   1:20 wood, 120 kg adult   1:24 landings (stone, gravel, grass)
  1:28 stone in soft shoes   1:32 rock, a child running barefoot
  ```

- `render-demo.js`: renders that demo from the current synth (`node tmp/footstep-demo/render-demo.js out.wav`;
  prints the timestamps). Rerun it after any change to Footstep.js to hear the new version.
- `bake-profiles.py`: bakes `src/js/core/texture/footstep-profiles.js` from recordings
  (`python3 -I bake-profiles.py OUT.js id=path.wav:window_s:walk|run ...`; see its header).
- `render-steps.js`: 8 steps of one spec to a WAV, for measuring
  (`node tmp/footstep-demo/render-steps.js out.wav '{"surface":"stone","sole":"soft"}'`).
- `measure-steps.py`: measures each step of a recording or a render the way it is heard: the recording's own
  background (its quietest moments) subtracted, A-weighted; per-step octave shares, centroid, attack, decay and
  how far the steps stand above the background. Needs numpy (`python3 -I measure-steps.py a.wav b.wav ...`, 16-bit
  WAV; convert others with `ffmpeg -i in.mp3 -ac 1 -ar 44100 out.wav`).

The recordings it was fitted to are David's (CC0) and are not in the repo; their measured targets are in
`tests/test-echo-engine/node/footstep.test.js` ("every fitted surface stays within 25 % of the recording").
