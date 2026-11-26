# dsh-voice-conversation

Le **mode conversation** de DeepSeek Harness : parler au lieu de taper, et
entendre la réponse.

> Ce module est la **boucle** seule. La synthèse vocale vit dans son propre
> plugin, [`dsh-voice-tts`](../dsh-voice-tts), qui expose `say` sur
> `127.0.0.1:9033` ; la transcription, dans [`dsh-voice-fr`](../dsh-voice-fr).
> Sans le premier, la boucle se rabat sur la voix du navigateur.

## Le besoin

La dictée du harnais s'arrête à mi-chemin : elle remplit le brouillon, puis il
faut cliquer sur Envoyer, attendre, lire. Une conversation au téléphone ne
fonctionne pas comme cela — on parle, l'autre répond, on reprend. Ce module
ferme la boucle :

| Étape | Qui s'en occupe |
|:--|:--|
| Écoute | Le micro, avec détection de silence (pas de bouton à tenir) |
| Transcription | Whisper local, par la Remote `speech` (`dsh-voice-fr`, port 9030) |
| Envoi | `session.prompt(...)` — un tour ordinaire, pas un canal parallèle |
| Réponse parlée | `dsh-voice-tts` (port 9033), sinon la voix du navigateur |
| Reprise | À la fin de la phrase, le micro réécoute : c'est la boucle |

## La famille de quatre plugins

Le découpage suit les seams de DSH, pas les frontières de publication :

| Plugin | Rôle | Côté |
|:--|:--|:--|
| [`dsh-voice-fr`](../dsh-voice-fr) | fournisseur de transcription Whisper MLX | Host, registre `speechToText` |
| [`dsh-voice-tts`](../dsh-voice-tts) | synthèse locale, service HTTP `:9033` | Host |
| `dsh-voice-conversation` | la boucle mains libres | client (page Web) |
| [`dsh-locale-fr`](../dsh-locale-fr) | pack de langue français de l'interface | client |

Chacun peut être absent ou remplacé sans casser les autres : la transcription
passe par un contrat HTTP (`:9030`), la synthèse par un autre (`:9033`), et la
boucle tolère l'absence des deux — elle retombe sur ce que DSH fournit.

## Le son de la réflexion

Pendant que l'agent réfléchit, le micro est fermé : une boucle de 22,86 s le
signale. Elle est servie par `dsh-voice-tts` (`/assets/theme-full.wav`), avec
une variante allégée pour la transcription (`theme-light.wav`). Instruments
réels — timbales, chœur, harmonica grave, basse — rendus hors ligne.

Trois variantes : `full` pendant la rédaction, `light` pendant la transcription,
et `alert` — motif court et insistant — dès qu'une **approbation** attend une
réponse. La page lit les événements `approval/asked` et `approval/decided` du
journal de session : rien ne transite par le Host.

Réglable dans la fiche du plugin : marche/arrêt, volume, et une écoute d'essai
de huit secondes.

## Ce qu'il n'est pas

- **Pas de barge-in par la voix.** Pendant que l'agent parle, le micro est
  fermé (sinon il s'entendrait lui-même) : on l'interrompt en cliquant
  **Interrompre**, et l'écoute reprend aussitôt.
- **Pas un mode caché.** Rien dans le prompt système n'est modifié : la
  réponse est nettoyée (Markdown retiré) et plafonnée à l'oral, le reste de la
  réponse demeure à l'écran.
- **Pas de synthèse embarquée.** La page ne peut pas lancer `say` ; c'est
  précisément le travail de `dsh-voice-tts`.

## Comment ça marche

```
page Web (client.js)                    Host
────────────────────                    ────
bouton Conversation (rangée d'outils)
  └─ micro + VAD (RMS, 900 ms de silence)
       └─ WAV 16 kHz mono ──► Remote `speech` ──► Whisper (:9030)
            └─ session.prompt(texte, 'queue') ──► le tour normal de DSH
                 └─ turn/end ──► texte de l'agent
                      └─ POST /synthesize ──► dsh-voice-tts (:9033)
                           └─ WAV 24 kHz ──► <audio> de la page
                                └─ fin de lecture ──► le micro réécoute
```

## Installation

```sh
dsh plugin --profile web add dsh-voice-fr dsh-voice-tts dsh-voice-conversation dsh-locale-fr
```

Dans l'application : `plugin_manager` → `install_bundle` avec le chemin absolu
de chaque dépôt, puis redémarrer le client. Le bouton **Conversation**
apparaît dans la rangée d'outils du composeur, à côté du micro.

Prérequis :

1. le bundle **Saisie vocale** de DSH activé (Remote `speech`, service
   `speechToText`) ;
2. `dsh-voice-fr` branché sur le service MLX Whisper local (`:9030`) ;
3. `dsh-voice-tts` pour la voix (facultatif : repli navigateur).

## Réglage

Aucun réglage côté profil : les constantes de la boucle (seuil RMS, silence de
fin, plafonds) vivent en tête de `client.js`, dans l'objet `VAD`. Celles de la
synthèse sont dans `dsh-voice-tts` (`lib/config.js` et variables
`DSH_VOICE_TTS_*`).

## Vérification

```sh
node --test test/*.test.mjs   # fonctions pures du client
curl -s http://127.0.0.1:9030/   # Whisper prêt
curl -s http://127.0.0.1:9033/status   # synthèse prête
```

## Confidentialité

Tout reste sur la machine : Whisper et `say` sont locaux, aucun service tiers,
aucune clé. La transcription n'est jamais un fichier ni une pièce jointe :
elle devient le message que l'humain aurait tapé.

## Licence

MIT, comme le harnais.
