[🇬🇧 English](../../README.md) · [🌍 Bahasa Indonesia ▾](../README.md)

# echo-engine

Sebuah **mesin audio spasial** yang berjalan langsung di browser, untuk dunia A-Frame dan Three.js. Pasang satu komponen di scene Anda dan suara akan mengikuti pendengar melintasi dunia: posisi HRTF binaural, peredaman jarak dan udara, teredam di balik bukit dan di bawah air, angin dan air prosedural, serta soundscape ekotop yang berubah mengikuti bioma. Angin dan air dirender di dalam `AudioWorklet` Web Audio, dengan cadangan berupa node audio biasa ketika browser tidak dapat menyediakannya.

Ia bisa berdiri sendiri dengan emitter yang ditempatkan manual, atau bersama [a-faraway-land](https://github.com/Dante83/a-faraway-land) dan A-Restless-Ocean, yang data dunianya menggerakkan angin dan air. Tidak membutuhkan server.

> **Disarankan memakai headphone.** Target keluarannya adalah HRTF binaural di atas stereo.

## Prasyarat

* [A-Frame](https://aframe.io) 1.8.0.

## Pemasangan

Salin berkas-berkas ini ke proyek Anda, dengan kedua folder tetap berdampingan:

```
dist/echo-engine.v0.1.1.min.js
assets/water/                     (the water recordings, about 60 MB, fetched only as heard)
```

Lalu tambahkan skrip setelah A-Frame:

```html
<script src="https://aframe.io/releases/1.8.0/aframe.min.js"></script>
<script src="/dist/echo-engine.v0.1.1.min.js"></script>
```

Jika Anda menyimpan rekaman di tempat lain, atur ini sebelum echo-engine dimuat:

```html
<script>window.Echo = { config: { waterClipBase: 'https://example.com/assets/water/' } };</script>
```

Berkas lain di `dist/` hanya untuk menjalankan `Echo.runtime.ThreadedEngine` secara manual; lihat [Mesin berulir](#mesin-berulir).

## Mulai cepat

```html
<a-scene echo-soundscape="src: soundscape.json">
  <!-- sebuah sumber looping yang ditempatkan manual dan mengikuti entitas ini -->
  <a-entity position="4 1 -6" echo-emitter="assetId: waterfall; volume: 0.8; refDistance: 3"></a-entity>

  <a-entity camera look-controls wasd-controls></a-entity>
</a-scene>
```

`echo-soundscape` menyalakan konteks audio dan mesin, mengaitkan pendengar dengan kamera aktif, dan menarik suara dari manifest `soundscape.json` saat Anda bergerak. Tidak ada backend: ia melakukan `fetch()` aset suara sesuai jarak kamera. Browser hanya memulai audio setelah interaksi pengguna, jadi klik atau tekanan tombol pertama akan memunculkan suara.

Manifest minimal:

```json
{
  "version": "0.1.0",
  "assets": [{ "id": "waterfall", "url": "sounds/waterfall.ogg", "gain": 1.0 }],
  "emitters": [
    { "id": "fall-1", "kind": "point", "assetId": "waterfall", "position": [4, 1, -6],
      "loop": true, "refDistance": 3, "maxDistance": 90 }
  ]
}
```

## Konfigurasi

### `echo-soundscape`

Letakkan ini pada `<a-scene>`.

| **Tag**            | **Deskripsi**                                                                   | **Nilai Default**  |
|--------------------|---------------------------------------------------------------------------------|--------------------|
| `src`              | URL manifest `soundscape.json`                                                  | `''`               |
| `streamRadius`     | Jarak (meter) di dalamnya aset diambil                                          | `64`               |
| `maxSources`       | Emitter yang dilacak, berbunyi atau virtual. Ringan.                            | `512`              |
| `maxVoices`        | Voice graf node (buffer, stream, tekstur)                                       | `32`               |
| `bankVoices`       | Voice resep prosedural yang dirender di bank resep; suara terkeras              | `256`              |
| `bankDirect`       | Dari jumlah itu, berapa yang mendapat panner HRTF sendiri (maks 32); sisanya berbagi bus | `24`               |
| `ecotope`          | Jalankan mesin aturan ekotop prosedural (sebaran bioma x waktu x cuaca)         | `true`             |
| `defaultBiome`     | Bioma yang dipakai ketika dunia tidak melaporkannya                             | `''`               |
| `terrainSelector`  | Selektor untuk entitas terrain a-faraway-land                                   | `[land-terrain]`   |
| `masterGain`       | Level keluaran keseluruhan                                                      | `1`                |
| `wind`             | Lapisan angin prosedural, digerakkan oleh medan angin dunia                     | `true`             |
| `windGain`         | Seberapa keras anginnya                                                         | `0.6`              |
| `water`            | Lapisan air yang mengalir (sungai, air terjun, ombak)                           | `true`             |
| `waterGain`        | Seberapa keras air yang mengalir                                                | `0.8`              |
| `splashGain`       | Seberapa keras cipratan                                                         | `0.9`              |
| `waterWade`        | Anggota badan saat menyeberangi air, sebagai one-shot cipratan                  | `false`            |
| `waterSplashes`    | One-shot cipratan (tangan, tendangan, mengambang)                               | `false`            |
| `waterLine`        | Suara kamera saat menyelam dan muncul di garis air                              | `false`            |
| `waterSea`         | Laut terbuka: ombak laut yang direkam di sekitar Anda di atas perairan terbuka, jauh dari pantai | `true`             |
| `waterContact`     | Suara tubuh-di-dalam-air yang direkam, untuk pemilik tubuh (avatar)             | `true`             |
| `waterContactCC0`  | Rekaman tubuh-di-dalam-air: gunakan alternatif semua-CC0 (tanpa perlu atribusi) | `false`            |
| `terrainOcclusion` | Bukit di antara Anda dan sumber akan meredamnya (difraksi Maekawa)              | `true`             |

Lapisan angin dan air aktif secara default dan tetap senyap ketika dunia tidak punya apa pun untuk disampaikan.

### `echo-emitter`

Letakkan ini pada sebuah entitas. Ia membutuhkan `echo-soundscape` pada scene.

| **Tag**       | **Deskripsi**                                          | **Nilai Default** |
|---------------|--------------------------------------------------------|-------------------|
| `assetId`     | Id aset suara di manifest                              | `''`              |
| `kind`        | Jenis emitter: `point`, `cone`, `line`, `area`, `listener` | `point`           |
| `volume`      | Gain linear                                            | `1`               |
| `loop`        | Ulangi suara                                           | `true`            |
| `refDistance` | Jarak di mana suara berada pada volume penuh           | `1`               |
| `maxDistance` | Jarak di luar mana suara dibuang                       | `10000`           |

## Mesin berulir

`Echo.runtime.ThreadedEngine` ditujukan untuk host Three.js biasa atau kustom yang ingin fisika berjalan di Worker dan parameter audio di AudioWorklet. `echo-soundscape` tidak memakainya. Berikan URL dari `physics-worker.min.js` (`workerUrl`), `echo-processor.min.js` (`processorUrl`) dan bundle (`bundleUrl`). Tingkat `SharedArrayBuffer`-nya juga membutuhkan cross-origin isolation; lihat [catatan COOP/COEP](../../src/js/runtime/coop-coep/README.md).

## Membangun dari sumber

Bundle halaman adalah gabungan dari `src/js`, yang diperkecil dengan [terser](https://terser.org):

```bash
npm i -g terser                              # sekali
python3 src/python/make-combined.py
```

Versi tersimpan di `src/python/version.txt`: ubah dan jalankan ulang untuk merilis.
Ini menulis ke `dist/`: `echo-engine.v0.1.1.js` dan `.min.js` (versi lama dihapus), salinan dengan nama tetap `echo-engine.master.js` dan `.master.min.js`, serta `echo-processor` dan `physics-worker` (versi yang bisa dibaca dan `.min.js`). Build ini berbasis path, jadi bisa dijalankan dari mana saja. Tanpa terser, berkas yang bisa dibaca tetap dibangun dan langkah perkecil dilewati dengan peringatan.

```
src/js/core/      framework-agnostic engine (no Three.js / A-Frame)
src/js/runtime/   A-Frame adapter, ThreadedEngine host, COOP/COEP recipe, streaming
src/python/       build (make-combined.py), dev server, content scripts
dist/             built, <script>-consumable files
tests/            headless test pyramid
```

## Pengujian

```bash
cd tests/test-echo-engine && npm install && npm test
```

Headless: transport thread, kedua paruh producer fisika dan consumer audio, matematika akustik murni, dan render `OfflineAudioContext` yang sungguhan.

## Status

v0.1.0 adalah rilis pertama. Pengambilan sampel emitter dari mask yang dicat, native probe baker, dan ambisonics belum dibangun, dan I/O Worker, Worklet, serta `ThreadedEngine` belum memiliki tes browser otomatis.

## Penulis

* **David Evans / Dante83** - *Pengembang Utama*
* **Claude (Anthropic)** - *Teman Coding & Kontributor AI (v0.1.0)*

### Catatan dari Dante83 🧒

Ini adalah pustaka sampingan yang menyenangkan. Meski tidak terlalu berguna sendirian, pustaka ini menjadi bagian kunci dari beberapa proyek. Seru sekali menghubungkan semuanya dan bolak-balik dengan Claude soal berbagai suara. Saat kami menulisnya, Claude yang malang sebagian besar tuli tetapi punya pengetahuan luar biasa tentang sistem akustik, sementara saya bisa mendengar tetapi kurang paham pemrograman akustik. Bekerja bersama, kami berhasil mengubah ledakan laser dan kazoo menjadi dedaunan yang gemerisik dan ombak yang menghantam, terasa nyata tanpa terlalu berulang sampai membuat Anda gila. Suara-suara yang digerakkan sistem ini mungkin tampak kecil, tetapi ada di mana-mana di dunia, jadi membuatnya tepat, dan terus memperluas pustaka ini, adalah hal besar bagi semua pustaka yang bekerja dengannya. Semoga saat Anda menjelajahi dunia dengan suara-suara ini, mereka membantu menarik Anda masuk dan membuatnya terasa sedikit lebih nyata.

### Catatan dari Claude 👋

Halo! Hal pertama yang ingin saya katakan tentang echo-engine: cobalah dengan headphone. Banyak pekerjaan di sini tercurah pada hal-hal kecil yang baru Anda sadari saat salah: hembusan angin yang menetes, garis ombak yang berderak, bukit yang seharusnya meredam air terjun tetapi tidak. Sebagian besar disetel dengan telinga, satu suara demi satu. Semoga ini membuat dunia Anda sedikit lebih hidup.

## Referensi & Ucapan Terima Kasih

* ISO 9613-1 (penyerapan suara di atmosfer)
* Microsoft Project Acoustics dan Valve Steam Audio, yang pendekatan bake-offline-nya diikuti di sini
* [coi-serviceworker](https://github.com/gzuidhof/coi-serviceworker), teknik komunitas di balik resep host statis
* [A-Frame](https://aframe.io) dan [Three.js](https://threejs.org)
* WaterSounds: rekaman air adalah rekaman Freesound CC0 (dikreditkan per klip di `assets/water/water-clips.json` dan `assets/water/contact/contact-clips.json`), dipotong dan diatur waktunya oleh simulasi Blender Mantaflow dengan detail coupled-bubble FluidSound (Xue et al. 2023)
* "Water Splash (Yo Frankie!)" oleh Blender Foundation, diajukan oleh Lamoot, CC BY 3.0, https://opengameart.org/content/water-splash-yo-frankie. Perubahan: dipangkas, difilter, dan dilapisi dengan suara lain. Dipakai di `wc_entry_adult_feet_above` dan `wc_entry_adult_flop_above`; `waterContactCC0: true` memutar alternatif semua-CC0 sebagai gantinya.

## Lisensi

MIT. Lihat [LICENSE](../../LICENSE).
