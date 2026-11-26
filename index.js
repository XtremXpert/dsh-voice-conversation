/**
 * `dsh-voice-conversation` — le mode conversation mains libres de DSH.
 *
 * Le navigateur tient la boucle (micro, VAD, envoi, écoute de la réponse) ;
 * la moitié Host ne fait qu'une chose : rendre le service de synthèse locale
 * joignable par la page, puisque la page ne peut pas lancer `say`.
 *
 * Rien n'est envoyé à un fournisseur : Whisper transcrit en local (service
 * `speechToText` déjà branché par `dsh-voice-fr`), Kokoro ou `say` répondent
 * en local.
 */

import { resolveConfig } from './lib/config.js'
import { createSpeechService } from './lib/server.js'

/** Nom du plugin. */
export const name = 'dsh-voice-conversation'

/**
 * Démarre le service de synthèse avec la vie du Host.
 * @param {object} ctx contexte du Host
 * @param {object} rawConfig config de la rangée `voice-conversation`
 */
export function apply(ctx, rawConfig = {}) {
  const config = resolveConfig(rawConfig)
  const logger = ctx.logger
  const service = createSpeechService({ config, logger })

  ctx.effect(() => {
    service.start()
      .then((url) => logger?.info?.(`voice-conversation: synthèse locale sur ${url}`))
      .catch((error) => logger?.warn?.(`voice-conversation: service non démarré — ${messageOf(error)}`))
    return () => { void service.stop() }
  }, 'voice-conversation: service de synthèse')
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
