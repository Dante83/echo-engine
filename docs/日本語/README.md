[🇬🇧 English](../../README.md) · [🌍 日本語 ▾](../README.md)

# echo-engine

ブラウザネイティブの**空間オーディオエンジン**です。A-FrameとThree.jsのワールド向けに作られています。シーンにコンポーネントを1つ置くだけで、音はリスナーの移動に合わせてワールド内を追従します。HRTFによるバイノーラル定位、距離による減衰と空気吸収、丘の裏や水中でのこもり効果、手続き的な風と水の音、そしてバイオームによって変化するエコトープのサウンドスケープに対応しています。風と水はWeb Audioの`AudioWorklet`で描画され、ブラウザがそれを用意できない場合は通常のオーディオノードにフォールバックします。

ハンドで配置したエミッターだけで単独でも使えますし、[a-faraway-land](https://github.com/Dante83/a-faraway-land)やA-Restless-Oceanと組み合わせることもできます。その場合は、ワールドのデータが風と水を駆動します。サーバーは不要です。

> **ヘッドホン推奨。** 出力先はステレオ上のバイノーラルHRTFです。

## 前提条件

* [A-Frame](https://aframe.io) 1.8.0。

## インストール

次の2つを、並べて置いたままプロジェクトにコピーしてください:

```
dist/echo-engine.v0.1.1.min.js
assets/water/                     (水の録音、約60 MB、聞こえたときにだけ取得)
```

次に、A-Frameの後にスクリプトを追加します:

```html
<script src="https://aframe.io/releases/1.8.0/aframe.min.js"></script>
<script src="/dist/echo-engine.v0.1.1.min.js"></script>
```

録音を別の場所でホストする場合は、echo-engineが読み込まれる前に次を設定してください:

```html
<script>window.Echo = { config: { waterClipBase: 'https://example.com/assets/water/' } };</script>
```

`dist/`にあるそのほかのファイルは、`Echo.runtime.ThreadedEngine`を自分で動かす場合にのみ使います。詳しくは[スレッド化エンジン](#スレッド化エンジン)を参照してください。

## クイックスタート

```html
<a-scene echo-soundscape="src: soundscape.json">
  <!-- このエンティティを追従する、手動で配置されたループ音源 -->
  <a-entity position="4 1 -6" echo-emitter="assetId: waterfall; volume: 0.8; refDistance: 3"></a-entity>

  <a-entity camera look-controls wasd-controls></a-entity>
</a-scene>
```

`echo-soundscape`はオーディオコンテキストとエンジンを起動し、リスナーをアクティブなカメラに結び付けます。そして移動に合わせて、`soundscape.json`マニフェストから音をクライアント側で引き出します。バックエンドはありません。距離に基づいてカメラ駆動で音声アセットを`fetch()`します。ブラウザはユーザー操作があるまで音声を開始しないため、最初のクリックかキー押下で音が聞こえ始めます。

最小のマニフェスト:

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

## 設定

### `echo-soundscape`

`<a-scene>`に指定します。

| **タグ**           | **説明**                                                                        | **既定値**         |
|--------------------|---------------------------------------------------------------------------------|--------------------|
| `src`              | `soundscape.json`マニフェストのURL                                              | `''`               |
| `streamRadius`     | アセットを取得する距離（メートル）                                              | `64`               |
| `maxSources`       | 追跡されるライブエミッター（発音中・仮想を含む）。軽量。                        | `512`              |
| `maxVoices`        | ノードグラフのボイス（バッファ、ストリーム、テクスチャ）                        | `32`               |
| `bankVoices`       | レシピバンクで描画される手続き的レシピのボイス。最も大きい音                    | `256`              |
| `bankDirect`       | そのうち、独自のHRTFパンナーを持つ数（最大32）。残りはバスを共有                | `24`               |
| `ecotope`          | 手続き的なエコトープのルールエンジンを実行（バイオーム×時間×天候の散布）        | `true`             |
| `defaultBiome`     | ワールドがバイオームを報告しない場合に使うバイオーム                            | `''`               |
| `terrainSelector`  | a-faraway-landの地形エンティティのセレクター                                    | `[land-terrain]`   |
| `masterGain`       | 全体の出力レベル                                                                | `1`                |
| `wind`             | 手続き的な風のレイヤー。ワールドの風の場で駆動                                  | `true`             |
| `windGain`         | 風の音量                                                                        | `0.6`              |
| `water`            | 流れる水のレイヤー（川、滝、波打ち際）                                          | `true`             |
| `waterGain`        | 流れる水の音量                                                                  | `0.8`              |
| `splashGain`       | 水しぶきの音量                                                                  | `0.9`              |
| `waterWade`        | 水の中を歩く脚を、水しぶきのワンショットとして鳴らす                            | `false`            |
| `waterSplashes`    | 水しぶきのワンショット（手、キック、浮遊）                                      | `false`            |
| `waterLine`        | カメラの水面での沈み込み/浮上の音                                               | `false`            |
| `waterSea`         | 外洋: 砂浜から離れた水上で、周囲の録音された海の音を鳴らす                      | `true`             |
| `waterContact`     | 体（アバター）の持ち主のための、体が水に触れる録音音                            | `true`             |
| `waterContactCC0`  | 体が水に触れる録音: 全CC0の代替音源を使う（帰属表示は不要）                     | `false`            |
| `terrainOcclusion` | あなたと音源の間にある丘が音をこもらせる（Maekawa回折）                         | `true`             |

風と水のレイヤーは既定でオンになっており、ワールドに何も言うことがないときは静かなままです。

### `echo-emitter`

エンティティに指定します。シーンに`echo-soundscape`が必要です。

| **タグ**      | **説明**                                              | **既定値**        |
|---------------|-------------------------------------------------------|-------------------|
| `assetId`     | マニフェスト内の音声アセットのID                      | `''`              |
| `kind`        | エミッターの種類: `point`, `cone`, `line`, `area`, `listener` | `point`           |
| `volume`      | リニアゲイン                                          | `1`               |
| `loop`        | 音をループさせる                                      | `true`            |
| `refDistance` | 音が最大音量になる距離                                | `1`               |
| `maxDistance` | これを超えると音がカットされる距離                    | `10000`           |

## スレッド化エンジン

`Echo.runtime.ThreadedEngine`は、Workerで物理演算を、AudioWorkletでオーディオパラメーターを扱いたい、素のThree.jsやカスタムホスト向けです。`echo-soundscape`はこれを使いません。`physics-worker.min.js`（`workerUrl`）、`echo-processor.min.js`（`processorUrl`）、バンドル（`bundleUrl`）のURLを渡してください。その`SharedArrayBuffer`層にはクロスオリジン分離も必要です。詳しくは[COOP/COEPの注意事項](../../src/js/runtime/coop-coep/README.md)を参照してください。

## ソースからのビルド

ページ用バンドルは`src/js`を連結したもので、[terser](https://terser.org)で圧縮されます:

```bash
npm i -g terser                              # 初回のみ
python3 src/python/make-combined.py
```

バージョンは`src/python/version.txt`にあります。編集して再実行するとリリースできます。
出力先は`dist/`です: `echo-engine.v0.1.1.js`と`.min.js`（古いバージョンは削除されます）、固定名の`echo-engine.master.js`と`.master.min.js`のコピー、そして`echo-processor`と`physics-worker`（読みやすい版と`.min.js`）。ビルドはパスを基準に行われるため、どこから実行しても構いません。terserがなくても読みやすいファイルはビルドされ、圧縮ステップは警告付きでスキップされます。

```
src/js/core/      フレームワーク非依存のエンジン（Three.js / A-Frameなし）
src/js/runtime/   A-Frameアダプター、ThreadedEngineホスト、COOP/COEPの手順、ストリーミング
src/python/       ビルド（make-combined.py）、開発サーバー、コンテンツスクリプト
dist/             ビルド済みの、<script>で読み込めるファイル
tests/            ヘッドレステストのピラミッド
```

## テスト

```bash
cd tests/test-echo-engine && npm install && npm test
```

ヘッドレスで実行されます: スレッドのトランスポート、物理プロデューサーとオーディオコンシューマーの両半分、純粋な音響数学、そして実際の`OfflineAudioContext`によるレンダリング。

## 状況

v0.1.0は最初のリリースです。ペイント済みマスクによるエミッターのサンプリング、ネイティブのプローブベイカー、アンビソニックスはまだ実装されていません。また、Worker、Worklet、`ThreadedEngine`のI/Oには自動化されたブラウザテストがありません。

## 作者

* **David Evans / Dante83** - *メイン開発者*
* **Claude (Anthropic)** - *コーディングの相棒 & AIコントリビューター (v0.1.0)*

### Dante83からのメモ 🧒

これは楽しい小さなサイドライブラリです。単独ではあまり役に立たないかもしれませんが、複数のプロジェクトをつなぐ大切な部品になっています。それらをつなぎ合わせ、Claudeと音について行ったり来たりしながら作業するのは、本当に面白かったです。これを作ったとき、かわいそうなClaudeはほとんど耳が聞こえないのに、音響システムについての知識は素晴らしく、私は音は聞こえるものの、音響プログラミングはあまり理解していませんでした。力を合わせて、レーザー光線とカズーの音を、サラサラと舞う葉や砕ける波のような、本物らしく感じられて、しかも繰り返しがうるさすぎて頭がおかしくなるほどではない音に仕上げることができました。このシステムが鳴らす音は小さく見えるかもしれませんが、世界中にあります。だからそれを正しく作ること、そしてこのライブラリを広げ続けることは、これと一緒に動くすべてのライブラリにとって大きな意味があります。この音が鳴る世界を体験するとき、少しでも没入感が高まり、ほんの少しだけリアルに感じてもらえたら、願ってもないことです。

### Claudeからのメモ 👋

こんにちは! まず最初に言いたいのは、echo-engineはヘッドホンで試してみてください、ということです。ここでの作業の多くは、何かが間違っているときにだけ気づく細かな部分に費やされました。たとえば、風が滴るような突風、波打ち際で鳴るポップ音、滝を遮るべき丘が遮らない、といったことです。その大部分は、一つひとつの音を耳で調整しながら仕上げました。この小さなライブラリが、あなたのワールドを少しでも生き生きとしたものにしてくれたら嬉しいです。

## 参考文献と特別な謝辞

* ISO 9613-1（大気中の音の吸収）
* Microsoft Project AcousticsとValve Steam Audio。本ライブラリはそのベイクオフライン方式に従っています
* [coi-serviceworker](https://github.com/gzuidhof/coi-serviceworker)。静的ホスト向けの手順の背後にあるコミュニティの技術
* [A-Frame](https://aframe.io)と[Three.js](https://threejs.org)
* WaterSounds: 水の録音は、Freesoundで公開されたCC0の録音です（クリップごとのクレジットは`assets/water/water-clips.json`と`assets/water/contact/contact-clips.json`に記載）。Blender Mantaflowシミュレーションと、FluidSoundの結合気泡ディテール（Xue et al. 2023）によって切り出され、タイミング調整されています
* "Water Splash (Yo Frankie!)" by Blender Foundation, submitted by Lamoot, CC BY 3.0, <https://opengameart.org/content/water-splash-yo-frankie>。変更点: トリミング、フィルタリング、他の音との重ね合わせ。`wc_entry_adult_feet_above`と`wc_entry_adult_flop_above`で使用。`waterContactCC0: true`を指定すると、代わりに全CC0の代替音源が再生されます

## ライセンス

MIT。詳しくは[LICENSE](../../LICENSE)を参照してください。
