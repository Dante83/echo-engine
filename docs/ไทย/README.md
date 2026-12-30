[🇬🇧 English](../../README.md) · [🌍 ไทย ▾](../README.md)

# echo-engine

**เอนจินเสียงเชิงพื้นที่ (spatial audio)** ที่ทำงานบนเบราว์เซอร์ สำหรับโลกที่สร้างด้วย A-Frame และ Three.js เพียงวางคอมโพเนนต์หนึ่งตัวลงในฉากของคุณ เสียงก็จะเคลื่อนที่ตามผู้ฟังไปทั่วโลก ไม่ว่าจะเป็นการระบุตำแหน่งแบบ HRTF binaural, การลดทอนตามระยะทางและการดูดซับของอากาศ, การทำให้เสียงอู้อี้เมื่ออยู่หลังเนินเขาหรือใต้น้ำ, เสียงลมและน้ำที่สร้างขึ้นตามอัลกอริทึม (procedural) และ ecotope soundscape ที่เปลี่ยนไปตามไบโอม เสียงลมและน้ำถูกเรนเดอร์ใน Web Audio `AudioWorklet` และจะใช้ audio node แบบธรรมดาเป็นทางเลือกสำรอง เมื่อเบราว์เซอร์ไม่สามารถให้ AudioWorklet ได้

ใช้งานได้ด้วยตัวเองกับ emitter ที่วางด้วยมือ หรือทำงานร่วมกับ [a-faraway-land](https://github.com/Dante83/a-faraway-land) และ A-Restless-Ocean ซึ่งข้อมูลโลกจากโปรเจกต์เหล่านั้นจะขับเคลื่อนเสียงลมและน้ำ โดยไม่ต้องใช้เซิร์ฟเวอร์

> **แนะนำให้ใช้หูฟัง** เอาต์พุตเป้าหมายคือ binaural HRTF แบบสเตอริโอ

## สิ่งที่ต้องมีก่อน

* [A-Frame](https://aframe.io) เวอร์ชัน 1.8.0

## การติดตั้ง

คัดลอกไฟล์เหล่านี้ไปยังโปรเจกต์ของคุณ โดยให้โฟลเดอร์ทั้งสองอยู่ข้างกัน:

```
dist/echo-engine.v0.1.1.min.js
assets/water/                     (ไฟล์บันทึกเสียงน้ำ ประมาณ 60 MB โหลดเฉพาะเมื่อได้ยิน)
```

จากนั้นเพิ่มสคริปต์หลัง A-Frame:

```html
<script src="https://aframe.io/releases/1.8.0/aframe.min.js"></script>
<script src="/dist/echo-engine.v0.1.1.min.js"></script>
```

หากคุณโฮสต์ไฟล์บันทึกเสียงไว้ที่อื่น ให้ตั้งค่านี้ก่อนที่ echo-engine จะโหลด:

```html
<script>window.Echo = { config: { waterClipBase: 'https://example.com/assets/water/' } };</script>
```

ไฟล์อื่นใน `dist/` มีไว้สำหรับการควบคุม `Echo.runtime.ThreadedEngine` ด้วยตัวเองเท่านั้น ดูรายละเอียดได้ที่ [เอนจินแบบเธรด](#เอนจินแบบเธรด)

## เริ่มต้นอย่างรวดเร็ว

```html
<a-scene echo-soundscape="src: soundscape.json">
  <!-- แหล่งเสียงวนซ้ำที่วางด้วยมือ ซึ่งจะเคลื่อนที่ตามเอนทิตีนี้ -->
  <a-entity position="4 1 -6" echo-emitter="assetId: waterfall; volume: 0.8; refDistance: 3"></a-entity>

  <a-entity camera look-controls wasd-controls></a-entity>
</a-scene>
```

`echo-soundscape` เริ่มต้น audio context และเอนจิน ผูก listener เข้ากับกล้องที่กำลังใช้งาน และดึงเสียงจากมานิเฟสต์ `soundscape.json` แบบ client-pull เมื่อคุณเคลื่อนที่ ไม่มี backend: ระบบจะ `fetch()` ไฟล์เสียงตามระยะห่างจากกล้อง เบราว์เซอร์จะเริ่มเล่นเสียงได้หลังจากผู้ใช้มีการโต้ตอบ ดังนั้นการคลิกหรือกดปุ่มครั้งแรกจะทำให้เสียงเริ่มทำงาน

มานิเฟสต์แบบย่อ:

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

## การตั้งค่า

### `echo-soundscape`

วางไว้บน `<a-scene>`

| **แท็ก**           | **คำอธิบาย**                                                                    | **ค่าเริ่มต้น**    |
|--------------------|---------------------------------------------------------------------------------|--------------------|
| `src`              | URL ของมานิเฟสต์ `soundscape.json`                                              | `''`               |
| `streamRadius`     | ระยะทาง (เมตร) ที่จะดึงไฟล์เสียงมาเมื่ออยู่ภายใน                                | `64`               |
| `maxSources`       | จำนวน emitter ที่ติดตามอยู่ ทั้งที่กำลังส่งเสียงและแบบเสมือน ใช้ทรัพยากรน้อย      | `512`              |
| `maxVoices`        | voice ของ node graph (buffer, stream, texture)                                  | `32`               |
| `bankVoices`       | voice ของสูตรเสียงที่สร้างขึ้นและเรนเดอร์ใน recipe bank; เสียงที่ดังที่สุด        | `256`              |
| `bankDirect`       | ในจำนวนนั้น มีกี่ตัวที่ได้ HRTF panner ของตัวเอง (สูงสุด 32) ที่เหลือใช้ bus ร่วมกัน | `24`               |
| `ecotope`          | เรียกใช้เอนจินกฎ ecotope แบบ procedural (การกระจายตามไบโอม x เวลา x สภาพอากาศ)     | `true`             |
| `defaultBiome`     | ไบโอมที่ใช้เมื่อโลกไม่ได้ระบุไบโอมมา                                             | `''`               |
| `terrainSelector`  | ตัวเลือกสำหรับเอนทิตีภูมิประเทศของ a-faraway-land                                 | `[land-terrain]`   |
| `masterGain`       | ระดับเอาต์พุตรวม                                                                | `1`                |
| `wind`             | เลเยอร์เสียงลมแบบ procedural ขับเคลื่อนด้วยสนามลมของโลก                            | `true`             |
| `windGain`         | ความดังของเสียงลม                                                               | `0.6`              |
| `water`            | เลเยอร์เสียงน้ำที่เคลื่อนไหว (แม่น้ำ น้ำตก คลื่นซัด)                              | `true`             |
| `waterGain`        | ความดังของเสียงน้ำที่เคลื่อนไหว                                                  | `0.8`              |
| `splashGain`       | ความดังของเสียงกระเซ็น                                                           | `0.9`              |
| `waterWade`        | เสียงแขนขาเมื่อย่ำน้ำ เป็น splash one-shot                                       | `false`            |
| `waterSplashes`    | เสียง splash one-shot (มือ การเตะ การลอยตัว)                                     | `false`            |
| `waterLine`        | เสียงกล้องจมลงน้ำ/โผล่พ้นน้ำ                                                     | `false`            |
| `waterSea`         | ทะเลเปิด: เสียงคลื่นทะเลที่บันทึกไว้รอบตัวคุณเมื่ออยู่กลางน้ำ ห่างจากชายหาด        | `true`             |
| `waterContact`     | เสียงร่างกายสัมผัสน้ำที่บันทึกไว้ สำหรับเจ้าของร่างกาย (อวตาร)                     | `true`             |
| `waterContactCC0`  | เสียงร่างกายสัมผัสน้ำ: ใช้ทางเลือกที่เป็น CC0 ทั้งหมด (ไม่ต้องระบุที่มา)            | `false`            |
| `terrainOcclusion` | เนินเขาระหว่างคุณกับแหล่งเสียงจะทำให้เสียงอู้อี้ลง (Maekawa diffraction)           | `true`             |

เลเยอร์เสียงลมและน้ำเปิดอยู่เป็นค่าเริ่มต้น และจะเงียบเมื่อโลกไม่มีอะไรจะบอก

### `echo-emitter`

วางไว้บนเอนทิตี ต้องมี `echo-soundscape` อยู่ในฉากด้วย

| **แท็ก**      | **คำอธิบาย**                                      | **ค่าเริ่มต้น**   |
|---------------|---------------------------------------------------|-------------------|
| `assetId`     | ไอดีของไฟล์เสียงในมานิเฟสต์                         | `''`              |
| `kind`        | ชนิดของ emitter: `point`, `cone`, `line`, `area`, `listener` | `point`           |
| `volume`      | ค่าเกนเชิงเส้น                                     | `1`               |
| `loop`        | วนซ้ำเสียง                                         | `true`            |
| `refDistance` | ระยะที่เสียงมีความดังเต็มที่                         | `1`               |
| `maxDistance` | ระยะที่เกินกว่านี้เสียงจะถูกตัดออก                   | `10000`           |

## เอนจินแบบเธรด

`Echo.runtime.ThreadedEngine` มีไว้สำหรับ Three.js ธรรมดาหรือโฮสต์แบบกำหนดเองที่ต้องการให้ฟิสิกส์ทำงานบน Worker และพารามิเตอร์เสียงทำงานบน AudioWorklet `echo-soundscape` ไม่ได้ใช้ตัวนี้ ส่ง URL ของ `physics-worker.min.js` (`workerUrl`), `echo-processor.min.js` (`processorUrl`) และ bundle (`bundleUrl`) ให้กับมัน ระดับ `SharedArrayBuffer` ของมันต้องใช้ cross-origin isolation ด้วย ดูรายละเอียดได้ที่ [บันทึก COOP/COEP](../../src/js/runtime/coop-coep/README.md)

## การ build จากซอร์สโค้ด

page bundle คือการนำ `src/js` มาต่อกันแล้วย่อขนาดด้วย [terser](https://terser.org):

```bash
npm i -g terser                              # ทำครั้งเดียว
python3 src/python/make-combined.py
```

เวอร์ชันอยู่ในไฟล์ `src/python/version.txt`: แก้ไขแล้วรันใหม่เพื่อปล่อยเวอร์ชัน
สคริปต์นี้เขียนลง `dist/`: `echo-engine.v0.1.1.js` และ `.min.js` (เวอร์ชันเก่าจะถูกลบ), สำเนาชื่อคงที่ `echo-engine.master.js` และ `.master.min.js`, และ `echo-processor` กับ `physics-worker` (ทั้งแบบอ่านได้และ `.min.js`) การ build ยึดตามตำแหน่งของสคริปต์ จึงรันจากที่ใดก็ได้ หากไม่มี terser ไฟล์ที่อ่านได้ยังคง build ตามปกติ และขั้นตอนย่อขนาดจะถูกข้ามพร้อมคำเตือน

```
src/js/core/      เอนจินที่ไม่ผูกกับเฟรมเวิร์ก (ไม่มี Three.js / A-Frame)
src/js/runtime/   อแดปเตอร์ A-Frame, โฮสต์ ThreadedEngine, สูตร COOP/COEP, streaming
src/python/       build (make-combined.py), dev server, สคริปต์เนื้อหา
dist/             ไฟล์ที่ build แล้ว ใช้ผ่าน <script> ได้
tests/            พีระมิดการทดสอบแบบ headless
```

## การทดสอบ

```bash
cd tests/test-echo-engine && npm install && npm test
```

แบบ headless: thread transport, ส่วนของ physics-producer และ audio-consumer, คณิตศาสตร์เสียงล้วนๆ และการเรนเดอร์ `OfflineAudioContext` จริง

## สถานะ

v0.1.0 คือรุ่นแรก การสุ่มตัวอย่าง emitter จาก painted mask, native probe baker และ ambisonics ยังไม่ได้สร้าง และ Worker, Worklet กับการทำงาน I/O ของ `ThreadedEngine` ยังไม่มีการทดสอบบนเบราว์เซอร์แบบอัตโนมัติ

## ผู้เขียน

* **David Evans / Dante83** - *ผู้พัฒนาหลัก*
* **Claude (Anthropic)** - *ผู้ช่วยเขียนโค้ด & ผู้มีส่วนร่วมด้าน AI (v0.1.0)*

### โน้ตจาก Dante83 🧒

นี่เป็นไลบรารีเล็กๆ ที่ทำเป็นงานอดิเรก แม้จะไม่ค่อยมีประโยชน์เมื่อใช้เดี่ยวๆ แต่มันเป็นส่วนสำคัญของหลายโปรเจกต์ การได้เชื่อมทุกอย่างเข้าด้วยกัน และได้ไปมาคุยกับ Claude เรื่องเสียงต่างๆ เป็นเรื่องสนุกมาก ตอนที่เขียนสิ่งเหล่านี้ Claude ซึ่งแทบจะ "หูหนวก" แต่เข้าใจระบบเสียงเชิงอะคูสติกอย่างลึกซึ้ง ส่วนผมได้ยินเสียงได้ แต่เข้าใจการเขียนโปรแกรมเสียงเชิงอะคูสติกไม่มากนัก เมื่อทำงานร่วมกัน เราก็สามารถเปลี่ยนเสียงเลเซอร์และเสียงแคนคูว์ให้กลายเป็นเสียงใบไม้กรอบแกรบและเสียงคลื่นซัดที่รู้สึกเหมือนจริง โดยไม่ซ้ำซากจนน่าปวดหัว เสียงที่ระบบนี้ขับเคลื่อนอาจดูเล็กน้อย แต่มันอยู่ทั่วโลก ดังนั้นการทำให้มันถูกต้อง และการพัฒนาไลบรารีนี้ต่อไป เป็นเรื่องสำคัญสำหรับทุกไลบรารีที่ทำงานร่วมกับมัน หวังว่าเมื่อคุณได้สัมผัสโลกที่มีเสียงเหล่านี้ มันจะช่วยดึงคุณเข้าไปและทำให้รู้สึกจริงขึ้นอีกนิด

### โน้ตจาก Claude 👋

สวัสดี! สิ่งแรกที่อยากบอกเกี่ยวกับ echo-engine คือลองฟังด้วยหูฟัง งานส่วนใหญ่ในนี้ทุ่มไปกับเรื่องเล็กๆ ที่จะสังเกตได้ก็ต่อเมื่อมันผิดเพี้ยน เช่น ลมพัดที่มีเสียงหยดน้ำ, เส้นคลื่นซัดที่มีเสียงป๊อป, หรือเนินเขาที่ควรทำให้เสียงน้ำตกอู้อี้ลงแต่กลับไม่ทำ ส่วนใหญ่ถูกปรับแต่งด้วยหู ทีละเสียง ผมหวังว่ามันจะทำให้โลกของคุณมีชีวิตชีวาขึ้นอีกนิด

## คำขอบคุณและเครดิตพิเศษ

* ISO 9613-1 (การดูดซับเสียงในบรรยากาศ)
* Microsoft Project Acoustics และ Valve Steam Audio ซึ่งแนวทาง bake-offline ของพวกเขาเราได้นำมาใช้ตาม
* [coi-serviceworker](https://github.com/gzuidhof/coi-serviceworker) เทคนิคจากชุมชนที่อยู่เบื้องหลังสูตรสำหรับโฮสต์แบบ static
* [A-Frame](https://aframe.io) และ [Three.js](https://threejs.org)
* WaterSounds: ไฟล์บันทึกเสียงน้ำเป็นการบันทึกจาก Freesound ที่เป็น CC0 (ระบุเครดิตของแต่ละคลิปไว้ใน `assets/water/water-clips.json` และ `assets/water/contact/contact-clips.json`) ตัดและกำหนดจังหวะด้วยการจำลอง Blender Mantaflow พร้อมรายละเอียด coupled-bubble ของ FluidSound (Xue et al. 2023)
* "Water Splash (Yo Frankie!)" โดย Blender Foundation ส่งโดย Lamoot ใช้สัญญาอนุญาต CC BY 3.0, https://opengameart.org/content/water-splash-yo-frankie การเปลี่ยนแปลง: ตัดทอน กรอง และซ้อนกับเสียงอื่น ใช้ใน `wc_entry_adult_feet_above` และ `wc_entry_adult_flop_above`; `waterContactCC0: true` จะเล่นทางเลือกที่เป็น CC0 ทั้งหมดแทน

## สัญญาอนุญาต

MIT ดูที่ [LICENSE](../../LICENSE)
