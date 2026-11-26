# dsh-voice-conversation

Le **mode conversation** de DeepSeek Harness : parler au lieu de taper, et
entendre la réponse.

> Le pont téléphonique [`dsh-wazo-voice`](https://github.com/XtremXpert/dsh-wazo-voice)
> fait déjà cela sur une ligne Wazo. Ce module apporte la même boucle dans la
> page Web, sans PBX : le micro du navigateur, le même Whisper local, la même
> synthèse locale, et le tour de parole normal de la session — outils, mémoire
> et preset compris.

## Le besoin

La dictée du harnais s'arrête à mi-chemin : elle remplit le brouillon, puis il
faut cliquer sur Envoyer, attendre, lire. Une conversation au téléphone ne
fonctionne pas comme cela — on parle, l'autre répond, on reprend. Ce module
ferme la boucle :

| Étape | Qui s'en occupe |
|:--|:--|
| Écoute | Le micro, avec détection de silence (pas de bouton à tenir) |
| Transcription | Whisper local, par la Remote `speech` déjà branchée (`dsh-voice-fr`, port 9030) |
| Envoi | `session.prompt(...)` — un tour ordinaire, pas un canal parallèle |
| Réponse parlée | Kokoro local (port 9032) ou, à défaut, la voix macOS `say` |
| Reprise | À la fin de la phrase, le micro réécoute : c'est la boucle |

## Ce qu'il n'est pas

- **Pas de barge-in par la voix.** Pendant que l'agent parle, le micro est
  fermé (sinon il s'entendrait lui-même) : on l'interrompt en cliquant
  **Interrompre**, et l'écoute reprend aussitôt.
- **Pas une voix de synthèse embarquée.** Rien n'est téléchargé : Kokoro et
  Whisper sont des services locaux que cette machine fait déjà tourner pour le
  pont Wazo ; sans eux, `say` prend le relais.
- **Pas un mode caché.** Rien dans le prompt système n'est modifié : la
  réponse est nettoyée (Markdown retiré) et plafonnée à l'oral, le reste de la
  réponse demeure à l'écran.

## Comment ça marche

```
page Web (client.js)                    Host (index.js)
────────────────────                    ────────────────
bouton Conversation
  └─ micro + VAD (RMS, 900 ms de silence)
       └─ WAV 16 kHz mono ──► Remote `speech` ──► Whisper (9030)
            └─ session.prompt(texte, 'queue') ──► le tour normal de DSH
                 └─ turn/end ──► texte de l'agent
                      └─ POST /synthesize ──► service de synthèse (9033)
                           ├─ Kokoro (9032) si joignable
                           └─ sinon say -v Amelie + afconvert
                                └─ WAV 24 kHz ──► <audio> de la page
                                     └─ fin de lecture ──► le micro réécoute
```

La page ne peut pas lancer `say` : la moitié Host expose donc le service de
synthèse sur la boucle locale, et rien d'autre. C'est la même répartition que
le pont Wazo, où la page n'existait pas.

## Installation

```json
{ "dependencies": { "dsh-voice-conversation": "link:/chemin/vers/dsh-voice-conversation" },
  "dsh": { "profile": { "bundles": ["dsh-voice-conversation"] } } }
```

Dans l'interface : `plugin_manager` → `install_bundle` avec le chemin absolu du
dépôt, puis recharger la page. Le bouton **Conversation** apparaît sous le
compositeur de chaque session.

Prérequis :

1. le bundle **Saisie vocale** activé (il fournit la Remote `speech` et le
   service `speechToText`) ;
2. un fournisseur de transcription qui parle français — `dsh-voice-fr` branché
   sur le service MLX Whisper local (`http://127.0.0.1:9030/`) ;
3. le service de synthèse local, ou `say` seul : le module fonctionne dans les
   deux cas.

## Réglage

Défauts dans `lib/config.js`, surchargés par la rangée `voice-conversation` du
profil, puis par l'environnement du processus Host :

| Clé | Défaut | Sens |
|:--|:--|:--|
| `host` / `port` | `127.0.0.1` / `9033` | Adresse du service de synthèse ; boucle locale seulement |
| `tts.provider` | `kokoro` | `kokoro` (avec repli) ou `say` |
| `tts.url` | `http://127.0.0.1:9032/synthesize` | Service Kokoro, celui du pont |
| `tts.voice` | `ff_siwis` | Voix Kokoro (français) |
| `tts.sayVoice` | `Amelie` | Voix macOS de repli |
| `maxTextChars` | `700` | Plafond du texte prononcé, coupé en fin de phrase |

Environnement : `DSH_VOICE_CONVERSATION_PORT`, `DSH_VOICE_CONVERSATION_TTS_URL`,
`DSH_VOICE_CONVERSATION_SAY_VOICE`.

Les réglages de la boucle (seuil RMS, silence de fin, plafonds) vivent en tête
de `client.js`, dans l'objet `VAD` : ce sont des constantes de terrain, pas des
options de profil.

## Vérification hors interface

```sh
node --test test/*.test.mjs    # texte parlé, WAV, service, boucle CORS
curl -s http://127.0.0.1:9033/status
curl -s -X POST -H 'content-type: application/json' \
     -d '{"text":"Bonjour, ceci est un essai."}' \
     http://127.0.0.1:9033/synthesize -o /tmp/essai.wav && afplay /tmp/essai.wav
```

## Confidentialité

Tout reste sur la machine : Whisper, Kokoro et `say` sont locaux, le service de
synthèse n'écoute que la boucle locale, et aucune clé n'est lue. La transcription
n'est jamais un fichier ni une pièce jointe : elle devient le message que
l'humain aurait tapé.

## Licence

MIT, comme le harnais : un greffon d'écosystème n'impose pas de licence plus
stricte que l'hôte.
