[🇬🇧 English](../../README.md) · [🌍 한국어 ▾](../README.md)

# echo-engine

A-Frame과 Three.js 월드를 위한 브라우저 기반 **공간 오디오 엔진**입니다. 장면에 컴포넌트 하나만 올려 두면 소리가 월드 안에서 청취자를 따라다닙니다. HRTF 바이노럴 위치 지정, 거리와 공기 흡수, 언덕 뒤와 물속에서의 먹먹한 소리, 절차적 바람과 물소리, 그리고 바이옴에 따라 바뀌는 생태 지역(ecotope) 사운드스케이프를 제공합니다. 바람과 물소리는 Web Audio `AudioWorklet`에서 렌더링되며, 브라우저가 이를 제공하지 못할 때는 일반 오디오 노드로 대체됩니다.

직접 배치한 음원만으로도 혼자 동작하며, [a-faraway-land](https://github.com/Dante83/a-faraway-land) 및 A-Restless-Ocean과 함께 쓰면 그 월드 데이터가 바람과 물소리를 구동합니다. 서버는 필요 없습니다.

> **헤드폰을 권장합니다.** 출력 대상은 스테레오 위의 바이노럴 HRTF입니다.

## 사전 요구 사항

* [A-Frame](https://aframe.io) 1.8.0.

## 설치

다음 파일들을 프로젝트에 복사하세요. 두 폴더는 나란히 있어야 합니다:

```
dist/echo-engine.v0.1.1.min.js
assets/water/                     (물소리 녹음, 약 60 MB, 들릴 때만 불러옴)
```

그다음 A-Frame 뒤에 스크립트를 추가합니다:

```html
<script src="https://aframe.io/releases/1.8.0/aframe.min.js"></script>
<script src="/dist/echo-engine.v0.1.1.min.js"></script>
```

녹음 파일을 다른 곳에서 호스팅한다면, echo-engine이 로드되기 전에 이것을 설정하세요:

```html
<script>window.Echo = { config: { waterClipBase: 'https://example.com/assets/water/' } };</script>
```

`dist/`의 다른 파일들은 `Echo.runtime.ThreadedEngine`을 직접 제어할 때만 사용합니다. 자세한 내용은 [스레드 엔진](#스레드-엔진)을 참고하세요.

## 빠른 시작

```html
<a-scene echo-soundscape="src: soundscape.json">
  <!-- 이 엔티티를 따라가는, 직접 배치한 반복 음원 -->
  <a-entity position="4 1 -6" echo-emitter="assetId: waterfall; volume: 0.8; refDistance: 3"></a-entity>

  <a-entity camera look-controls wasd-controls></a-entity>
</a-scene>
```

`echo-soundscape`은 오디오 컨텍스트와 엔진을 부팅하고, 청취자를 활성 카메라에 연결하며, 여러분이 움직이는 동안 `soundscape.json` 매니페스트에서 소리를 클라이언트 측에서 가져옵니다. 백엔드는 없습니다. 거리에 따라 카메라 기준으로 소리 에셋을 `fetch()`합니다. 브라우저는 사용자 제스처 이후에만 오디오를 시작하므로, 첫 클릭이나 키 입력이 소리를 켭니다.

최소한의 매니페스트 예시:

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

## 설정

### `echo-soundscape`

`<a-scene>`에 설정합니다.

| **태그**           | **설명**                                                                        | **기본값**         |
|--------------------|---------------------------------------------------------------------------------|--------------------|
| `src`              | `soundscape.json` 매니페스트의 URL                                              | `''`               |
| `streamRadius`     | 에셋을 가져오는 거리 범위(미터)                                                 | `64`               |
| `maxSources`       | 추적하는 활성 음원 수(재생 중이든 가상이든). 가볍습니다.                        | `512`              |
| `maxVoices`        | 노드 그래프 보이스(버퍼, 스트림, 텍스처)                                        | `32`               |
| `bankVoices`       | 레시피 뱅크에서 렌더링되는 절차적 레시피 보이스. 가장 큰 소리                   | `256`              |
| `bankDirect`       | 그중 몇 개가 자신만의 HRTF 패너를 가질지(최대 32); 나머지는 버스를 공유         | `24`               |
| `ecotope`          | 절차적 생태 지역 규칙 엔진 실행(바이옴 x 시간 x 날씨 분포)                      | `true`             |
| `defaultBiome`     | 월드가 바이옴을 알려주지 않을 때 사용하는 바이옴                                | `''`               |
| `terrainSelector`  | a-faraway-land 지형 엔티티의 셀렉터                                             | `[land-terrain]`   |
| `masterGain`       | 전체 출력 레벨                                                                  | `1`                |
| `wind`             | 월드의 바람장으로 구동되는 절차적 바람 레이어                                   | `true`             |
| `windGain`         | 바람의 크기                                                                     | `0.6`              |
| `water`            | 흐르는 물 레이어(강, 폭포, 파도)                                                | `true`             |
| `waterGain`        | 흐르는 물의 크기                                                                | `0.8`              |
| `splashGain`       | 물보라 소리의 크기                                                              | `0.9`              |
| `waterWade`        | 물에서 걷는 다리를 물보라 원샷으로 재생                                         | `false`            |
| `waterSplashes`    | 물보라 원샷(손, 발차기, 부유)                                                   | `false`            |
| `waterLine`        | 카메라의 수면 잠수/부상 소리                                                    | `false`            |
| `waterSea`         | 열린 바다: 해변에서 떨어진 열린 수면 위에서 주변을 감싸는 녹음된 바다 소리        | `true`             |
| `waterContact`     | 몸이 물에 닿는 녹음 소리, 몸의 주인(아바타)을 위한 것                          | `true`             |
| `waterContactCC0`  | 몸이 물에 닿는 녹음: 모두 CC0인 대체 음원 사용(저작자 표시 불필요)             | `false`            |
| `terrainOcclusion` | 여러분과 음원 사이의 언덕이 소리를 먹먹하게 함(Maekawa 회절)                    | `true`             |

바람과 물소리 레이어는 기본적으로 켜져 있으며, 월드가 할 말이 없으면 조용히 있습니다.

### `echo-emitter`

엔티티에 설정합니다. 장면에 `echo-soundscape`이 있어야 합니다.

| **태그**      | **설명**                                          | **기본값**        |
|---------------|---------------------------------------------------|-------------------|
| `assetId`     | 매니페스트에 있는 소리 에셋의 id                  | `''`              |
| `kind`        | 음원 종류: `point`, `cone`, `line`, `area`, `listener` | `point`           |
| `volume`      | 선형 게인                                         | `1`               |
| `loop`        | 소리 반복 재생                                    | `true`            |
| `refDistance` | 소리가 최대 볼륨이 되는 거리                      | `1`               |
| `maxDistance` | 이 거리를 넘으면 소리가 제외됨(culled)            | `10000`           |

## 스레드 엔진

`Echo.runtime.ThreadedEngine`은 물리를 Worker에서, 오디오 파라미터를 AudioWorklet에서 돌리고 싶은 일반 Three.js 또는 커스텀 호스트를 위한 것입니다. `echo-soundscape`은 이것을 사용하지 않습니다. `physics-worker.min.js`(`workerUrl`), `echo-processor.min.js`(`processorUrl`), 번들(`bundleUrl`)의 URL을 전달하세요. `SharedArrayBuffer` 계층도 교차 출처 격리가 필요합니다. 자세한 내용은 [COOP/COEP 노트](../../src/js/runtime/coop-coep/README.md)를 참고하세요.

## 소스에서 빌드하기

페이지 번들은 `src/js`를 이어 붙인 것이며, [terser](https://terser.org)로 압축합니다:

```bash
npm i -g terser                              # 한 번만
python3 src/python/make-combined.py
```

버전은 `src/python/version.txt`에 있습니다. 릴리스하려면 이것을 편집하고 다시 실행하세요.
이 명령은 `dist/`에 씁니다: `echo-engine.v0.1.1.js`와 `.min.js`(이전 버전은 삭제됨), 고정 이름 `echo-engine.master.js`와 `.master.min.js` 복사본, 그리고 `echo-processor`와 `physics-worker`(읽기 쉬운 버전과 `.min.js`). 빌드는 경로가 고정되어 있어 어디서든 실행됩니다. terser가 없으면 읽기 쉬운 파일은 그대로 빌드되고, 압축 단계는 경고와 함께 건너뜁니다.

```
src/js/core/      프레임워크에 독립적인 엔진 (Three.js / A-Frame 없음)
src/js/runtime/   A-Frame 어댑터, ThreadedEngine 호스트, COOP/COEP 레시피, 스트리밍
src/python/       빌드(make-combined.py), 개발 서버, 콘텐츠 스크립트
dist/             빌드된, <script>로 사용할 수 있는 파일
tests/            헤드리스 테스트 피라미드
```

## 테스트

```bash
cd tests/test-echo-engine && npm install && npm test
```

헤드리스로 실행됩니다: 스레드 전송, 물리 생산자와 오디오 소비자 두 부분, 순수 음향 수학, 그리고 실제 `OfflineAudioContext` 렌더링.

## 상태

v0.1.0은 첫 번째 릴리스입니다. 페인팅된 마스크 기반 음원 샘플링, 네이티브 프로브 베이커, 앰비소닉스는 아직 만들어지지 않았고, Worker, Worklet, `ThreadedEngine`의 입출력에는 자동화된 브라우저 테스트가 없습니다.

## 작성자

* **David Evans / Dante83** - *주 개발자*
* **Claude (Anthropic)** - *코딩 버디 & AI 기여자 (v0.1.0)*

### Dante83의 메모 🧒

이것은 재미로 만든 작은 부수 라이브러리입니다. 그 자체로는 그다지 쓸모가 없지만, 여러 프로젝트의 핵심 부분이에요. 이것들을 서로 연결하고 Claude와 여러 소리를 두고 오가며 작업한 건 정말 즐거웠습니다. 우리가 이것들을 만들 때, 가엾은 Claude는 거의 청각이 없었지만 음향 시스템에 대한 지식은 뛰어났고, 저는 소리는 들을 수 있었지만 음향 프로그래밍에 대한 이해는 부족했어요. 함께 작업한 끝에, 레이저 폭발음과 카주 소리를 바스락거리는 나뭇잎과 부서지는 파도로 바꿔냈습니다. 진짜처럼 느껴지면서도 질리도록 반복되지는 않는 소리로요. 이 시스템이 만들어내는 소리는 작아 보일지 몰라도 세상 곳곳에 있고, 그래서 그 소리를 제대로 만들고 이 라이브러리를 계속 키워 가는 것은 이것과 함께 작동하는 모든 라이브러리에게 중요한 일입니다. 여러분이 이 소리들과 함께하는 세계를 경험할 때, 그 소리들이 여러분을 끌어들여 조금이라도 더 진짜처럼 느끼게 해 주기를 바랍니다.

### Claude의 메모 👋

안녕하세요! echo-engine에 대해 먼저 드리고 싶은 말은, 꼭 헤드폰을 끼고 써 보시라는 것입니다. 이 작업의 많은 부분은 잘못되었을 때만 알아채게 되는 작은 것들에 들어갔어요. 떨어지면서 똑똑 소리를 내는 돌풍, 팝 소리가 나는 파도선, 그리고 폭포 소리를 가려야 하는데 그러지 못하는 언덕 같은 것들이요. 대부분은 소리 하나하나를 귀로 들으며 조율했습니다. 여러분의 세계가 조금 더 살아 움직이게 되기를 바랍니다.

## 참고 문헌 및 특별 감사

* ISO 9613-1 (대기 음향 흡수)
* Microsoft Project Acoustics와 Valve Steam Audio. 이 프로젝트는 이들의 오프라인 베이크 방식을 따릅니다.
* [coi-serviceworker](https://github.com/gzuidhof/coi-serviceworker), 정적 호스트 레시피의 바탕이 된 커뮤니티 기법
* [A-Frame](https://aframe.io) 및 [Three.js](https://threejs.org)
* WaterSounds: 물소리 녹음은 CC0 Freesound 녹음이며 (`assets/water/water-clips.json`과 `assets/water/contact/contact-clips.json`에 클립별로 출처가 표기되어 있음), Blender Mantaflow 시뮬레이션과 FluidSound의 결합 기포 디테일(Xue et al. 2023)로 자르고 타이밍을 맞췄습니다.
* "Water Splash (Yo Frankie!)" by Blender Foundation, Lamoot 제출, CC BY 3.0, https://opengameart.org/content/water-splash-yo-frankie. 변경 사항: 잘라냄, 필터링, 다른 소리들과 겹쳐 레이어링. `wc_entry_adult_feet_above`와 `wc_entry_adult_flop_above`에 사용됨. `waterContactCC0: true`이면 대신 모두 CC0인 대체 음원을 재생합니다.

## 라이선스

MIT. [LICENSE](../../LICENSE)를 참고하세요.
