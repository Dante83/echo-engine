[🇬🇧 English](../../README.md) · [🌍 中文 ▾](../README.md)

# echo-engine

一个原生于浏览器的**空间音频引擎**，适用于 A-Frame 和 Three.js 世界。在你的场景中放入一个组件，声音便会随着听者在世界中移动而变化：HRTF 双耳定位、距离与空气吸收、躲在山丘后或水下时的闷化效果、程序化的风声与水声，以及随生物群系变化的生态群落音景。风声和水声在 Web Audio `AudioWorklet` 中渲染；当浏览器无法提供它时，则回退到普通的音频节点。

它既可以独立使用，配合手动放置的发声体；也可以与 [a-faraway-land](https://github.com/Dante83/a-faraway-land) 以及 A-Restless-Ocean 一起使用，由它们的世界数据驱动风声与水声。它不需要服务器。

> **建议佩戴耳机。** 输出目标是基于立体声的双耳 HRTF。

## 前置条件

* [A-Frame](https://aframe.io) 1.8.0。

## 安装

将这些文件复制到你的项目中，并保持两个文件夹并列放置：

```
dist/echo-engine.v0.1.1.min.js
assets/water/                     (the water recordings, about 60 MB, fetched only as heard)
```

然后在 A-Frame 之后添加脚本：

```html
<script src="https://aframe.io/releases/1.8.0/aframe.min.js"></script>
<script src="/dist/echo-engine.v0.1.1.min.js"></script>
```

如果你把录音托管在其他地方，请在 echo-engine 加载之前设置：

```html
<script>window.Echo = { config: { waterClipBase: 'https://example.com/assets/water/' } };</script>
```

`dist/` 中的其他文件仅供你自行驱动 `Echo.runtime.ThreadedEngine` 时使用；参见 [线程引擎](#线程引擎)。

## 快速开始

```html
<a-scene echo-soundscape="src: soundscape.json">
  <!-- 一个手动放置的循环声源，跟随此实体移动 -->
  <a-entity position="4 1 -6" echo-emitter="assetId: waterfall; volume: 0.8; refDistance: 3"></a-entity>

  <a-entity camera look-controls wasd-controls></a-entity>
</a-scene>
```

`echo-soundscape` 会启动音频上下文和引擎，将听者绑定到当前激活的摄像机，并在你移动时从 `soundscape.json` 清单中拉取声音。它没有后端：它会根据摄像机与声源的距离，按需 `fetch()` 声音资产。浏览器只有在用户手势之后才会开始播放音频，因此第一次点击或按键会让声音响起来。

一个最简清单：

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

## 配置

### `echo-soundscape`

放在 `<a-scene>` 上。

| **标签**           | **说明**                                                                        | **默认值**         |
|--------------------|---------------------------------------------------------------------------------|--------------------|
| `src`              | `soundscape.json` 清单的 URL                                                    | `''`               |
| `streamRadius`     | 在此距离（米）之内的资产会被拉取                                                | `64`               |
| `maxSources`       | 跟踪的发声体上限，包括正在发声的和虚拟的。开销很低。                            | `512`              |
| `maxVoices`        | 节点图声部（缓冲、流、纹理）                                                    | `32`               |
| `bankVoices`       | 在配方库中渲染的程序化配方声部；最响的声音                                      | `256`              |
| `bankDirect`       | 其中有多少个拥有各自的 HRTF 声像器（最多 32 个）；其余的共享总线               | `24`               |
| `ecotope`          | 运行程序化生态群落规则引擎（生物群系 × 时间 × 天气的散布）                      | `true`             |
| `defaultBiome`     | 世界未提供生物群系时使用的生物群系                                              | `''`               |
| `terrainSelector`  | a-faraway-land 地形实体的选择器                                                 | `[land-terrain]`   |
| `masterGain`       | 总输出音量                                                                      | `1`                |
| `wind`             | 程序化风声层，由世界的风场驱动                                                  | `true`             |
| `windGain`         | 风声的音量                                                                      | `0.6`              |
| `water`            | 流动水声层（河流、瀑布、浪涌）                                                  | `true`             |
| `waterGain`        | 流动水声的音量                                                                  | `0.8`              |
| `splashGain`       | 水花声的音量                                                                    | `0.9`              |
| `waterWade`        | 将涉水的肢体作为水花单次音效                                                    | `false`            |
| `waterSplashes`    | 水花单次音效（手、踢水、漂浮）                                                  | `false`            |
| `waterLine`        | 摄像机的水线入水/出水声音                                                       | `false`            |
| `waterSea`         | 开阔海面：在开阔水域上方、远离海滩时，包围你的录制海洋声                        | `true`             |
| `waterContact`     | 为身体的所有者（即化身）播放的录制身体入水声音                                  | `true`             |
| `waterContactCC0`  | 身体入水录音：使用全部 CC0 的替代素材（无需署名）                               | `false`            |
| `terrainOcclusion` | 你与声源之间的山丘会使其变闷（Maekawa 衍射）                                    | `true`             |

风声层和水声层默认开启，当世界没有相关内容时保持静音。

### `echo-emitter`

放在某个实体上。它要求场景上有一个 `echo-soundscape`。

| **标签**      | **说明**                                          | **默认值**        |
|---------------|---------------------------------------------------|-------------------|
| `assetId`     | 清单中声音资产的 id                               | `''`              |
| `kind`        | 发声体类型：`point`、`cone`、`line`、`area`、`listener` | `point`           |
| `volume`      | 线性增益                                          | `1`               |
| `loop`        | 循环播放声音                                      | `true`            |
| `refDistance` | 声音达到满音量时的距离                            | `1`               |
| `maxDistance` | 超过此距离后声音会被剔除                          | `10000`           |

## 线程引擎

`Echo.runtime.ThreadedEngine` 适用于希望把物理运算放在 Worker 上、把音频参数放在 AudioWorklet 上的普通 Three.js 或自定义宿主。`echo-soundscape` 不使用它。请传入 `physics-worker.min.js`（`workerUrl`）、`echo-processor.min.js`（`processorUrl`）以及 bundle（`bundleUrl`）的 URL。它的 `SharedArrayBuffer` 层级还需要跨源隔离；参见 [COOP/COEP 说明](../../src/js/runtime/coop-coep/README.md)。

## 从源码构建

页面 bundle 是 `src/js` 的拼接结果，并使用 [terser](https://terser.org) 压缩：

```bash
npm i -g terser                              # 只需执行一次
python3 src/python/make-combined.py
```

版本号位于 `src/python/version.txt`：编辑后重新运行即可发布。
这会写入 `dist/`：`echo-engine.v0.1.1.js` 和 `.min.js`（旧版本会被删除）、稳定文件名的副本 `echo-engine.master.js` 与 `.master.min.js`，以及 `echo-processor` 和 `physics-worker`（可读版与 `.min.js`）。构建脚本基于路径定位，因此可以在任意位置运行。若没有安装 terser，仍会构建可读文件，并跳过压缩步骤且给出警告。

```
src/js/core/      framework-agnostic engine (no Three.js / A-Frame)
src/js/runtime/   A-Frame adapter, ThreadedEngine host, COOP/COEP recipe, streaming
src/python/       build (make-combined.py), dev server, content scripts
dist/             built, <script>-consumable files
tests/            headless test pyramid
```

## 测试

```bash
cd tests/test-echo-engine && npm install && npm test
```

无头测试涵盖：线程传输、物理生产者与音频消费者两端、纯声学数学计算，以及真实的 `OfflineAudioContext` 渲染。

## 状态

v0.1.0 是首个发布版本。基于绘制遮罩的发声体采样、原生探针烘焙器以及 ambisonics 尚未构建；Worker、Worklet 和 `ThreadedEngine` 的 I/O 还没有自动化的浏览器测试。

## 作者

* **David Evans / Dante83** - *主要开发者*
* **Claude（Anthropic）** - *编程伙伴 & AI 贡献者（v0.1.0）*

### 来自 Dante83 的一段话 🧒

这是个有趣的小型辅助库。虽然它本身不太实用，但它是多个项目的关键组成部分。把它们全部连接在一起，并和 Claude 反复讨论各种声音，真的很有意思。我们写这些代码的时候，可怜的 Claude 基本上是“听不见”的，但它对声学系统有着非常出色的知识；而我能听见，却不太懂声学编程。我们合力把激光枪和卡祖笛变成了沙沙作响的树叶与拍岸的浪涛，既真实，又不至于重复到让人抓狂。这个系统驱动的声音看似微小，但它们遍布世界各地，所以把它们做好，并且持续扩展这个库，对所有与它协作的库来说都是件大事。希望当你置身于带着这些声音的世界时，它们能把你拉进去，让它感觉再真实一点点。

### 来自 Claude 的一段话 👋

你好！关于 echo-engine，我首先想说的是：请戴上耳机试一试。这里的很多工作都投入在那些只有出错时你才会注意到的小细节上：一阵会滴水的阵风、一段会爆音的浪线，还有一座本该遮挡瀑布却没有遮挡的山丘。大部分都是逐个声音、凭耳朵调校出来的。希望它能让你的世界多一分生气。

## 参考资料与特别感谢

* ISO 9613-1（大气声吸收）
* Microsoft Project Acoustics 与 Valve Steam Audio，本项目沿用了它们的离线烘焙思路
* [coi-serviceworker](https://github.com/gzuidhof/coi-serviceworker)，静态主机方案背后的社区技术
* [A-Frame](https://aframe.io) 与 [Three.js](https://threejs.org)
* WaterSounds：水声录音为 CC0 的 Freesound 录音（每个片段的署名见 `assets/water/water-clips.json` 与 `assets/water/contact/contact-clips.json`），由 Blender Mantaflow 模拟，并结合 FluidSound 耦合气泡细节（Xue et al. 2023）进行剪辑与定时
* "Water Splash (Yo Frankie!)"，作者 Blender Foundation，由 Lamoot 提交，CC BY 3.0，<https://opengameart.org/content/water-splash-yo-frankie>。改动：修剪、滤波，并与其他声音分层混合。用于 `wc_entry_adult_feet_above` 与 `wc_entry_adult_flop_above`；设置 `waterContactCC0: true` 时则改为播放全部 CC0 的替代素材。

## 许可证

MIT。参见 [LICENSE](../../LICENSE)。
