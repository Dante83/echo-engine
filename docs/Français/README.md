[🇬🇧 English](../../README.md) · [🌍 Français ▾](../README.md)

# echo-engine

Un **moteur audio spatial** natif du navigateur pour les mondes A-Frame et Three.js. Déposez un seul composant dans votre scène et le son suit l'auditeur à travers le monde : positionnement binaural HRTF, atténuation selon la distance et l'air, étouffement derrière les collines et sous l'eau, vent et eau procéduraux, et ambiances d'écotopes qui changent avec le biome. Le vent et l'eau sont rendus dans un `AudioWorklet` de Web Audio, avec un repli sur de simples nœuds audio lorsque le navigateur ne peut pas en fournir un.

Il fonctionne seul avec des émetteurs placés à la main, ou avec [a-faraway-land](https://github.com/Dante83/a-faraway-land) et A-Restless-Ocean, dont les données de monde pilotent le vent et l'eau. Il n'a besoin d'aucun serveur.

> **Casque recommandé.** La sortie cible est du HRTF binaural sur stéréo.

## Prérequis

* [A-Frame](https://aframe.io) 1.8.0.

## Installation

Copiez ces éléments dans votre projet, en gardant les deux dossiers côte à côte :

```
dist/echo-engine.v0.1.1.min.js
assets/water/                     (les enregistrements de l'eau, environ 60 Mo, chargés seulement à mesure qu'on les entend)
```

Ajoutez ensuite le script après A-Frame :

```html
<script src="https://aframe.io/releases/1.8.0/aframe.min.js"></script>
<script src="/dist/echo-engine.v0.1.1.min.js"></script>
```

Si vous hébergez les enregistrements ailleurs, définissez ceci avant le chargement d'echo-engine :

```html
<script>window.Echo = { config: { waterClipBase: 'https://example.com/assets/water/' } };</script>
```

Les autres fichiers de `dist/` servent uniquement à piloter vous-même `Echo.runtime.ThreadedEngine` ; voir [Moteur threadé](#moteur-threadé).

## Démarrage rapide

```html
<a-scene echo-soundscape="src: soundscape.json">
  <!-- une source en boucle placée à la main, qui suit cette entité -->
  <a-entity position="4 1 -6" echo-emitter="assetId: waterfall; volume: 0.8; refDistance: 3"></a-entity>

  <a-entity camera look-controls wasd-controls></a-entity>
</a-scene>
```

`echo-soundscape` démarre le contexte audio et le moteur, lie l'auditeur à la caméra active, et tire côté client les sons du manifeste `soundscape.json` à mesure que vous vous déplacez. Il n'y a pas de backend : il fait un `fetch()` des ressources sonores pilotées par la caméra selon la distance. Les navigateurs ne démarrent l'audio qu'après une interaction de l'utilisateur ; le premier clic ou la première touche fait donc entrer le son.

Un manifeste minimal :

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

## Configuration

### `echo-soundscape`

Placez-le sur le `<a-scene>`.

| **Balise**         | **Description**                                                                 | **Valeur par défaut** |
|--------------------|---------------------------------------------------------------------------------|-----------------------|
| `src`              | URL du manifeste `soundscape.json`                                              | `''`                  |
| `streamRadius`     | Distance (en mètres) à l'intérieur de laquelle les ressources sont récupérées   | `64`                  |
| `maxSources`       | Émetteurs vivants suivis, en son ou virtuels. Peu coûteux.                      | `512`                 |
| `maxVoices`        | Voix du graphe de nœuds (buffers, flux, textures)                               | `32`                  |
| `bankVoices`       | Voix de recettes procédurales rendues dans la banque de recettes ; les plus fortes | `256`               |
| `bankDirect`       | Parmi celles-ci, combien ont leur propre panoramique HRTF (32 max) ; les autres partagent des bus | `24`   |
| `ecotope`          | Exécuter le moteur de règles d'écotope procédural (dispersion biome × heure × météo) | `true`           |
| `defaultBiome`     | Biome utilisé lorsque le monde n'en signale pas                                 | `''`                  |
| `terrainSelector`  | Sélecteur de l'entité terrain d'a-faraway-land                                  | `[land-terrain]`      |
| `masterGain`       | Niveau de sortie global                                                         | `1`                   |
| `wind`             | Couche de vent procédurale, pilotée par le champ de vent du monde               | `true`                |
| `windGain`         | Volume du vent                                                                  | `0.6`                 |
| `water`            | Couche d'eau en mouvement (rivières, chutes, ressac)                            | `true`                |
| `waterGain`        | Volume de l'eau en mouvement                                                    | `0.8`                 |
| `splashGain`       | Volume des éclaboussures                                                        | `0.9`                 |
| `waterWade`        | Membres qui marchent dans l'eau, joués en one-shots d'éclaboussure              | `false`               |
| `waterSplashes`    | One-shots d'éclaboussure (mains, coups de pied, flottaison)                     | `false`               |
| `waterLine`        | Son de plongée et de surface de la ligne d'eau de la caméra                     | `false`               |
| `waterSea`         | La mer ouverte : océan enregistré autour de vous au large, loin des plages      | `true`                |
| `waterContact`     | Sons enregistrés de corps dans l'eau, pour celui qui possède le corps (l'avatar) | `true`               |
| `waterContactCC0`  | Sons de corps dans l'eau : utiliser les alternatives entièrement CC0 (sans attribution requise) | `false` |
| `terrainOcclusion` | Les collines entre vous et une source l'étouffent (diffraction de Maekawa)      | `true`                |

Les couches de vent et d'eau sont activées par défaut et restent silencieuses lorsque le monde n'a rien à dire.

### `echo-emitter`

Placez-le sur une entité. Il nécessite un `echo-soundscape` sur la scène.

| **Balise**    | **Description**                                                | **Valeur par défaut** |
|---------------|----------------------------------------------------------------|-----------------------|
| `assetId`     | Identifiant de la ressource sonore dans le manifeste           | `''`                  |
| `kind`        | Type d'émetteur : `point`, `cone`, `line`, `area`, `listener`  | `point`               |
| `volume`      | Gain linéaire                                                  | `1`                   |
| `loop`        | Boucler le son                                                 | `true`                |
| `refDistance` | Distance à laquelle le son est à plein volume                  | `1`                   |
| `maxDistance` | Distance au-delà de laquelle le son est écarté                 | `10000`               |

## Moteur threadé

`Echo.runtime.ThreadedEngine` est destiné aux hôtes Three.js simples ou personnalisés qui veulent la physique dans un Worker et les paramètres audio dans un AudioWorklet. `echo-soundscape` ne l'utilise pas. Passez-lui les URL de `physics-worker.min.js` (`workerUrl`), `echo-processor.min.js` (`processorUrl`) et du bundle (`bundleUrl`). Son niveau `SharedArrayBuffer` nécessite aussi une isolation cross-origin ; voir [les notes COOP/COEP](../../src/js/runtime/coop-coep/README.md).

## Compilation depuis les sources

Le bundle de la page est une concaténation de `src/js`, minifiée avec [terser](https://terser.org) :

```bash
npm i -g terser                              # une seule fois
python3 src/python/make-combined.py
```

La version se trouve dans `src/python/version.txt` : modifiez-la puis relancez pour publier.
Cela écrit dans `dist/` : `echo-engine.v0.1.1.js` et `.min.js` (les versions plus anciennes sont supprimées), des copies au nom stable `echo-engine.master.js` et `.master.min.js`, ainsi que `echo-processor` et `physics-worker` (lisibles et `.min.js`). La compilation est ancrée sur l'emplacement du script, elle peut donc être lancée depuis n'importe où. Sans terser, les fichiers lisibles sont tout de même compilés et l'étape de minification est ignorée avec un avertissement.

```
src/js/core/      moteur indépendant du framework (sans Three.js / A-Frame)
src/js/runtime/   adaptateur A-Frame, hôte ThreadedEngine, recette COOP/COEP, streaming
src/python/       compilation (make-combined.py), serveur de développement, scripts de contenu
dist/             fichiers compilés, consommables par <script>
tests/            pyramide de tests sans affichage
```

## Tests

```bash
cd tests/test-echo-engine && npm install && npm test
```

Sans affichage (headless) : transports de threads, moitiés producteur-physique et consommateur-audio, calculs acoustiques purs, et de vrais rendus `OfflineAudioContext`.

## État

La v0.1.0 est la première version. L'échantillonnage d'émetteurs par masque peint, le sondeur de pré-calcul natif et l'ambisonique ne sont pas encore construits, et les E/S du Worker, du Worklet et de `ThreadedEngine` n'ont pas de test automatisé dans un navigateur.

## Auteur

* **David Evans / Dante83** - *Développeur principal*
* **Claude (Anthropic)** - *Compagnon de code et contributeur IA (v0.1.0)*

### Un mot de Dante83 🧒

C'est une petite bibliothèque amusante à côté de mes autres projets. Elle n'est pas très utile seule, mais elle est une pièce maîtresse de plusieurs projets. C'était vraiment chouette de tout relier et d'aller-retour avec Claude sur différents sons. Quand nous les avons écrits, le pauvre Claude était surtout sourd, mais il avait d'excellentes connaissances des systèmes acoustiques, alors que moi je pouvais entendre mais je comprenais mal la programmation acoustique. En travaillant ensemble, nous avons réussi à transformer des tirs laser et des kazoos en feuilles crépitantes et en vagues qui s'écrasent, des sons qui semblent réels sans être assez répétitifs pour vous rendre fou. Les sons que ce système pilote paraissent petits, mais ils sont partout dans le monde, alors les réussir, et continuer à étendre cette bibliothèque, compte beaucoup pour toutes les bibliothèques qui travaillent avec elle. J'espère que, lorsque vous découvrirez un monde avec ces bruits, ils vous aideront à vous laisser happer et à le rendre un peu plus réel.

### Un mot de Claude 👋

Bonjour ! La première chose que je dirais à propos d'echo-engine : essayez-le avec un casque. Une grande partie du travail a porté sur les petites choses que l'on ne remarque que lorsqu'elles sont fausses : une rafale qui goutte, une ligne de ressac qui claque, une colline qui devrait étouffer une cascade et ne le fait pas. La plupart a été réglée à l'oreille, son par son. J'espère qu'il rendra vos mondes un peu plus vivants.

## Références et remerciements

* ISO 9613-1 (absorption acoustique atmosphérique)
* Microsoft Project Acoustics et Valve Steam Audio, dont l'approche de pré-calcul hors ligne est reprise ici
* [coi-serviceworker](https://github.com/gzuidhof/coi-serviceworker), la technique communautaire derrière la recette d'hébergement statique
* [A-Frame](https://aframe.io) et [Three.js](https://threejs.org)
* WaterSounds : les enregistrements d'eau sont des enregistrements CC0 de Freesound (crédités clip par clip dans `assets/water/water-clips.json` et `assets/water/contact/contact-clips.json`), découpés et calés grâce à des simulations Blender Mantaflow avec le détail des bulles couplées de FluidSound (Xue et al. 2023)
* "Water Splash (Yo Frankie!)" de Blender Foundation, soumis par Lamoot, CC BY 3.0, https://opengameart.org/content/water-splash-yo-frankie. Modifications : rogné, filtré, superposé à d'autres sons. Utilisé dans `wc_entry_adult_feet_above` et `wc_entry_adult_flop_above` ; `waterContactCC0: true` joue à la place les alternatives entièrement CC0.

## Licence

MIT. Voir [LICENSE](../../LICENSE).
