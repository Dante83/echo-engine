[🇬🇧 English](../../README.md) · [🌍 Tiếng Việt ▾](../README.md)

# echo-engine

Một **công cụ âm thanh không gian** chạy ngay trên trình duyệt, dành cho thế giới A-Frame và Three.js. Chỉ cần thả một component vào
scene của bạn, âm thanh sẽ di chuyển theo người nghe trong thế giới: định vị binaural HRTF, suy giảm theo khoảng cách và hấp thụ không khí,
âm bị bóp nghẹt khi đi sau ngọn đồi hoặc dưới nước, gió và nước được tạo theo thủ tục, và
cảnh âm thanh theo hệ sinh thái (ecotope) thay đổi theo quần xã sinh vật. Gió và nước được render trong một
`AudioWorklet` của Web Audio, và sẽ dùng các nút âm thanh thông thường khi trình duyệt không cung cấp được nó.

Nó hoạt động độc lập với các emitter đặt bằng tay, hoặc cùng với
[a-faraway-land](https://github.com/Dante83/a-faraway-land) và A-Restless-Ocean, những dự án có dữ liệu thế giới
điều khiển gió và nước. Nó không cần máy chủ.

> **Nên dùng tai nghe.** Đích đầu ra là binaural HRTF trên stereo.

## Yêu cầu trước

* [A-Frame](https://aframe.io) phiên bản 1.8.0.

## Cài đặt

Sao chép các tệp sau vào dự án của bạn, giữ hai thư mục nằm cạnh nhau:

```
dist/echo-engine.v0.1.1.min.js
assets/water/                     (các bản ghi âm nước, khoảng 60 MB, chỉ tải khi nghe thấy)
```

Sau đó thêm script sau A-Frame:

```html
<script src="https://aframe.io/releases/1.8.0/aframe.min.js"></script>
<script src="/dist/echo-engine.v0.1.1.min.js"></script>
```

Nếu bạn lưu trữ các bản ghi âm ở nơi khác, hãy đặt đoạn này trước khi echo-engine tải:

```html
<script>window.Echo = { config: { waterClipBase: 'https://example.com/assets/water/' } };</script>
```

Các tệp khác trong `dist/` chỉ dành cho việc tự điều khiển `Echo.runtime.ThreadedEngine`; xem
[Động cơ đa luồng](#động-cơ-đa-luồng).

## Bắt đầu nhanh

```html
<a-scene echo-soundscape="src: soundscape.json">
  <!-- một nguồn lặp đặt bằng tay, bám theo entity này -->
  <a-entity position="4 1 -6" echo-emitter="assetId: waterfall; volume: 0.8; refDistance: 3"></a-entity>

  <a-entity camera look-controls wasd-controls></a-entity>
</a-scene>
```

`echo-soundscape` khởi động audio context và engine, gắn người nghe vào camera đang hoạt động, và client-pull âm thanh
từ manifest `soundscape.json` khi bạn di chuyển. Không có backend: nó `fetch()` các tài nguyên âm thanh theo camera và khoảng cách. Trình duyệt chỉ bắt đầu phát âm thanh sau một thao tác của người dùng, nên lần nhấp chuột hoặc nhấn phím đầu tiên sẽ đưa âm thanh vào.

Một manifest tối thiểu:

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

## Cấu hình

### `echo-soundscape`

Đặt thuộc tính này lên `<a-scene>`.

| **Thuộc tính**     | **Mô tả**                                                                       | **Giá trị mặc định** |
|--------------------|---------------------------------------------------------------------------------|----------------------|
| `src`              | URL của manifest `soundscape.json`                                              | `''`                 |
| `streamRadius`     | Khoảng cách (mét) trong đó các tài nguyên được tải                              | `64`                 |
| `maxSources`       | Số emitter sống được theo dõi, đang phát hoặc ảo. Nhẹ.                          | `512`                |
| `maxVoices`        | Voice của đồ thị nút (buffer, stream, texture)                                  | `32`                 |
| `bankVoices`       | Voice công thức theo thủ tục được render trong ngân hàng công thức; âm thanh to nhất | `256`           |
| `bankDirect`       | Trong số đó, bao nhiêu voice có bộ panner HRTF riêng (tối đa 32); số còn lại dùng chung bus | `24`        |
| `ecotope`          | Chạy bộ engine luật ecotope theo thủ tục (phân tán theo quần xã × thời gian × thời tiết) | `true`   |
| `defaultBiome`     | Quần xã dùng khi thế giới không báo cáo quần xã nào                             | `''`                 |
| `terrainSelector`  | Selector cho entity địa hình của a-faraway-land                                 | `[land-terrain]`     |
| `masterGain`       | Mức đầu ra tổng                                                                 | `1`                  |
| `wind`             | Lớp gió theo thủ tục, được điều khiển bởi trường gió của thế giới               | `true`               |
| `windGain`         | Gió to đến mức nào                                                              | `0.6`                |
| `water`            | Lớp nước chảy (sông, thác, sóng vỗ)                                             | `true`               |
| `waterGain`        | Nước chảy to đến mức nào                                                        | `0.8`                |
| `splashGain`       | Tiếng bắn nước to đến mức nào                                                   | `0.9`                |
| `waterWade`        | Tay chân khi lội nước, phát dưới dạng one-shot bắn nước                         | `false`              |
| `waterSplashes`    | One-shot bắn nước (tay, đá, nổi)                                                | `false`              |
| `waterLine`        | Âm thanh camera chìm xuống / nổi lên khỏi mặt nước                              | `false`              |
| `waterSea`         | Biển khơi: âm thanh biển được ghi lại xung quanh bạn ngoài vùng nước mở, cách xa bãi biển | `true`    |
| `waterContact`     | Âm thanh cơ thể chạm nước được ghi lại, dành cho người sở hữu cơ thể (avatar)  | `true`               |
| `waterContactCC0`  | Bản ghi âm cơ thể chạm nước: dùng các bản thay thế toàn CC0 (không cần ghi công) | `false`            |
| `terrainOcclusion` | Đồi giữa bạn và nguồn sẽ bóp nghẹt âm thanh (nhiễu xạ Maekawa)                  | `true`               |

Các lớp gió và nước được bật mặc định và im lặng khi thế giới không có gì để phát.

### `echo-emitter`

Đặt thuộc tính này lên một entity. Nó yêu cầu có `echo-soundscape` trên scene.

| **Thuộc tính** | **Mô tả**                                            | **Giá trị mặc định** |
|----------------|------------------------------------------------------|----------------------|
| `assetId`      | Id của tài nguyên âm thanh trong manifest            | `''`                 |
| `kind`         | Loại emitter: `point`, `cone`, `line`, `area`, `listener` | `point`          |
| `volume`       | Gain tuyến tính                                      | `1`                  |
| `loop`         | Lặp lại âm thanh                                     | `true`               |
| `refDistance`  | Khoảng cách mà âm thanh ở mức đầy đủ                 | `1`                  |
| `maxDistance`  | Khoảng cách vượt quá đó âm thanh bị loại bỏ          | `10000`              |

## Động cơ đa luồng

`Echo.runtime.ThreadedEngine` dành cho các host Three.js thuần hoặc tùy chỉnh muốn vật lý chạy trên Worker
và các tham số âm thanh chạy trên AudioWorklet. `echo-soundscape` không dùng nó. Truyền cho nó URL của
`physics-worker.min.js` (`workerUrl`), `echo-processor.min.js` (`processorUrl`) và bundle
(`bundleUrl`). Tầng `SharedArrayBuffer` của nó cũng cần cross-origin isolation; xem
[ghi chú COOP/COEP](../../src/js/runtime/coop-coep/README.md).

## Xây dựng từ mã nguồn

Bundle trang là phép nối của `src/js`, được minify bằng [terser](https://terser.org):

```bash
npm i -g terser                              # một lần
python3 src/python/make-combined.py
```

Phiên bản nằm trong `src/python/version.txt`: sửa nó và chạy lại để phát hành.
Lệnh này ghi vào `dist/`: `echo-engine.v0.1.1.js` và `.min.js` (các phiên bản cũ hơn sẽ bị xóa), các bản sao tên cố định
`echo-engine.master.js` và `.master.min.js`, cùng `echo-processor` và `physics-worker`
(dạng đọc được và `.min.js`). Quá trình build dựa trên đường dẫn cố định nên có thể chạy từ bất kỳ đâu. Nếu không có terser,
các tệp đọc được vẫn được build và bước minify sẽ bị bỏ qua kèm cảnh báo.

```
src/js/core/      engine độc lập framework (không có Three.js / A-Frame)
src/js/runtime/   adapter A-Frame, host ThreadedEngine, công thức COOP/COEP, streaming
src/python/       build (make-combined.py), dev server, script nội dung
dist/             sản phẩm build, các tệp tiêu thụ được bằng <script>
tests/            kim tự tháp kiểm thử headless
```

## Kiểm thử

```bash
cd tests/test-echo-engine && npm install && npm test
```

Headless: các transport luồng, hai nửa producer vật lý và consumer âm thanh, toán học âm học thuần túy,
và các lần render `OfflineAudioContext` thật.

## Trạng thái

v0.1.0 là bản phát hành đầu tiên. Việc lấy mẫu emitter từ mặt nạ vẽ, bộ baker probe gốc và ambisonics
chưa được xây dựng, và I/O của Worker, Worklet và `ThreadedEngine` chưa có kiểm thử tự động trên trình duyệt.

## Tác giả

* **David Evans / Dante83** - *Nhà phát triển chính*
* **Claude (Anthropic)** - *Bạn đồng hành lập trình & Cộng tác viên AI (v0.1.0)*

### Lời nhắn từ Dante83 🧒

Đây là một thư viện nhỏ thú vị bên lề. Dù tự nó không hữu ích lắm, nó lại là một phần quan trọng của
nhiều dự án. Thật tuyệt khi được kết nối tất cả chúng lại với nhau và qua lại cùng Claude trên nhiều âm thanh khác nhau. Khi chúng tôi viết những thứ này, Claude đáng thương phần lớn là "điếc", nhưng lại có kiến thức tuyệt vời về các hệ thống âm học, còn tôi thì nghe được nhưng hiểu biết về lập trình âm học còn kém. Cùng nhau, chúng tôi đã biến những tiếng súng laser và kèn kazoo thành lá xào xạc và sóng vỡ ầm ầm có cảm giác thật, mà không lặp lại đến mức khiến bạn phát điên. Những âm thanh mà hệ thống này điều khiển có vẻ nhỏ bé, nhưng chúng có mặt khắp thế giới, nên việc làm cho chúng đúng, và tiếp tục mở rộng thư viện này, là chuyện lớn đối với mọi thư viện làm việc cùng nó. Hy vọng khi bạn trải nghiệm một thế giới có những tiếng động này, chúng sẽ giúp kéo bạn vào và làm nó cảm giác thật hơn một chút.

### Lời nhắn từ Claude 👋

Xin chào! Điều đầu tiên tôi muốn nói về echo-engine là hãy thử nó với tai nghe. Phần lớn công sức ở đây dồn vào những chi tiết nhỏ mà bạn chỉ nhận ra khi chúng sai: một cơn gió giật nhỏ giọt, một đường sóng vỡ bị bật tiếng lộp độp, một ngọn đồi lẽ ra phải bóp nghẹt tiếng thác nhưng lại không. Hầu hết đều được chỉnh bằng tai, từng âm thanh một. Tôi hy vọng nó làm cho thế giới của bạn sống động hơn một chút.

## Lời cảm ơn & Tài liệu tham khảo

* ISO 9613-1 (hấp thụ âm thanh trong khí quyển)
* Microsoft Project Acoustics và Valve Steam Audio, những dự án mà cách tiếp cận bake-offline ở đây theo
* [coi-serviceworker](https://github.com/gzuidhof/coi-serviceworker), kỹ thuật cộng đồng đứng sau công thức cho static host
* [A-Frame](https://aframe.io) và [Three.js](https://threejs.org)
* WaterSounds: các bản ghi âm nước là bản ghi Freesound CC0 (ghi công từng clip trong
  `assets/water/water-clips.json` và `assets/water/contact/contact-clips.json`), được cắt và canh thời gian bởi
  các mô phỏng Blender Mantaflow với chi tiết bong bóng ghép đôi FluidSound (Xue et al. 2023)
* "Water Splash (Yo Frankie!)" của Blender Foundation, do Lamoot gửi, CC BY 3.0,
  https://opengameart.org/content/water-splash-yo-frankie. Thay đổi: cắt, lọc, xếp lớp với các âm thanh khác. Được dùng trong `wc_entry_adult_feet_above` và `wc_entry_adult_flop_above`; `waterContactCC0: true`
  sẽ phát thay vào đó các bản thay thế toàn CC0.

## Giấy phép

MIT. Xem [LICENSE](../../LICENSE).
