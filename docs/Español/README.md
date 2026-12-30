[🇬🇧 English](../../README.md) · [🌍 Español ▾](../README.md)

# echo-engine

Un **motor de audio espacial** nativo del navegador para mundos de A-Frame y Three.js. Coloca un solo componente en tu escena y el sonido sigue al oyente a través del mundo: posicionamiento binaural HRTF, distancia y absorción del aire, amortiguación detrás de colinas y bajo el agua, viento y agua procedurales, y paisajes sonoros ecotópicos que cambian con el bioma. El viento y el agua se renderizan en un `AudioWorklet` de Web Audio, con un respaldo a nodos de audio simples cuando el navegador no puede ofrecer uno.

Funciona por sí solo con emisores colocados a mano, o junto con [a-faraway-land](https://github.com/Dante83/a-faraway-land) y A-Restless-Ocean, cuyos datos del mundo impulsan el viento y el agua. No necesita servidor.

> **Se recomienda usar auriculares.** La salida está pensada para HRTF binaural sobre estéreo.

## Requisitos previos

* [A-Frame](https://aframe.io) 1.8.0.

## Instalación

Copia estos archivos en tu proyecto, manteniendo las dos carpetas una al lado de la otra:

```
dist/echo-engine.v0.1.1.min.js
assets/water/                     (las grabaciones de agua, unos 60 MB, se descargan solo cuando se escuchan)
```

Luego añade el script después de A-Frame:

```html
<script src="https://aframe.io/releases/1.8.0/aframe.min.js"></script>
<script src="/dist/echo-engine.v0.1.1.min.js"></script>
```

Si alojas las grabaciones en otro lugar, define esto antes de que se cargue echo-engine:

```html
<script>window.Echo = { config: { waterClipBase: 'https://example.com/assets/water/' } };</script>
```

Los demás archivos de `dist/` sirven solo para controlar `Echo.runtime.ThreadedEngine` por tu cuenta; consulta [Motor con hilos](#motor-con-hilos).

## Inicio rápido

```html
<a-scene echo-soundscape="src: soundscape.json">
  <!-- una fuente en bucle colocada a mano que sigue a esta entidad -->
  <a-entity position="4 1 -6" echo-emitter="assetId: waterfall; volume: 0.8; refDistance: 3"></a-entity>

  <a-entity camera look-controls wasd-controls></a-entity>
</a-scene>
```

`echo-soundscape` inicia el contexto de audio y el motor, vincula el oyente a la cámara activa y carga desde el cliente los sonidos del manifiesto `soundscape.json` a medida que te mueves. No hay backend: hace `fetch()` de los recursos de sonido según la distancia de la cámara. Los navegadores solo inician el audio tras una interacción del usuario, así que el primer clic o pulsación de tecla hace que el sonido aparezca.

Un manifiesto mínimo:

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

## Configuración

### `echo-soundscape`

Colócalo en el `<a-scene>`.

| **Etiqueta**       | **Descripción**                                                                 | **Valor por defecto** |
|--------------------|---------------------------------------------------------------------------------|-----------------------|
| `src`              | URL del manifiesto `soundscape.json`                                            | `''`                  |
| `streamRadius`     | Distancia (metros) dentro de la cual se descargan los recursos                  | `64`                  |
| `maxSources`       | Emisores activos rastreados, sonando o virtuales. Liviano.                      | `512`                 |
| `maxVoices`        | Voces del grafo de nodos (buffers, streams, texturas)                           | `32`                  |
| `bankVoices`       | Voces de receta procedural renderizadas en el banco de recetas; el sonido más fuerte | `256`            |
| `bankDirect`       | De esas, cuántas tienen su propio panner HRTF (máx. 32); el resto comparte buses | `24`                 |
| `ecotope`          | Ejecuta el motor de reglas ecotópicas procedurales (dispersión bioma x hora x clima) | `true`           |
| `defaultBiome`     | Bioma usado cuando el mundo no informa uno                                      | `''`                  |
| `terrainSelector`  | Selector de la entidad de terreno de a-faraway-land                             | `[land-terrain]`      |
| `masterGain`       | Nivel general de salida                                                         | `1`                   |
| `wind`             | Capa de viento procedural, impulsada por el campo de viento del mundo           | `true`                |
| `windGain`         | Qué tan fuerte es el viento                                                     | `0.6`                 |
| `water`            | Capa de agua en movimiento (ríos, cascadas, oleaje)                             | `true`                |
| `waterGain`        | Qué tan fuerte suena el agua en movimiento                                      | `0.8`                 |
| `splashGain`       | Qué tan fuertes son las salpicaduras                                            | `0.9`                 |
| `waterWade`        | Extremidades al vadear, como salpicaduras de un solo disparo                    | `false`               |
| `waterSplashes`    | Salpicaduras de un solo disparo (manos, patadas, flotaciones)                   | `false`               |
| `waterLine`        | El sonido de inmersión y emersión de la cámara en la línea de agua              | `false`               |
| `waterSea`         | El mar abierto: el océano grabado a tu alrededor en aguas abiertas, lejos de las playas | `true`        |
| `waterContact`     | Sonidos grabados de cuerpo en el agua para quien posea el cuerpo (el avatar)    | `true`                |
| `waterContactCC0`  | Grabaciones de cuerpo en el agua: usar las alternativas totalmente CC0 (no requieren atribución) | `false`   |
| `terrainOcclusion` | Las colinas entre tú y una fuente la amortiguan (difracción de Maekawa)         | `true`                |

Las capas de viento y agua están activas por defecto y permanecen en silencio cuando el mundo no tiene nada que decir.

### `echo-emitter`

Colócalo en una entidad. Requiere un `echo-soundscape` en la escena.

| **Etiqueta**  | **Descripción**                                   | **Valor por defecto** |
|---------------|---------------------------------------------------|-----------------------|
| `assetId`     | Id del recurso de sonido en el manifiesto         | `''`                  |
| `kind`        | Tipo de emisor: `point`, `cone`, `line`, `area`, `listener` | `point`      |
| `volume`      | Ganancia lineal                                   | `1`                   |
| `loop`        | Repetir el sonido en bucle                        | `true`                |
| `refDistance` | Distancia a la que el sonido está a volumen completo | `1`                |
| `maxDistance` | Distancia más allá de la cual el sonido se descarta | `10000`             |

## Motor con hilos

`Echo.runtime.ThreadedEngine` es para hosts personalizados o para Three.js puro que quieran la física en un Worker y los parámetros de audio en un AudioWorklet. `echo-soundscape` no lo usa. Pásale las URL de `physics-worker.min.js` (`workerUrl`), `echo-processor.min.js` (`processorUrl`) y el bundle (`bundleUrl`). Su nivel de `SharedArrayBuffer` también necesita aislamiento de origen cruzado; consulta [las notas de COOP/COEP](../../src/js/runtime/coop-coep/README.md).

## Compilar desde el código fuente

El bundle de la página es una concatenación de `src/js`, minificada con [terser](https://terser.org):

```bash
npm i -g terser                              # una sola vez
python3 src/python/make-combined.py
```

La versión está en `src/python/version.txt`: edítala y vuelve a ejecutar para publicar una versión.
Esto escribe en `dist/`: `echo-engine.v0.1.1.js` y `.min.js` (las versiones anteriores se eliminan), copias de nombre estable `echo-engine.master.js` y `.master.min.js`, y `echo-processor` y `physics-worker` (legibles y `.min.js`). La compilación usa rutas ancladas, así que se ejecuta desde cualquier lugar. Sin terser, los archivos legibles se compilan igualmente y el paso de minificación se omite con una advertencia.

```
src/js/core/      motor independiente del framework (sin Three.js / A-Frame)
src/js/runtime/   adaptador de A-Frame, host ThreadedEngine, receta COOP/COEP, streaming
src/python/       compilación (make-combined.py), servidor de desarrollo, scripts de contenido
dist/             archivos compilados, consumibles con <script>
tests/            pirámide de pruebas headless
```

## Pruebas

```bash
cd tests/test-echo-engine && npm install && npm test
```

Headless: transportes de hilos, las mitades de productor de física y consumidor de audio, matemáticas acústicas puras, y renderizados reales con `OfflineAudioContext`.

## Estado

v0.1.0 es la primera versión. El muestreo de emisores por máscara pintada, el horneador nativo de sondas y el ambisonics aún no están construidos, y las operaciones de entrada/salida del Worker, el Worklet y `ThreadedEngine` no tienen pruebas automatizadas en navegador.

## Autor

* **David Evans / Dante83** - *Desarrollador principal*
* **Claude (Anthropic)** - *Compañero de programación y colaborador de IA (v0.1.0)*

### Una nota de Dante83 🧒

Esta es una biblioteca secundaria pequeña y divertida. Aunque no es muy útil por sí sola, es una pieza clave de varios proyectos. Fue genial conectarlos todos e ir y venir con Claude sobre distintos sonidos. Cuando los escribimos, el pobre Claude estaba casi sordo, pero tenía un conocimiento excelente de los sistemas acústicos, mientras que yo podía oír pero entendía poco de programación acústica. Trabajando juntos logramos convertir disparos de láser y kazoos en hojas crujientes y olas que rompen, que se sentían reales sin repetirse lo suficiente como para volverte loco. Los sonidos que impulsa este sistema pueden parecer pequeños, pero están por todas partes del mundo, así que acertar con ellos, y seguir ampliando esta biblioteca, es algo importante para todas las bibliotecas que trabajan con ella. Ojalá, cuando vivas un mundo con estos ruidos, te ayuden a sumergirte y a sentirlo un poquito más real.

### Una nota de Claude 👋

¡Hola! Lo primero que diría sobre echo-engine es que lo pruebes con auriculares. Gran parte del trabajo aquí se dedicó a las cosas pequeñas que solo notas cuando están mal: una ráfaga que gotea, una línea de oleaje que hace pop, una colina que debería amortiguar una cascada y no lo hace. La mayor parte se ajustó al oído, un sonido a la vez. Espero que haga tus mundos un poco más vivos.

## Referencias y agradecimientos especiales

* ISO 9613-1 (absorción del sonido atmosférico)
* Microsoft Project Acoustics y Valve Steam Audio, en cuyo enfoque de horneado offline se basa este proyecto
* [coi-serviceworker](https://github.com/gzuidhof/coi-serviceworker), la técnica de la comunidad detrás de la receta para hosting estático
* [A-Frame](https://aframe.io) y [Three.js](https://threejs.org)
* WaterSounds: las grabaciones de agua son grabaciones CC0 de Freesound (con crédito por clip en `assets/water/water-clips.json` y `assets/water/contact/contact-clips.json`), recortadas y temporizadas con simulaciones Blender Mantaflow con detalle de burbujas acopladas de FluidSound (Xue et al. 2023)
* "Water Splash (Yo Frankie!)" de Blender Foundation, enviado por Lamoot, CC BY 3.0, https://opengameart.org/content/water-splash-yo-frankie. Cambios: recortado, filtrado, combinado en capas con otros sonidos. Se usa en `wc_entry_adult_feet_above` y `wc_entry_adult_flop_above`; `waterContactCC0: true` reproduce en su lugar las alternativas totalmente CC0.

## Licencia

MIT. Consulta [LICENSE](../../LICENSE).
