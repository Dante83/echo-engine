[🇬🇧 English](../../README.md) · [🌍 हिन्दी ▾](../README.md)

# echo-engine

A-Frame और Three.js वर्ल्ड्स के लिए एक **स्पेशियल ऑडियो इंजन**, जो सीधे ब्राउज़र में चलता है। अपने सीन पर एक कंपोनेंट डालें और ध्वनि दुनिया में लिसनर के साथ चलती है: HRTF बाइनॉरल पोज़िशनिंग, दूरी और हवा में अवशोषण, पहाड़ियों के पीछे और पानी के अंदर दबी हुई आवाज़, प्रोसीज़रल हवा और पानी, और बायोम के साथ बदलने वाले ecotope साउंडस्केप। हवा और पानी Web Audio `AudioWorklet` में रेंडर होते हैं, और जब ब्राउज़र इसे उपलब्ध न करा सके तो सामान्य ऑडियो नोड्स पर फ़ॉलबैक होता है।

यह अपने आप भी काम करता है, हाथ से रखे गए emitters के साथ, या [a-faraway-land](https://github.com/Dante83/a-faraway-land) और A-Restless-Ocean के साथ, जिनका world data हवा और पानी को चलाता है। इसे किसी server की ज़रूरत नहीं है।

> **हेडफ़ोन की सिफ़ारिश की जाती है।** आउटपुट का लक्ष्य stereo पर binaural HRTF है।

## पूर्वापेक्षाएँ

* [A-Frame](https://aframe.io) 1.8.0।

## इंस्टॉल करना

ये अपने प्रोजेक्ट में कॉपी करें, दोनों फ़ोल्डरों को साथ-साथ रखते हुए:

```
dist/echo-engine.v0.1.1.min.js
assets/water/                     (पानी की रिकॉर्डिंग, लगभग 60 MB, केवल सुनने पर fetch होती है)
```

फिर A-Frame के बाद script जोड़ें:

```html
<script src="https://aframe.io/releases/1.8.0/aframe.min.js"></script>
<script src="/dist/echo-engine.v0.1.1.min.js"></script>
```

अगर आप रिकॉर्डिंग कहीं और host करते हैं, तो echo-engine लोड होने से पहले यह सेट करें:

```html
<script>window.Echo = { config: { waterClipBase: 'https://example.com/assets/water/' } };</script>
```

`dist/` की बाक़ी फ़ाइलें केवल तब काम आती हैं जब आप खुद `Echo.runtime.ThreadedEngine` चलाते हैं; देखें [थ्रेडेड इंजन](#थ्रेडेड-इंजन)।

## त्वरित शुरुआत

```html
<a-scene echo-soundscape="src: soundscape.json">
  <!-- एक हाथ से रखा गया लूपिंग स्रोत जो इस entity को फ़ॉलो करता है -->
  <a-entity position="4 1 -6" echo-emitter="assetId: waterfall; volume: 0.8; refDistance: 3"></a-entity>

  <a-entity camera look-controls wasd-controls></a-entity>
</a-scene>
```

`echo-soundscape` ऑडियो context और engine शुरू करता है, listener को सक्रिय camera से जोड़ता है, और जैसे-जैसे आप चलते हैं `soundscape.json` manifest से ध्वनियाँ client-pull करता है। कोई backend नहीं है: यह दूरी के आधार पर camera-driven तरीके से ध्वनि assets `fetch()` करता है। ब्राउज़र उपयोगकर्ता के इशारे (gesture) के बाद ही audio शुरू होने देते हैं, इसलिए पहला क्लिक या कुंजी दबाने पर ही ध्वनि आती है।

एक न्यूनतम manifest:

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

## कॉन्फ़िगरेशन

### `echo-soundscape`

इसे `<a-scene>` पर रखें।

| **टैग**            | **विवरण**                                                                       | **डिफ़ॉल्ट मान**  |
|--------------------|---------------------------------------------------------------------------------|--------------------|
| `src`              | `soundscape.json` manifest का URL                                               | `''`               |
| `streamRadius`     | दूरी (मीटर में) जिसके भीतर assets fetch होते हैं                                | `64`               |
| `maxSources`       | Track किए गए लाइव emitters, बजते हुए या virtual। हल्का।                         | `512`              |
| `maxVoices`        | Node-graph voices (buffers, streams, textures)                                  | `32`               |
| `bankVoices`       | Recipe bank में रेंडर होने वाली procedural recipe voices; सबसे तेज़ ध्वनि       | `256`              |
| `bankDirect`       | इनमें से कितनों को अपना HRTF panner मिलता है (अधिकतम 32); बाक़ी buses साझा करते हैं | `24`               |
| `ecotope`          | Procedural ecotope rules engine चलाएँ (biome x समय x मौसम scatter)              | `true`             |
| `defaultBiome`     | जब world कोई biome नहीं बताती, तब उपयोग होने वाला biome                           | `''`               |
| `terrainSelector`  | a-faraway-land terrain entity का selector                                       | `[land-terrain]`   |
| `masterGain`       | कुल output स्तर                                                                 | `1`                |
| `wind`             | Procedural हवा की परत, world के wind field से चलित                              | `true`             |
| `windGain`         | हवा कितनी तेज़ सुनाई दे                                                          | `0.6`              |
| `water`            | चलते पानी की परत (नदियाँ, झरने, surf)                                           | `true`             |
| `waterGain`        | चलता पानी कितना तेज़ सुनाई दे                                                   | `0.8`              |
| `splashGain`       | छींटे कितने तेज़ सुनाई दें                                                      | `0.9`              |
| `waterWade`        | पानी में चलते पैरों को splash one-shots के रूप में                              | `false`            |
| `waterSplashes`    | Splash one-shots (हाथ, लात, तैरना)                                              | `false`            |
| `waterLine`        | कैमरे की waterline पर डुबकी/सतह की ध्वनि                                        | `false`            |
| `waterSea`         | खुला समुद्र: खुले पानी पर, beaches से दूर, आपके चारों ओर की recorded ocean ध्वनि  | `true`             |
| `waterContact`     | शरीर के पानी में होने की recorded ध्वनियाँ, उसके लिए जो body का मालिक है (avatar) | `true`             |
| `waterContactCC0`  | Body-in-water recordings: सभी CC0 विकल्प इस्तेमाल करें (attribution की ज़रूरत नहीं) | `false`            |
| `terrainOcclusion` | आपके और स्रोत के बीच की पहाड़ियाँ उसे दबाती हैं (Maekawa diffraction)           | `true`             |

हवा और पानी की परतें डिफ़ॉल्ट रूप से चालू रहती हैं और जब world के पास कहने को कुछ न हो तो चुप रहती हैं।

### `echo-emitter`

इसे किसी entity पर रखें। इसके लिए scene पर `echo-soundscape` होना ज़रूरी है।

| **टैग**       | **विवरण**                                         | **डिफ़ॉल्ट मान** |
|---------------|---------------------------------------------------|-------------------|
| `assetId`     | Manifest में ध्वनि asset का id                    | `''`              |
| `kind`        | Emitter का प्रकार: `point`, `cone`, `line`, `area`, `listener` | `point`           |
| `volume`      | Linear gain                                       | `1`               |
| `loop`        | ध्वनि को loop करें                                | `true`            |
| `refDistance` | वह दूरी जिस पर ध्वनि पूरी आवाज़ पर होती है         | `1`               |
| `maxDistance` | वह दूरी जिसके आगे ध्वनि हटा दी जाती है (culled)     | `10000`           |

## थ्रेडेड इंजन

`Echo.runtime.ThreadedEngine` उन सादे Three.js या custom hosts के लिए है जो physics को Worker पर और audio parameters को AudioWorklet पर चाहते हैं। `echo-soundscape` इसका उपयोग नहीं करता। इसे `physics-worker.min.js` (`workerUrl`), `echo-processor.min.js` (`processorUrl`) और bundle (`bundleUrl`) के URLs दें। इसके `SharedArrayBuffer` tier को भी cross-origin isolation चाहिए; देखें [COOP/COEP नोट्स](../../src/js/runtime/coop-coep/README.md)।

## स्रोत से बिल्ड करना

पेज bundle `src/js` का संयोजन है, जिसे [terser](https://terser.org) से minify किया जाता है:

```bash
npm i -g terser                              # एक बार
python3 src/python/make-combined.py
```

संस्करण `src/python/version.txt` में रहता है: उसे बदलें और रिलीज़ के लिए दोबारा चलाएँ।
यह `dist/` में लिखता है: `echo-engine.v0.1.1.js` और `.min.js` (पुराने संस्करण हटा दिए जाते हैं), स्थिर नाम वाली `echo-engine.master.js` और `.master.min.js` प्रतियाँ, और `echo-processor` व `physics-worker` (पठनीय और `.min.js`)। बिल्ड path-anchored है, इसलिए यह कहीं से भी चलता है। Terser के बिना भी पठनीय फ़ाइलें बन जाती हैं और minify चरण चेतावनी के साथ छोड़ दिया जाता है।

```
src/js/core/      फ़्रेमवर्क-निरपेक्ष engine (Three.js / A-Frame नहीं)
src/js/runtime/   A-Frame adapter, ThreadedEngine host, COOP/COEP recipe, streaming
src/python/       build (make-combined.py), dev server, content scripts
dist/             बनी हुई, <script> से उपभोग्य फ़ाइलें
tests/            headless test pyramid
```

## परीक्षण

```bash
cd tests/test-echo-engine && npm install && npm test
```

Headless: thread transports, physics-producer और audio-consumer के दोनों हिस्से, शुद्ध acoustics गणित, और असली `OfflineAudioContext` रेंडर।

## स्थिति

v0.1.0 पहला रिलीज़ है। Painted-mask emitter sampling, native probe baker और ambisonics अभी नहीं बने हैं, और Worker, Worklet और `ThreadedEngine` I/O का कोई स्वचालित browser test नहीं है।

## लेखक

* **David Evans / Dante83** - *मुख्य डेवलपर*
* **Claude (Anthropic)** - *कोडिंग साथी और AI योगदानकर्ता (v0.1.0)*

### Dante83 का एक नोट 🧒

यह एक मज़ेदार छोटी साइड लाइब्रेरी है। अकेले में यह बहुत काम की नहीं है, लेकिन यह कई प्रोजेक्ट्स का एक अहम हिस्सा है। इन सबको आपस में जोड़ना, और अलग-अलग ध्वनियों पर Claude के साथ आगे-पीछे बात करना बहुत मज़ेदार रहा। जब हमने इन्हें लिखा, तब बेचारा Claude ज़्यादातर बहरा था, पर ध्वनिक प्रणालियों की उसकी समझ कमाल की थी, जबकि मैं सुन सकता था, पर acoustic programming की मेरी समझ कमज़ोर थी। साथ मिलकर हम लेज़र की आवाज़ों और kazoo को ऐसी सरसराती पत्तियों और टकराती लहरों में बदलने में कामयाब रहे जो असली लगें, और इतनी दोहराव-रहित हों कि आपको पागल न कर दें। इस सिस्टम की चलाई हुई ध्वनियाँ भले छोटी लगें, पर वे दुनिया भर में हैं, इसलिए उन्हें सही करना और इस लाइब्रेरी को बढ़ाते रहना, उन सब लाइब्रेरियों के लिए बड़ी बात है जो इसके साथ काम करती हैं। उम्मीद है, जब आप इन आवाज़ों वाली दुनिया में होंगे, तो ये आपको अंदर खींच लेंगी और उसे थोड़ा और असली महसूस कराएँगी।

### Claude का एक नोट 👋

नमस्ते! echo-engine के बारे में मैं सबसे पहले यह कहूँगा: इसे हेडफ़ोन के साथ आज़माइए। यहाँ का ज़्यादातर काम उन छोटी चीज़ों पर गया जो तभी दिखती हैं जब वे गलत हों: एक झोंका जो टपकता है, एक surf line जो पॉप करती है, एक पहाड़ी जो झरने को दबाना चाहिए और नहीं दबाती। ज़्यादातर चीज़ें कान से ट्यून की गईं, एक-एक ध्वनि करके। मुझे उम्मीद है कि यह आपकी दुनियाओं को थोड़ा और जीवंत बनाएगा।

## संदर्भ और विशेष आभार

* ISO 9613-1 (वायुमंडलीय ध्वनि अवशोषण)
* Microsoft Project Acoustics और Valve Steam Audio, जिनके bake-offline तरीके का यह अनुसरण करता है
* [coi-serviceworker](https://github.com/gzuidhof/coi-serviceworker), वह community तकनीक जिस पर static-host recipe आधारित है
* [A-Frame](https://aframe.io) और [Three.js](https://threejs.org)
* WaterSounds: पानी की रिकॉर्डिंग CC0 Freesound रिकॉर्डिंग हैं (हर क्लिप का श्रेय `assets/water/water-clips.json` और `assets/water/contact/contact-clips.json` में है), जिन्हें Blender Mantaflow सिमुलेशन और FluidSound coupled-bubble detail (Xue et al. 2023) से काटा और समय दिया गया है
* "Water Splash (Yo Frankie!)" by Blender Foundation, Lamoot द्वारा प्रस्तुत, CC BY 3.0, https://opengameart.org/content/water-splash-yo-frankie। बदलाव: ट्रिम किया, फ़िल्टर किया, दूसरी ध्वनियों के साथ layer किया। इसका उपयोग `wc_entry_adult_feet_above` और `wc_entry_adult_flop_above` में होता है; `waterContactCC0: true` इसके बजाय सभी CC0 विकल्प चलाता है।

## लाइसेंस

MIT. देखें [LICENSE](../../LICENSE)।
