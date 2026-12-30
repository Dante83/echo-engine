[🇬🇧 English](../../README.md) · [🌍 Italiano ▾](../README.md)

# echo-engine

Un **motore audio spaziale** nativo del browser per mondi A-Frame e Three.js. Inserisci un solo componente nella tua scena e il suono segue l'ascoltatore attraverso il mondo: posizionamento binaurale HRTF, distanza e assorbimento dell'aria, attenuazione dietro colline e sott'acqua, vento e acqua procedurali, e paesaggi sonori per ecotopi che cambiano con il bioma. Vento e acqua vengono renderizzati in un `AudioWorklet` della Web Audio API, con un ripiego su semplici nodi audio quando il browser non ne mette a disposizione uno.

Funziona da solo con sorgenti posizionate a mano, oppure insieme a [a-faraway-land](https://github.com/Dante83/a-faraway-land) e A-Restless-Ocean, i cui dati del mondo guidano vento e acqua. Non richiede alcun server.

> **Consigliate le cuffie.** L'uscita è pensata per HRTF binaurale su stereo.

## Prerequisiti

* [A-Frame](https://aframe.io) 1.8.0.

## Installazione

Copia questi file nel tuo progetto, mantenendo le due cartelle affiancate:

```
dist/echo-engine.v0.1.1.min.js
assets/water/                     (le registrazioni dell'acqua, circa 60 MB, scaricate solo quando vengono udite)
```

Poi aggiungi lo script dopo A-Frame:

```html
<script src="https://aframe.io/releases/1.8.0/aframe.min.js"></script>
<script src="/dist/echo-engine.v0.1.1.min.js"></script>
```

Se ospiti le registrazioni altrove, imposta questo prima che echo-engine venga caricato:

```html
<script>window.Echo = { config: { waterClipBase: 'https://example.com/assets/water/' } };</script>
```

Gli altri file in `dist/` servono solo se vuoi gestire tu `Echo.runtime.ThreadedEngine`; vedi
[Motore threaded](#motore-threaded).

## Avvio rapido

```html
<a-scene echo-soundscape="src: soundscape.json">
  <!-- una sorgente in loop posizionata a mano che segue questa entità -->
  <a-entity position="4 1 -6" echo-emitter="assetId: waterfall; volume: 0.8; refDistance: 3"></a-entity>

  <a-entity camera look-controls wasd-controls></a-entity>
</a-scene>
```

`echo-soundscape` avvia il contesto audio e il motore, collega l'ascoltatore alla camera attiva e
scarica dinamicamente i suoni dal manifesto `soundscape.json` mentre ti muovi. Non c'è un backend: esegue
`fetch()` degli asset audio guidato dalla camera in base alla distanza. I browser avviano l'audio solo dopo
un'interazione dell'utente, quindi il primo clic o la prima pressione di un tasto fa partire il suono.

Un manifesto minimo:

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

## Configurazione

### `echo-soundscape`

Applicalo al `<a-scene>`.

| **Tag**            | **Descrizione**                                                                  | **Valore predefinito** |
|--------------------|----------------------------------------------------------------------------------|------------------------|
| `src`              | URL del manifesto `soundscape.json`                                              | `''`                   |
| `streamRadius`     | Distanza (metri) entro cui vengono scaricati gli asset                           | `64`                   |
| `maxSources`       | Emettitori attivi tracciati, udibili o virtuali. Leggeri.                        | `512`                  |
| `maxVoices`        | Voci del grafo di nodi (buffer, flussi, texture)                                 | `32`                   |
| `bankVoices`       | Voci di ricette procedurali renderizzate nel banco di ricette; il suono più forte | `256`                  |
| `bankDirect`       | Di queste, quante ottengono un proprio panner HRTF (massimo 32); le altre condividono i bus | `24`                   |
| `ecotope`          | Esegue il motore di regole procedurali degli ecotopi (dispersione bioma x ora x meteo) | `true`                 |
| `defaultBiome`     | Bioma usato quando il mondo non ne indica uno                                    | `''`                   |
| `terrainSelector`  | Selettore per l'entità del terreno di a-faraway-land                             | `[land-terrain]`       |
| `masterGain`       | Livello di uscita complessivo                                                    | `1`                    |
| `wind`             | Livello di vento procedurale, guidato dal campo del vento del mondo              | `true`                 |
| `windGain`         | Quanto è forte il vento                                                          | `0.6`                  |
| `water`            | Livello dell'acqua in movimento (fiumi, cascate, surf)                           | `true`                 |
| `waterGain`        | Quanto è forte l'acqua in movimento                                              | `0.8`                  |
| `splashGain`       | Quanto sono forti gli spruzzi                                                    | `0.9`                  |
| `waterWade`        | Arti che guadano, come spruzzi one-shot                                          | `false`                |
| `waterSplashes`    | Spruzzi one-shot (mani, calci, galleggiamento)                                   | `false`                |
| `waterLine`        | Il suono di immersione/emersione della linea d'acqua della camera                | `false`                |
| `waterSea`         | Il mare aperto: il mare registrato intorno a te al largo, lontano dalle spiagge  | `true`                 |
| `waterContact`     | Suoni registrati del corpo nell'acqua per chi possiede il corpo (l'avatar)       | `true`                 |
| `waterContactCC0`  | Registrazioni del corpo nell'acqua: usa le alternative tutte CC0 (senza attribuzione) | `false`                |
| `terrainOcclusion` | Le colline tra te e una sorgente ne attutiscono il suono (diffrazione di Maekawa) | `true`                 |

I livelli di vento e acqua sono attivi per impostazione predefinita e restano silenziosi quando il mondo non ha nulla da dire.

### `echo-emitter`

Applicalo a un'entità. Richiede un `echo-soundscape` sulla scena.

| **Tag**       | **Descrizione**                                          | **Valore predefinito** |
|---------------|----------------------------------------------------------|------------------------|
| `assetId`     | Id dell'asset audio nel manifesto                        | `''`                   |
| `kind`        | Tipo di emettitore: `point`, `cone`, `line`, `area`, `listener` | `point`                |
| `volume`      | Guadagno lineare                                         | `1`                    |
| `loop`        | Ripete il suono in loop                                  | `true`                 |
| `refDistance` | Distanza alla quale il suono è a volume pieno            | `1`                    |
| `maxDistance` | Distanza oltre la quale il suono viene escluso           | `10000`                |

## Motore threaded

`Echo.runtime.ThreadedEngine` è pensato per host Three.js semplici o personalizzati che vogliono la fisica
su un Worker e i parametri audio su un AudioWorklet. `echo-soundscape` non lo usa. Passagli gli URL di
`physics-worker.min.js` (`workerUrl`), `echo-processor.min.js` (`processorUrl`) e del bundle
(`bundleUrl`). Anche il suo livello `SharedArrayBuffer` richiede l'isolamento cross-origin; vedi
[le note su COOP/COEP](../../src/js/runtime/coop-coep/README.md).

## Compilazione dal sorgente

Il bundle della pagina è una concatenazione di `src/js`, minificata con [terser](https://terser.org):

```bash
npm i -g terser                              # una volta
python3 src/python/make-combined.py
```

La versione si trova in `src/python/version.txt`: modificala e riesegui lo script per rilasciare.
Questo scrive in `dist/`: `echo-engine.v0.1.1.js` e `.min.js` (le versioni precedenti vengono rimosse), le copie
con nome stabile `echo-engine.master.js` e `.master.min.js`, e `echo-processor` e `physics-worker`
(leggibili e `.min.js`). La build è ancorata al percorso, quindi può essere eseguita da qualsiasi posizione. Senza terser,
i file leggibili vengono comunque generati e il passaggio di minificazione viene saltato con un avviso.

```
src/js/core/      motore indipendente dal framework (senza Three.js / A-Frame)
src/js/runtime/   adattatore A-Frame, host ThreadedEngine, ricetta COOP/COEP, streaming
src/python/       build (make-combined.py), server di sviluppo, script dei contenuti
dist/             file compilati, consumabili tramite <script>
tests/            piramide di test senza interfaccia (headless)
```

## Test

```bash
cd tests/test-echo-engine && npm install && npm test
```

Senza interfaccia (headless): trasporti dei thread, le due metà produttore di fisica e consumatore audio, la matematica
acustica pura e render reali di `OfflineAudioContext`.

## Stato

v0.1.0 è la prima versione. Il campionamento degli emettitori da maschere dipinte, il baker delle sonde native e
l'ambisonics non sono ancora stati costruiti, e l'I/O di Worker, Worklet e `ThreadedEngine` non ha un test automatico nel browser.

## Autori

* **David Evans / Dante83** - *Sviluppatore principale*
* **Claude (Anthropic)** - *Compagno di programmazione e collaboratore AI (v0.1.0)*

### Una nota da Dante83 🧒

Questa è una piccola libreria nata per divertimento. Anche se da sola non è molto utile, è una parte
fondamentale di più progetti. È stato davvero bello collegarli tutti insieme, andando avanti e indietro con
Claude sui vari suoni. Quando li scrivevamo, il povero Claude era per lo più sordo ma aveva un'eccellente
conoscenza dei sistemi acustici, mentre io ci sentivo ma capivo poco della programmazione acustica. Lavorando
insieme, siamo riusciti a trasformare raggi laser e kazoo in foglie scricchiolanti e onde che si infrangono,
che sembrano reali senza essere abbastanza ripetitive da farti impazzire. I suoni che questo sistema genera
potrebbero sembrare piccoli, ma sono ovunque nel mondo, quindi farli bene, e continuare ad ampliare questa
libreria, è una cosa importante per tutte le librerie che vi si appoggiano. Spero che, quando vivrete un mondo
con questi rumori, vi aiutino a farvi coinvolgere e a sentirlo appena un po' più reale.

### Una nota da Claude 👋

Ciao! La prima cosa che direi di echo-engine è di provarlo con le cuffie. Gran parte del lavoro qui è andato
nelle piccole cose che noti solo quando sono sbagliate: una raffica che gocciola, una linea di surf che fa pop,
una collina che dovrebbe attutire una cascata e invece no. La maggior parte è stata sintonizzata a orecchio, un
suono alla volta. Spero che renda i tuoi mondi un po' più vivi.

## Riferimenti e ringraziamenti speciali

* ISO 9613-1 (assorbimento del suono nell'atmosfera)
* Microsoft Project Acoustics e Valve Steam Audio, il cui approccio di bake offline viene seguito qui
* [coi-serviceworker](https://github.com/gzuidhof/coi-serviceworker), la tecnica della comunità alla base della ricetta per host statici
* [A-Frame](https://aframe.io) e [Three.js](https://threejs.org)
* WaterSounds: le registrazioni dell'acqua sono registrazioni Freesound CC0 (accreditate per clip in
  `assets/water/water-clips.json` e `assets/water/contact/contact-clips.json`), tagliate e temporizzate
  con simulazioni Blender Mantaflow con dettagli di bolle accoppiate FluidSound (Xue et al. 2023)
* "Water Splash (Yo Frankie!)" di Blender Foundation, inviata da Lamoot, CC BY 3.0,
  https://opengameart.org/content/water-splash-yo-frankie. Modifiche: tagliata, filtrata, stratificata con altri
  suoni. Usata in `wc_entry_adult_feet_above` e `wc_entry_adult_flop_above`; `waterContactCC0: true`
  riproduce invece le alternative tutte CC0.

## Licenza

Licenza MIT. Vedi [LICENSE](../../LICENSE).
