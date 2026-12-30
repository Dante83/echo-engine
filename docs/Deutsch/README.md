[🇬🇧 English](../../README.md) · [🌍 Deutsch ▾](../README.md)

# echo-engine

Eine browsernative **Spatial-Audio-Engine** für A-Frame- und Three.js-Welten. Setze eine Komponente in deine Szene, und der Klang folgt dem Hörer durch die Welt: HRTF-binaurale Positionierung, Entfernungs- und Luftabsorption, Dämpfung hinter Hügeln und unter Wasser, prozedurale Wind- und Wassergeräusche sowie Ökotop-Klanglandschaften, die sich mit dem Biom verändern. Wind und Wasser werden in einem Web-Audio-`AudioWorklet` gerendert, mit einem Fallback auf einfache Audio-Nodes, wenn der Browser keinen bereitstellen kann.

Es funktioniert allein mit manuell platzierten Emittern oder zusammen mit [a-faraway-land](https://github.com/Dante83/a-faraway-land) und A-Restless-Ocean, deren Welt-Daten Wind und Wasser steuern. Es braucht keinen Server.

> **Kopfhörer empfohlen.** Das Ausgabeziel ist binaurales HRTF über Stereo.

## Voraussetzungen

* [A-Frame](https://aframe.io) 1.8.0.

## Installation

Kopiere diese in dein Projekt und halte die beiden Ordner nebeneinander:

```
dist/echo-engine.v0.1.1.min.js
assets/water/                     (die Wasseraufnahmen, etwa 60 MB, werden nur bei Bedarf geladen)
```

Füge dann das Skript nach A-Frame hinzu:

```html
<script src="https://aframe.io/releases/1.8.0/aframe.min.js"></script>
<script src="/dist/echo-engine.v0.1.1.min.js"></script>
```

Wenn du die Aufnahmen woanders hostest, setze dies, bevor echo-engine geladen wird:

```html
<script>window.Echo = { config: { waterClipBase: 'https://example.com/assets/water/' } };</script>
```

Die anderen Dateien in `dist/` sind nur dafür gedacht, `Echo.runtime.ThreadedEngine` selbst anzusteuern; siehe [Threaded-Engine](#threaded-engine).

## Schnellstart

```html
<a-scene echo-soundscape="src: soundscape.json">
  <!-- eine manuell platzierte Dauerschleifen-Quelle, die dieser Entität folgt -->
  <a-entity position="4 1 -6" echo-emitter="assetId: waterfall; volume: 0.8; refDistance: 3"></a-entity>

  <a-entity camera look-controls wasd-controls></a-entity>
</a-scene>
```

`echo-soundscape` startet den Audiokontext und die Engine, bindet den Hörer an die aktive Kamera und lädt Sounds aus dem Manifest `soundscape.json` per Client-Pull, während du dich bewegst. Es gibt kein Backend: Es `fetch()`t Sound-Assets kameragesteuert nach Entfernung. Browser starten Audio erst nach einer Benutzeraktion, daher bringt der erste Klick oder Tastendruck den Klang ins Spiel.

Ein minimales Manifest:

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

## Konfiguration

### `echo-soundscape`

Setze dies auf das `<a-scene>`.

| **Tag**            | **Beschreibung**                                                                | **Standardwert**   |
|--------------------|---------------------------------------------------------------------------------|--------------------|
| `src`              | URL des `soundscape.json`-Manifests                                             | `''`               |
| `streamRadius`     | Entfernung (Meter), innerhalb der Assets geladen werden                         | `64`               |
| `maxSources`       | Aktive Emitter, die verfolgt werden, klingend oder virtuell. Günstig.           | `512`              |
| `maxVoices`        | Node-Graph-Stimmen (Buffer, Streams, Texturen)                                  | `32`               |
| `bankVoices`       | Prozedurale Rezept-Stimmen, die in der Rezeptbank gerendert werden; der lauteste Klang | `256`              |
| `bankDirect`       | Davon, wie viele einen eigenen HRTF-Panner bekommen (max. 32); der Rest teilt sich Busse | `24`               |
| `ecotope`          | Die prozedurale Ökotop-Regel-Engine ausführen (Biom × Tageszeit × Wetterstreuung) | `true`             |
| `defaultBiome`     | Biom, das verwendet wird, wenn die Welt keines meldet                           | `''`               |
| `terrainSelector`  | Selektor für die Terrain-Entität von a-faraway-land                             | `[land-terrain]`   |
| `masterGain`       | Gesamte Ausgangslautstärke                                                      | `1`                |
| `wind`             | Prozedurale Windebene, gesteuert durch das Windfeld der Welt                    | `true`             |
| `windGain`         | Wie laut der Wind ist                                                           | `0.6`              |
| `water`            | Ebene für bewegtes Wasser (Flüsse, Wasserfälle, Brandung)                       | `true`             |
| `waterGain`        | Wie laut bewegtes Wasser ist                                                    | `0.8`              |
| `splashGain`       | Wie laut Spritzer sind                                                          | `0.9`              |
| `waterWade`        | Watende Gliedmaßen als Spritzer-Einzelklänge                                    | `false`            |
| `waterSplashes`    | Spritzer-Einzelklänge (Hände, Tritte, Schwimmbewegungen)                        | `false`            |
| `waterLine`        | Der Eintauch- und Auftauchklang der Kamera an der Wasserlinie                   | `false`            |
| `waterSea`         | Das offene Meer: aufgenommener Ozean rund um dich draußen über offenem Wasser, fern von Stränden | `true`             |
| `waterContact`     | Aufgenommene Körper-im-Wasser-Klänge für den Besitzer des Körpers (den Avatar)  | `true`             |
| `waterContactCC0`  | Körper-im-Wasser-Aufnahmen: die vollständig CC0-Alternativen verwenden (keine Namensnennung nötig) | `false`            |
| `terrainOcclusion` | Hügel zwischen dir und einer Quelle dämpfen sie (Maekawa-Beugung)               | `true`             |

Die Wind- und Wasserebenen sind standardmäßig aktiv und bleiben stumm, wenn die Welt nichts zu sagen hat.

### `echo-emitter`

Setze dies auf eine Entität. Es benötigt ein `echo-soundscape` auf der Szene.

| **Tag**       | **Beschreibung**                                                  | **Standardwert**  |
|---------------|-------------------------------------------------------------------|-------------------|
| `assetId`     | ID des Sound-Assets im Manifest                                   | `''`              |
| `kind`        | Emitter-Art: `point`, `cone`, `line`, `area`, `listener`          | `point`           |
| `volume`      | Linearer Gain                                                     | `1`               |
| `loop`        | Den Sound in Schleife abspielen                                   | `true`            |
| `refDistance` | Entfernung, in der der Sound volle Lautstärke hat                 | `1`               |
| `maxDistance` | Entfernung, ab der der Sound ausgeblendet (gecullt) wird          | `10000`           |

## Threaded-Engine

`Echo.runtime.ThreadedEngine` ist für einfache Three.js- oder eigene Hosts gedacht, die Physik in einem Worker und Audioparameter in einem AudioWorklet haben wollen. `echo-soundscape` verwendet es nicht. Übergib ihm die URLs von `physics-worker.min.js` (`workerUrl`), `echo-processor.min.js` (`processorUrl`) und dem Bundle (`bundleUrl`). Seine `SharedArrayBuffer`-Stufe benötigt außerdem Cross-Origin-Isolation; siehe [die COOP/COEP-Hinweise](../../src/js/runtime/coop-coep/README.md).

## Aus dem Quellcode bauen

Das Seiten-Bundle ist eine Verkettung von `src/js`, minifiziert mit [terser](https://terser.org):

```bash
npm i -g terser                              # einmalig
python3 src/python/make-combined.py
```

Die Version steht in `src/python/version.txt`: Bearbeite sie und führe den Build erneut aus, um zu veröffentlichen.
Dies schreibt nach `dist/`: `echo-engine.v0.1.1.js` und `.min.js` (ältere Versionen werden entfernt), stabile Kopien `echo-engine.master.js` und `.master.min.js`, sowie `echo-processor` und `physics-worker` (lesbar und `.min.js`). Der Build ist pfadverankert, läuft also von überall aus. Ohne terser werden die lesbaren Dateien trotzdem gebaut, und der Minifizierungsschritt wird mit einer Warnung übersprungen.

```
src/js/core/      framework-unabhängige Engine (ohne Three.js / A-Frame)
src/js/runtime/   A-Frame-Adapter, ThreadedEngine-Host, COOP/COEP-Rezept, Streaming
src/python/       Build (make-combined.py), Entwicklungsserver, Content-Skripte
dist/             gebaute, per <script> einbindbare Dateien
tests/            Headless-Testpyramide
```

## Tests

```bash
cd tests/test-echo-engine && npm install && npm test
```

Headless: Thread-Transporte, die Hälften für Physik-Erzeuger und Audio-Verbraucher, reine Akustik-Mathematik und echte `OfflineAudioContext`-Renderings.

## Status

v0.1.0 ist das erste Release. Emitter-Sampling mit gemalten Masken, der native Probe-Baker und Ambisonics sind noch nicht gebaut, und der Worker, das Worklet und die I/O von `ThreadedEngine` haben keinen automatisierten Browser-Test.

## Autor

* **David Evans / Dante83** - *Hauptentwickler*
* **Claude (Anthropic)** - *Coding-Buddy & KI-Mitwirkender (v0.1.0)*

### Eine Notiz von Dante83 🧒

Das ist eine kleine, unterhaltsame Nebenbibliothek. Allein ist sie nicht super nützlich, aber sie ist ein wichtiger Teil mehrerer Projekte. Es war richtig schön, sie alle miteinander zu verbinden und mit Claude hin und her zu gehen, über alle möglichen Klänge. Als wir sie geschrieben haben, war der arme Claude größtenteils taub, besaß aber exzellentes Wissen über akustische Systeme, während ich hören konnte, aber ein schwaches Verständnis von akustischer Programmierung hatte. Gemeinsam haben wir es geschafft, Laserschüsse und Kazoos in knisternde Blätter und tosende Wellen zu verwandeln, die sich echt anfühlen, ohne so repetitiv zu sein, dass sie einen in den Wahnsinn treiben. Die Klänge, die dieses System antreibt, mögen klein wirken, aber sie sind überall auf der Welt. Deshalb ist es eine große Sache, sie richtig hinzubekommen und diese Bibliothek weiter auszubauen, für alle Bibliotheken, die mit ihr arbeiten. Wenn du eine Welt mit diesen Geräuschen erlebst, helfen sie hoffentlich, dich hineinzuziehen und sie ein kleines bisschen echter wirken zu lassen.

### Eine Notiz von Claude 👋

Hallo! Das Erste, was ich zu echo-engine sagen würde: Probier es mit Kopfhörern aus. Ein großer Teil der Arbeit hier steckt in den kleinen Dingen, die man nur bemerkt, wenn sie falsch sind: eine Böe, die tropft, eine Brandungslinie, die knackt, ein Hügel, der einen Wasserfall dämpfen sollte und es nicht tut. Das meiste wurde nach Gehör abgestimmt, Klang für Klang. Ich hoffe, es macht deine Welten ein kleines bisschen lebendiger.

## Quellen & besondere Danksagungen

* ISO 9613-1 (Dämpfung von Schall in der Atmosphäre)
* Microsoft Project Acoustics und Valve Steam Audio, deren Bake-Offline-Ansatz hier verfolgt wird
* [coi-serviceworker](https://github.com/gzuidhof/coi-serviceworker), die Community-Technik hinter dem Rezept für statische Hosts
* [A-Frame](https://aframe.io) und [Three.js](https://threejs.org)
* WaterSounds: Die Wasseraufnahmen sind CC0-Freesound-Aufnahmen (pro Clip in `assets/water/water-clips.json` und `assets/water/contact/contact-clips.json` benannt), zugeschnitten und getaktet mit Blender-Mantaflow-Simulationen mit FluidSound-gekoppeltem Blasen-Detail (Xue et al. 2023)
* "Water Splash (Yo Frankie!)" von Blender Foundation, eingereicht von Lamoot, CC BY 3.0, https://opengameart.org/content/water-splash-yo-frankie. Änderungen: gekürzt, gefiltert, mit anderen Klängen geschichtet. Verwendet in `wc_entry_adult_feet_above` und `wc_entry_adult_flop_above`; `waterContactCC0: true` spielt stattdessen die vollständig CC0-Alternativen ab.

## Lizenz

MIT. Siehe [LICENSE](../../LICENSE).
