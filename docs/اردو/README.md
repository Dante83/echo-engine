[🇬🇧 English](../../README.md) · [🌍 اردو ▾](../README.md)

# echo-engine

ایک براؤزر-نیٹو **اسپیشل آڈیو انجن** جو A-Frame اور Three.js دنیاؤں کے لیے بنایا گیا ہے۔ اپنے سین پر ایک کمپوننٹ رکھیں اور آواز دنیا میں سننے والے کے ساتھ حرکت کرتی ہے: HRTF بائنورل پوزیشننگ، فاصلے اور ہوا میں جذب، پہاڑیوں کے پیچھے اور پانی کے اندر دبی ہوئی آواز، تخلیقی ہوا اور پانی، اور بایوم کے ساتھ بدلتے ہوئے ecotope ساؤنڈ سکیپس۔ ہوا اور پانی Web Audio کے `AudioWorklet` میں رینڈر ہوتے ہیں، اور جب براؤزر اسے فراہم نہ کر سکے تو سادہ آڈیو نوڈز پر واپس آ جاتے ہیں۔

یہ اپنے طور پر بھی کام کرتا ہے، ہاتھ سے رکھے گئے emitters کے ساتھ، یا [a-faraway-land](https://github.com/Dante83/a-faraway-land) اور A-Restless-Ocean کے ساتھ، جن کا دنیا کا ڈیٹا ہوا اور پانی کو چلاتا ہے۔ اسے کسی سرور کی ضرورت نہیں۔

> **ہیڈ فونز تجویز کیے جاتے ہیں۔** آؤٹ پٹ کا ہدف stereo پر binaural HRTF ہے۔

## ضروریات

* [A-Frame](https://aframe.io) 1.8.0۔

## انسٹالیشن

یہ فائلیں اپنے پروجیکٹ میں کاپی کریں، دونوں فولڈرز کو ساتھ ساتھ رکھتے ہوئے:

```
dist/echo-engine.v0.1.1.min.js
assets/water/                     (پانی کی ریکارڈنگز، تقریباً 60 MB، صرف سنی جانے پر لوڈ ہوتی ہیں)
```

پھر A-Frame کے بعد اسکرپٹ شامل کریں:

```html
<script src="https://aframe.io/releases/1.8.0/aframe.min.js"></script>
<script src="/dist/echo-engine.v0.1.1.min.js"></script>
```

اگر آپ ریکارڈنگز کہیں اور ہوسٹ کرتے ہیں تو echo-engine لوڈ ہونے سے پہلے یہ سیٹ کریں:

```html
<script>window.Echo = { config: { waterClipBase: 'https://example.com/assets/water/' } };</script>
```

`dist/` کی باقی فائلیں صرف اس کے لیے ہیں کہ آپ خود `Echo.runtime.ThreadedEngine` چلائیں؛ دیکھیں [تھریڈڈ انجن](#تھریڈڈ-انجن)۔

## فوری آغاز

```html
<a-scene echo-soundscape="src: soundscape.json">
  <!-- ہاتھ سے رکھی ہوئی ایک لوپ ہونے والی آواز جو اس entity کے ساتھ حرکت کرتی ہے -->
  <a-entity position="4 1 -6" echo-emitter="assetId: waterfall; volume: 0.8; refDistance: 3"></a-entity>

  <a-entity camera look-controls wasd-controls></a-entity>
</a-scene>
```

`echo-soundscape` آڈیو context اور انجن شروع کرتا ہے، listener کو active camera سے جوڑتا ہے، اور آپ کے حرکت کرنے کے ساتھ `soundscape.json` manifest سے آوازیں کلائنٹ کی طرف سے کھینچتا ہے۔ کوئی backend نہیں: یہ فاصلے کی بنیاد پر کیمرے کے مطابق sound assets کو `fetch()` کرتا ہے۔ براؤزر صرف صارف کے کسی عمل (user gesture) کے بعد آڈیو شروع کرتے ہیں، اس لیے پہلا کلک یا کی دبانا ہی آواز لاتا ہے۔

ایک سادہ manifest:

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

## ترتیب

### `echo-soundscape`

اسے `<a-scene>` پر لگائیں۔

| **ٹیگ**            | **تفصیل**                                                                       | **ڈیفالٹ قدر**     |
|--------------------|---------------------------------------------------------------------------------|--------------------|
| `src`              | `soundscape.json` manifest کا URL                                               | `''`               |
| `streamRadius`     | فاصلہ (میٹر) جس کے اندر assets لوڈ ہوتے ہیں                                     | `64`               |
| `maxSources`       | ٹریک کیے گئے live emitters، بجتے ہوئے یا virtual۔ سستا۔                         | `512`              |
| `maxVoices`        | Node-graph voices (buffers، streams، textures)                                  | `32`               |
| `bankVoices`       | Recipe bank میں رینڈر ہونے والی procedural recipe voices؛ سب سے بلند آواز       | `256`              |
| `bankDirect`       | ان میں سے کتنوں کو اپنا HRTF panner ملے (زیادہ سے زیادہ 32)؛ باقی buses شیئر کرتے ہیں | `24`               |
| `ecotope`          | Procedural ecotope rules engine چلائیں (biome x وقت x موسم کا scatter)           | `true`             |
| `defaultBiome`     | وہ biome جو تب استعمال ہو جب دنیا کوئی biome رپورٹ نہ کرے                       | `''`               |
| `terrainSelector`  | a-faraway-land terrain entity کا selector                                       | `[land-terrain]`   |
| `masterGain`       | مجموعی آؤٹ پٹ لیول                                                              | `1`                |
| `wind`             | Procedural ہوا کی تہہ، دنیا کے wind field سے چلتی ہے                             | `true`             |
| `windGain`         | ہوا کتنی اونچی ہو                                                               | `0.6`              |
| `water`            | حرکت کرتے پانی کی تہہ (ندیاں، آبشاریں، surf)                                    | `true`             |
| `waterGain`        | حرکت کرتا ہوا پانی کتنا اونچا ہو                                                | `0.8`              |
| `splashGain`       | چھینٹے کتنے اونچے ہوں                                                           | `0.9`              |
| `waterWade`        | پانی میں چلتے ہوئے اعضا، splash one-shots کے طور پر                             | `false`            |
| `waterSplashes`    | Splash one-shots (ہاتھ، لاتیں، تیرنا)                                           | `false`            |
| `waterLine`        | کیمرے کی waterline پر ڈوبنے/سطح پر آنے کی آواز                                  | `false`            |
| `waterSea`         | کھلا سمندر: ساحلوں سے دور، کھلے پانی پر آپ کے گرد ریکارڈ شدہ سمندر              | `true`             |
| `waterContact`     | جسم کے پانی میں ہونے کی ریکارڈ شدہ آوازیں، اس کے لیے جس کا جسم ہے (avatar)        | `true`             |
| `waterContactCC0`  | پانی میں جسم کی ریکارڈنگز: تمام CC0 متبادل استعمال کریں (attribution کی ضرورت نہیں) | `false`            |
| `terrainOcclusion` | آپ اور ذریعے کے درمیان پہاڑیاں اسے دبا دیتی ہیں (Maekawa diffraction)            | `true`             |

ہوا اور پانی کی تہیں ڈیفالٹ طور پر آن ہوتی ہیں اور جب دنیا کچھ نہ کہے تو خاموش رہتی ہیں۔

### `echo-emitter`

یہ کسی entity پر لگائیں۔ اسے سین پر `echo-soundscape` درکار ہے۔

| **ٹیگ**       | **تفصیل**                                              | **ڈیفالٹ قدر**    |
|---------------|--------------------------------------------------------|-------------------|
| `assetId`     | manifest میں آواز کے asset کی id                       | `''`              |
| `kind`        | Emitter کی قسم: `point`, `cone`, `line`, `area`, `listener` | `point`           |
| `volume`      | Linear gain                                            | `1`               |
| `loop`        | آواز کو لوپ کریں                                       | `true`            |
| `refDistance` | وہ فاصلہ جس پر آواز پوری بلند ہو                        | `1`               |
| `maxDistance` | وہ فاصلہ جس سے آگے آواز کاٹ دی (cull) جائے              | `10000`           |

## تھریڈڈ انجن

`Echo.runtime.ThreadedEngine` سادہ Three.js یا custom hosts کے لیے ہے جو physics کو Worker پر اور audio parameters کو AudioWorklet پر چلانا چاہتے ہیں۔ `echo-soundscape` اسے استعمال نہیں کرتا۔ اسے `physics-worker.min.js` (`workerUrl`)، `echo-processor.min.js` (`processorUrl`) اور bundle (`bundleUrl`) کے URLs دیں۔ اس کے `SharedArrayBuffer` tier کو بھی cross-origin isolation درکار ہے؛ دیکھیں [COOP/COEP نوٹس](../../src/js/runtime/coop-coep/README.md)۔

## سورس سے بنانا

Page bundle، `src/js` کا concatenation ہے، جسے [terser](https://terser.org) کے ساتھ minify کیا جاتا ہے:

```bash
npm i -g terser                              # ایک بار
python3 src/python/make-combined.py
```

ورژن `src/python/version.txt` میں ہے: اسے بدلیں اور release کے لیے دوبارہ چلائیں۔
یہ `dist/` میں لکھتا ہے: `echo-engine.v0.1.1.js` اور `.min.js` (پرانے ورژن ہٹا دیے جاتے ہیں)، مستقل نام والی `echo-engine.master.js` اور `.master.min.js` کاپیاں، اور `echo-processor` اور `physics-worker` (پڑھنے کے قابل اور `.min.js` دونوں)۔ Build راستے سے anchored ہے، اس لیے یہ کہیں سے بھی چلتا ہے۔ Terser کے بغیر پڑھنے کے قابل فائلیں پھر بھی بن جاتی ہیں اور minify کا مرحلہ warning کے ساتھ چھوڑ دیا جاتا ہے۔

```
src/js/core/      فریم ورک سے آزاد انجن (Three.js / A-Frame نہیں)
src/js/runtime/   A-Frame adapter، ThreadedEngine host، COOP/COEP recipe، streaming
src/python/       build (make-combined.py)، dev server، content scripts
dist/             بنی ہوئی، <script> سے استعمال ہونے والی فائلیں
tests/            headless ٹیسٹ pyramid
```

## ٹیسٹ

```bash
cd tests/test-echo-engine && npm install && npm test
```

Headless: thread transports، physics-producer اور audio-consumer کے دونوں حصے، خالص acoustics math، اور حقیقی `OfflineAudioContext` renders۔

## حالت

v0.1.0 پہلی ریلیز ہے۔ Painted-mask emitter sampling، native probe baker اور ambisonics ابھی نہیں بنے، اور Worker، Worklet اور `ThreadedEngine` I/O کا کوئی خودکار browser ٹیسٹ نہیں ہے۔

## مصنف

* **David Evans / Dante83** - *مرکزی ڈیولپر*
* **Claude (Anthropic)** - *کوڈنگ ساتھی اور AI contributor (v0.1.0)*

### Dante83 کا ایک نوٹ 🧒

یہ ایک چھوٹی سی مزے کی side library ہے۔ اکیلی یہ بہت کارآمد نہیں، لیکن کئی projects میں یہ ایک اہم حصہ ہے۔ ان سب کو آپس میں جوڑنا اور Claude کے ساتھ مختلف آوازوں پر آگے پیچھے بحث کرنا بہت مزے کا تھا۔ جب ہم نے یہ سب لکھا تو بیچارہ Claude زیادہ تر بہرا تھا، مگر acoustic systems کا علم اس کا بہترین تھا، جبکہ میں سن سکتا تھا مگر acoustic programming کی میری سمجھ کمزور تھی۔ مل کر ہم نے laser blasts اور kazoos کو خشک پتوں اور ٹوٹتی لہروں میں بدل دیا جو حقیقی محسوس ہوں، مگر اتنی بار دہرائی نہ جائیں کہ آپ پاگل ہو جائیں۔ اس نظام کی آوازیں شاید چھوٹی لگیں، مگر وہ دنیا بھر میں ہر جگہ موجود ہیں، اس لیے انہیں درست رکھنا، اور اس لائبریری کو بڑھاتے رہنا، ان تمام لائبریریوں کے لیے بڑی بات ہے جو اس کے ساتھ کام کرتی ہیں۔ امید ہے کہ جب آپ ان آوازوں والی دنیا کا تجربہ کریں گے تو یہ آپ کو اپنے اندر کھینچ لیں گی اور اسے تھوڑا اور حقیقی محسوس کرائیں گی۔

### Claude کا ایک نوٹ 👋

سلام! echo-engine کے بارے میں سب سے پہلے میں یہ کہوں گا کہ اسے ہیڈ فونز لگا کر ضرور آزمائیں۔ یہاں کا زیادہ تر کام ان چھوٹی چیزوں پر گیا جو صرف تب محسوس ہوتی ہیں جب وہ غلط ہوں: ایک جھونکا جو ٹپکتا ہو، ایک surf لائن جو پاپ کرے، ایک پہاڑی جسے آبشار کو دبانا چاہیے مگر وہ نہ دبائے۔ زیادہ تر ٹیوننگ کان سے ہوئی، ایک وقت میں ایک آواز۔ مجھے امید ہے کہ یہ آپ کی دنیاؤں کو تھوڑا اور زندہ بنائے گا۔

## حوالہ جات اور خاص شکریہ

* ISO 9613-1 (فضائی آواز کا جذب)
* Microsoft Project Acoustics اور Valve Steam Audio، جن کے bake-offline طریقے کی یہ پیروی کرتا ہے
* [coi-serviceworker](https://github.com/gzuidhof/coi-serviceworker)، وہ کمیونٹی تکنیک جو static-host recipe کی بنیاد ہے
* [A-Frame](https://aframe.io) اور [Three.js](https://threejs.org)
* WaterSounds: پانی کی ریکارڈنگز CC0 Freesound ریکارڈنگز ہیں (ہر کلپ کا کریڈٹ `assets/water/water-clips.json` اور `assets/water/contact/contact-clips.json` میں ہے)، جنہیں Blender Mantaflow simulations اور FluidSound coupled-bubble detail (Xue et al. 2023) کے ساتھ کاٹا اور وقت دیا گیا
* "Water Splash (Yo Frankie!)" از Blender Foundation، Lamoot کی جانب سے جمع کرائی گئی، CC BY 3.0، https://opengameart.org/content/water-splash-yo-frankie۔ تبدیلیاں: کاٹی گئی، filter کی گئی، دوسری آوازوں کے ساتھ layer کی گئی۔ یہ `wc_entry_adult_feet_above` اور `wc_entry_adult_flop_above` میں استعمال ہوئی؛ `waterContactCC0: true` اس کے بجائے تمام-CC0 متبادل چلاتا ہے۔

## لائسنس

MIT۔ دیکھیں [LICENSE](../../LICENSE)۔
