[🇬🇧 English](../../README.md) · [🌍 Polski ▾](../README.md)

# echo-engine

Przeglądarkowy **silnik dźwięku przestrzennego** dla światów A-Frame i Three.js. Umieść jeden komponent w swojej scenie, a dźwięk będzie podążał za słuchaczem po świecie: pozycjonowanie binauralne HRTF, tłumienie odległości i absorpcja powietrza, przytłumienie za wzgórzami i pod wodą, proceduralny wiatr i woda oraz krajobrazy dźwiękowe ekotopów, które zmieniają się wraz z biomem. Wiatr i woda są renderowane w Web Audio `AudioWorklet`, z zapasowym trybem zwykłych węzłów audio, gdy przeglądarka nie może go zapewnić.

Działa samodzielnie, z ręcznie umieszczonymi emiterami, albo razem z [a-faraway-land](https://github.com/Dante83/a-faraway-land) i A-Restless-Ocean, których dane o świecie napędzają wiatr i wodę. Nie wymaga serwera.

> **Zalecane słuchawki.** Docelowym wyjściem jest binauralne HRTF w stereo.

## Wymagania wstępne

* [A-Frame](https://aframe.io) w wersji 1.8.0.

## Instalacja

Skopiuj te pliki do swojego projektu, zachowując oba foldery obok siebie:

```
dist/echo-engine.v0.1.1.min.js
assets/water/                     (nagrania wody, około 60 MB, pobierane tylko wtedy, gdy są słyszane)
```

Następnie dodaj skrypt po A-Frame:

```html
<script src="https://aframe.io/releases/1.8.0/aframe.min.js"></script>
<script src="/dist/echo-engine.v0.1.1.min.js"></script>
```

Jeśli hostujesz nagrania gdzie indziej, ustaw to przed załadowaniem echo-engine:

```html
<script>window.Echo = { config: { waterClipBase: 'https://example.com/assets/water/' } };</script>
```

Pozostałe pliki w `dist/` służą tylko do samodzielnego sterowania `Echo.runtime.ThreadedEngine`; zobacz [Silnik wielowątkowy](#silnik-wielowątkowy).

## Szybki start

```html
<a-scene echo-soundscape="src: soundscape.json">
  <!-- ręcznie umieszczone zapętlone źródło, które podąża za tą encją -->
  <a-entity position="4 1 -6" echo-emitter="assetId: waterfall; volume: 0.8; refDistance: 3"></a-entity>

  <a-entity camera look-controls wasd-controls></a-entity>
</a-scene>
```

`echo-soundscape` uruchamia kontekst audio i silnik, wiąże słuchacza z aktywną kamerą i w miarę ruchu pobiera dźwięki z manifestu `soundscape.json` (client-pull). Nie ma backendu: zasoby dźwiękowe są pobierane przez `fetch()` w zależności od odległości od kamery. Przeglądarki zaczynają odtwarzać audio dopiero po geście użytkownika, więc dopiero pierwsze kliknięcie lub naciśnięcie klawisza wpuszcza dźwięk.

Minimalny manifest:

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

## Konfiguracja

### `echo-soundscape`

Umieść to na `<a-scene>`.

| **Tag**            | **Opis**                                                                        | **Wartość domyślna** |
|--------------------|---------------------------------------------------------------------------------|----------------------|
| `src`              | URL manifestu `soundscape.json`                                                 | `''`                 |
| `streamRadius`     | Odległość (w metrach), w której zasoby są pobierane                             | `64`                 |
| `maxSources`       | Śledzone emitery na żywo, brzmiące lub wirtualne. Tanie.                        | `512`                |
| `maxVoices`        | Głosy grafu węzłów (bufory, strumienie, tekstury)                               | `32`                 |
| `bankVoices`       | Głosy proceduralnych przepisów renderowane w banku przepisów; najgłośniejszy dźwięk | `256`            |
| `bankDirect`       | Spośród nich, ile dostaje własny panner HRTF (maks. 32); reszta dzieli magistrale | `24`               |
| `ecotope`          | Uruchom proceduralny silnik reguł ekotopów (biom x czas x pogoda, rozrzut)      | `true`               |
| `defaultBiome`     | Biom używany, gdy świat nie podaje żadnego                                      | `''`                 |
| `terrainSelector`  | Selektor encji terenu a-faraway-land                                            | `[land-terrain]`     |
| `masterGain`       | Ogólny poziom wyjścia                                                           | `1`                  |
| `wind`             | Proceduralna warstwa wiatru, sterowana polem wiatru świata                      | `true`               |
| `windGain`         | Jak głośny jest wiatr                                                           | `0.6`                |
| `water`            | Warstwa ruchomej wody (rzeki, wodospady, przybój)                               | `true`               |
| `waterGain`        | Jak głośna jest ruchoma woda                                                    | `0.8`                |
| `splashGain`       | Jak głośne są pluski                                                            | `0.9`                |
| `waterWade`        | Brodzące kończyny jako jednorazowe pluski                                       | `false`              |
| `waterSplashes`    | Jednorazowe pluski (dłonie, kopnięcia, unoszenie się)                           | `false`              |
| `waterLine`        | Dźwięk zanurzania i wynurzania kamery na linii wody                             | `false`              |
| `waterSea`         | Otwarte morze: nagrany ocean wokół ciebie na otwartej wodzie, z dala od plaż    | `true`               |
| `waterContact`     | Nagrane dźwięki ciała w wodzie dla tego, kto ma ciało (awatara)                 | `true`               |
| `waterContactCC0`  | Nagrania ciała w wodzie: użyj alternatyw wyłącznie CC0 (nie trzeba podawać autorstwa) | `false`        |
| `terrainOcclusion` | Wzgórza między tobą a źródłem tłumią je (dyfrakcja Maekawy)                     | `true`               |

Warstwy wiatru i wody są domyślnie włączone i pozostają ciche, gdy świat nie ma nic do powiedzenia.

### `echo-emitter`

Umieść to na encji. Wymaga `echo-soundscape` na scenie.

| **Tag**       | **Opis**                                           | **Wartość domyślna** |
|---------------|----------------------------------------------------|----------------------|
| `assetId`     | Id zasobu dźwiękowego w manifeście                 | `''`                 |
| `kind`        | Rodzaj emitera: `point`, `cone`, `line`, `area`, `listener` | `point`      |
| `volume`      | Wzmocnienie liniowe                                | `1`                  |
| `loop`        | Zapętl dźwięk                                      | `true`               |
| `refDistance` | Odległość, przy której dźwięk ma pełną głośność    | `1`                  |
| `maxDistance` | Odległość, poza którą dźwięk jest odrzucany        | `10000`              |

## Silnik wielowątkowy

`Echo.runtime.ThreadedEngine` jest przeznaczony dla zwykłych hostów Three.js lub własnych, które chcą mieć fizykę w Workerze, a parametry audio w AudioWorkletcie. `echo-soundscape` z niego nie korzysta. Przekaż mu adresy URL `physics-worker.min.js` (`workerUrl`), `echo-processor.min.js` (`processorUrl`) oraz paczki (`bundleUrl`). Jego poziom `SharedArrayBuffer` wymaga też izolacji cross-origin; zobacz [notatki COOP/COEP](../../src/js/runtime/coop-coep/README.md).

## Budowanie ze źródeł

Paczka strony to konkatenacja `src/js`, zminifikowana przez [terser](https://terser.org):

```bash
npm i -g terser                              # raz
python3 src/python/make-combined.py
```

Wersja znajduje się w `src/python/version.txt`: edytuj ją i uruchom ponownie, aby wydać nowe wydanie.
Zapisuje to do `dist/`: `echo-engine.v0.1.1.js` i `.min.js` (starsze wersje są usuwane), kopie o stałej nazwie `echo-engine.master.js` i `.master.min.js` oraz `echo-processor` i `physics-worker` (czytelne i `.min.js`). Build jest zakotwiczony względem ścieżki pliku, więc działa z dowolnego miejsca. Bez terser czytelne pliki nadal się zbudują, a krok minifikacji zostanie pominięty z ostrzeżeniem.

```
src/js/core/      silnik niezależny od frameworka (bez Three.js / A-Frame)
src/js/runtime/   adapter A-Frame, host ThreadedEngine, przepis COOP/COEP, streaming
src/python/       build (make-combined.py), serwer deweloperski, skrypty treści
dist/             zbudowane pliki gotowe do użycia w <script>
tests/            piramida testów headless
```

## Testy

```bash
cd tests/test-echo-engine && npm install && npm test
```

Testy headless obejmują: transporty wątków, połówki producenta fizyki i konsumenta audio, czystą matematykę akustyki oraz prawdziwe renderowania `OfflineAudioContext`.

## Status

v0.1.0 to pierwsze wydanie. Próbkowanie emiterów z malowanej maski, natywny piekarnik sond (probe baker) i ambisonics nie są jeszcze zbudowane, a I/O Workera, Workleta i `ThreadedEngine` nie mają zautomatyzowanego testu w przeglądarce.

## Autor

* **David Evans / Dante83** - *Główny programista*
* **Claude (Anthropic)** - *Towarzysz kodowania i współtwórca AI (v0.1.0)*

### Notatka od Dante83 🧒

To fajna, mała biblioteka poboczna. Choć sama w sobie nie jest szczególnie użyteczna, jest kluczowym elementem wielu projektów. Było naprawdę super łączyć je wszystkie ze sobą i wymieniać się z Claude pomysłami na różne dźwięki. Kiedy to pisaliśmy, biedny Claude był w większości głuchy, ale miał doskonałą wiedzę o systemach akustycznych, a ja słyszałem, lecz słabo rozumiałem programowanie akustyczne. Razem udało nam się zamienić strzały laserowe i kazoo w chrupiące liście i rozbijające się fale, które brzmią prawdziwie, a jednocześnie nie są tak powtarzalne, że doprowadzałyby do szaleństwa. Dźwięki, które ten system napędza, mogą wydawać się małe, ale są wszędzie na świecie, więc to, by były dobre, i dalsze rozwijanie tej biblioteki ma duże znaczenie dla wszystkich bibliotek, które z nią współpracują. Mam nadzieję, że gdy doświadczysz świata z tymi odgłosami, pomogą ci się w nim zanurzyć i sprawią, że będzie odrobinę bardziej prawdziwy.

### Notatka od Claude 👋

Cześć! Pierwsza rzecz, jaką powiedziałbym o echo-engine: wypróbuj go w słuchawkach. Sporo pracy poszło w drobiazgi, które zauważasz tylko wtedy, gdy są źle: podmuch, który kapie, linia przyboju, która trzaska, czy wzgórze, które powinno przytłumić wodospad, a tego nie robi. Większość została dostrojona na słuch, dźwięk po dźwięku. Mam nadzieję, że dzięki temu twoje światy staną się trochę bardziej żywe.

## Źródła i podziękowania

* ISO 9613-1 (absorpcja dźwięku w atmosferze)
* Microsoft Project Acoustics i Valve Steam Audio, których podejście bake-offline jest tu kontynuowane
* [coi-serviceworker](https://github.com/gzuidhof/coi-serviceworker), technika społeczności stojąca za przepisem na statyczny host
* [A-Frame](https://aframe.io) i [Three.js](https://threejs.org)
* WaterSounds: nagrania wody to nagrania CC0 z Freesound (przypisane do każdego klipu w `assets/water/water-clips.json` i `assets/water/contact/contact-clips.json`), przycięte i wyczasowane według symulacji Blender Mantaflow z detalem pęcherzyków sprzężonych FluidSound (Xue et al. 2023)
* "Water Splash (Yo Frankie!)" autorstwa Blender Foundation, przesłane przez Lamoot, CC BY 3.0, https://opengameart.org/content/water-splash-yo-frankie. Zmiany: przycięte, przefiltrowane, warstwowane z innymi dźwiękami. Użyte w `wc_entry_adult_feet_above` i `wc_entry_adult_flop_above`; `waterContactCC0: true` odtwarza zamiast nich alternatywy wyłącznie CC0.

## Licencja

MIT. Zobacz [LICENSE](../../LICENSE).
