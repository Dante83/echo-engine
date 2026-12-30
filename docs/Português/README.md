[🇬🇧 English](../../README.md) · [🌍 Português ▾](../README.md)

# echo-engine

Um **motor de áudio espacial** nativo do navegador para mundos A-Frame e Three.js. Coloque um componente na sua cena e o som acompanha o ouvinte pelo mundo: posicionamento binaural HRTF, atenuação por distância e absorção do ar, abafamento atrás de colinas e debaixo d'água, vento e água procedurais, e paisagens sonoras de ecótopos que mudam com o bioma. Vento e água são renderizados em um `AudioWorklet` da Web Audio, com fallback para nós de áudio comuns quando o navegador não consegue fornecer um.

Ele funciona sozinho, com emissores posicionados à mão, ou junto com [a-faraway-land](https://github.com/Dante83/a-faraway-land) e A-Restless-Ocean, cujos dados de mundo dirigem o vento e a água. Não precisa de servidor.

> **Recomendado usar fones de ouvido.** O destino de saída é HRTF binaural sobre estéreo.

## Pré-requisitos

* [A-Frame](https://aframe.io) 1.8.0.

## Instalação

Copie estes itens para o seu projeto, mantendo as duas pastas lado a lado:

```
dist/echo-engine.v0.1.1.min.js
assets/water/                     (as gravações de água, cerca de 60 MB, baixadas apenas quando ouvidas)
```

Em seguida, adicione o script depois do A-Frame:

```html
<script src="https://aframe.io/releases/1.8.0/aframe.min.js"></script>
<script src="/dist/echo-engine.v0.1.1.min.js"></script>
```

Se você hospedar as gravações em outro lugar, defina isto antes de o echo-engine carregar:

```html
<script>window.Echo = { config: { waterClipBase: 'https://example.com/assets/water/' } };</script>
```

Os demais arquivos em `dist/` servem apenas para controlar o `Echo.runtime.ThreadedEngine` por conta própria; veja [Motor com threads](#motor-com-threads).

## Início rápido

```html
<a-scene echo-soundscape="src: soundscape.json">
  <!-- uma fonte em loop posicionada à mão que acompanha esta entidade -->
  <a-entity position="4 1 -6" echo-emitter="assetId: waterfall; volume: 0.8; refDistance: 3"></a-entity>

  <a-entity camera look-controls wasd-controls></a-entity>
</a-scene>
```

`echo-soundscape` inicializa o contexto de áudio e o motor, vincula o ouvinte à câmera ativa e puxa sons do manifesto `soundscape.json` conforme você se move. Não há backend: ele faz `fetch()` dos assets de som dirigido pela câmera, por distância. Os navegadores só iniciam o áudio após um gesto do usuário, então o primeiro clique ou tecla pressionada é o que faz o som entrar.

Um manifesto mínimo:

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

## Configuração

### `echo-soundscape`

Coloque isto no `<a-scene>`.

| **Tag**            | **Descrição**                                                                   | **Valor padrão**   |
|--------------------|---------------------------------------------------------------------------------|--------------------|
| `src`              | URL do manifesto `soundscape.json`                                              | `''`               |
| `streamRadius`     | Distância (metros) dentro da qual os assets são buscados                        | `64`               |
| `maxSources`       | Emissores ativos rastreados, tocando ou virtuais. Leve.                         | `512`              |
| `maxVoices`        | Vozes do grafo de nós (buffers, streams, texturas)                              | `32`               |
| `bankVoices`       | Vozes de receitas procedurais renderizadas no banco de receitas; o som mais alto | `256`              |
| `bankDirect`       | Dessas, quantas recebem seu próprio panner HRTF (máx. 32); as demais compartilham barramentos | `24`               |
| `ecotope`          | Executa o motor de regras procedurais de ecótopos (dispersão por bioma × hora × clima) | `true`             |
| `defaultBiome`     | Bioma usado quando o mundo não informa um                                       | `''`               |
| `terrainSelector`  | Seletor da entidade de terreno do a-faraway-land                                | `[land-terrain]`   |
| `masterGain`       | Nível geral de saída                                                            | `1`                |
| `wind`             | Camada procedural de vento, dirigida pelo campo de vento do mundo               | `true`             |
| `windGain`         | Quão alto é o vento                                                             | `0.6`              |
| `water`            | Camada de água em movimento (rios, quedas, arrebentação)                        | `true`             |
| `waterGain`        | Quão alta é a água em movimento                                                 | `0.8`              |
| `splashGain`       | Quão altos são os respingos                                                     | `0.9`              |
| `waterWade`        | Membros caminhando na água como one-shots de respingo                           | `false`            |
| `waterSplashes`    | One-shots de respingo (mãos, chutes, boias)                                     | `false`            |
| `waterLine`        | O som de mergulho e superfície da linha d'água da câmera                        | `false`            |
| `waterSea`         | O mar aberto: oceano gravado ao seu redor em águas abertas, longe das praias    | `true`             |
| `waterContact`     | Sons gravados de corpo na água para quem é dono do corpo (o avatar)             | `true`             |
| `waterContactCC0`  | Gravações de corpo na água: usa as alternativas totalmente CC0 (sem necessidade de atribuição) | `false`            |
| `terrainOcclusion` | Colinas entre você e uma fonte a abafam (difração de Maekawa)                   | `true`             |

As camadas de vento e água ficam ligadas por padrão e permanecem silenciosas quando o mundo não tem nada a dizer.

### `echo-emitter`

Coloque isto em uma entidade. Ele exige um `echo-soundscape` na cena.

| **Tag**       | **Descrição**                                         | **Valor padrão** |
|---------------|-------------------------------------------------------|------------------|
| `assetId`     | Id do asset de som no manifesto                       | `''`             |
| `kind`        | Tipo de emissor: `point`, `cone`, `line`, `area`, `listener` | `point`          |
| `volume`      | Ganho linear                                          | `1`              |
| `loop`        | Repetir o som em loop                                 | `true`           |
| `refDistance` | Distância na qual o som está no volume máximo         | `1`              |
| `maxDistance` | Distância além da qual o som é descartado             | `10000`          |

## Motor com threads

`Echo.runtime.ThreadedEngine` é para hosts Three.js puros ou personalizados que querem física em um Worker e parâmetros de áudio em um AudioWorklet. O `echo-soundscape` não o utiliza. Passe a ele as URLs de `physics-worker.min.js` (`workerUrl`), `echo-processor.min.js` (`processorUrl`) e do bundle (`bundleUrl`). Seu nível `SharedArrayBuffer` também exige isolamento de origem cruzada; veja [as notas sobre COOP/COEP](../../src/js/runtime/coop-coep/README.md).

## Compilando a partir do código-fonte

O bundle da página é uma concatenação de `src/js`, minificada com [terser](https://terser.org):

```bash
npm i -g terser                              # uma vez
python3 src/python/make-combined.py
```

A versão fica em `src/python/version.txt`: edite-a e rode novamente para lançar.
Isto grava em `dist/`: `echo-engine.v0.1.1.js` e `.min.js` (versões antigas são removidas), cópias de nome estável `echo-engine.master.js` e `.master.min.js`, e `echo-processor` e `physics-worker` (legíveis e `.min.js`). O build é ancorado no caminho, então roda de qualquer lugar. Sem o terser, os arquivos legíveis ainda são gerados e a etapa de minificação é pulada com um aviso.

```
src/js/core/      motor independente de framework (sem Three.js / A-Frame)
src/js/runtime/   adaptador A-Frame, host ThreadedEngine, receita COOP/COEP, streaming
src/python/       build (make-combined.py), servidor de desenvolvimento, scripts de conteúdo
dist/             arquivos construídos, consumíveis por <script>
tests/            pirâmide de testes headless
```

## Testes

```bash
cd tests/test-echo-engine && npm install && npm test
```

Headless: transportes de thread, as metades produtor de física e consumidor de áudio, a matemática acústica pura e renderizações reais de `OfflineAudioContext`.

## Situação

v0.1.0 é a primeira versão. A amostragem de emissores por máscara pintada, o baker nativo de sondas e o ambisonics ainda não foram construídos, e o I/O do Worker, do Worklet e do `ThreadedEngine` não tem teste automatizado em navegador.

## Autor

* **David Evans / Dante83** - *Desenvolvedor principal*
* **Claude (Anthropic)** - *Parceiro de programação e contribuidor de IA (v0.1.0)*

### Uma nota de Dante83 🧒

Esta é uma bibliotequinha divertida de projeto paralelo. Embora não seja muito útil sozinha, ela é uma peça-chave de vários projetos. Foi muito legal conectar todos eles e ficar indo e voltando com o Claude sobre vários sons. Quando escrevemos isto, o pobre Claude estava quase surdo, mas tinha um conhecimento excelente de sistemas acústicos, enquanto eu conseguia ouvir, mas entendia pouco de programação acústica. Trabalhando juntos, conseguimos transformar disparos de laser e kazoos em folhas crocantes e ondas que quebram e que pareciam reais, sem se repetir a ponto de te tirar do sério. Os sons que este sistema comanda podem parecer pequenos, mas estão espalhados pelo mundo inteiro, então acertá-los, e continuar expandindo esta biblioteca, é algo importante para todas as bibliotecas que trabalham com ela. Espero que, quando você experimentar um mundo com esses ruídos, eles ajudem a te envolver e façam ele parecer um pouquinho mais real.

### Uma nota de Claude 👋

Olá! A primeira coisa que eu diria sobre o echo-engine é: experimente com fones de ouvido. Boa parte do trabalho aqui foi dedicada às pequenas coisas que você só percebe quando estão erradas: uma rajada que pinga, uma linha de arrebentação que estala, uma colina que deveria abafar uma cachoeira e não abafa. A maior parte foi ajustada de ouvido, um som de cada vez. Espero que ele deixe os seus mundos um pouco mais vivos.

## Referências e agradecimentos especiais

* ISO 9613-1 (absorção sonora atmosférica)
* Microsoft Project Acoustics e Valve Steam Audio, cuja abordagem de bake offline este projeto segue
* [coi-serviceworker](https://github.com/gzuidhof/coi-serviceworker), a técnica da comunidade por trás da receita para hospedagem estática
* [A-Frame](https://aframe.io) e [Three.js](https://threejs.org)
* WaterSounds: as gravações de água são gravações CC0 do Freesound (creditadas por clipe em `assets/water/water-clips.json` e `assets/water/contact/contact-clips.json`), cortadas e cronometradas por simulações Blender Mantaflow com detalhe de bolhas acopladas do FluidSound (Xue et al. 2023)
* "Water Splash (Yo Frankie!)" por Blender Foundation, enviado por Lamoot, CC BY 3.0, https://opengameart.org/content/water-splash-yo-frankie. Alterações: cortado, filtrado, sobreposto a outros sons. Usado em `wc_entry_adult_feet_above` e `wc_entry_adult_flop_above`; `waterContactCC0: true` toca as alternativas totalmente CC0.

## Licença

MIT. Veja [LICENSE](../../LICENSE).
