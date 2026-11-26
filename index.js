/**
 * `dsh-voice-conversation` — la boucle mains libres de DSH.
 *
 * Le navigateur tient toute la boucle : micro, détection de silence, envoi du
 * message, écoute de la réponse et reprise. La moitié Host ne sert qu'à une
 * chose : dire au journal si la synthèse locale est là, puisque la page ne
 * peut pas lancer `say` elle-même.
 *
 * La synthèse est **un autre plugin** (`dsh-voice-tts`, service HTTP sur
 * 127.0.0.1:9033) : ce bundle n'en est qu'un client. Sans lui, la boucle
 * fonctionne encore — la réponse est lue par la voix du navigateur.
 */

/** Nom du plugin. */
export const name = 'dsh-voice-conversation'

/** Le service de synthèse attendu, fourni par `dsh-voice-tts`. */
export const TTS_URL = 'http://127.0.0.1:9033'

/**
 * Signaler la présence de la synthèse locale au démarrage.
 * @param {object} ctx contexte du Host
 */
export function apply(ctx) {
  const logger = ctx.logger
  ctx.effect(() => {
    let cancelled = false
    const probe = async () => {
      try {
        const response = await fetch(`${TTS_URL}/status`, { signal: AbortSignal.timeout(1500) })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const status = await response.json()
        if (!cancelled) logger?.info?.(`voice-conversation: synthèse locale prête (${status.voice ?? 'voix par défaut'})`)
      } catch {
        if (!cancelled) logger?.warn?.(`voice-conversation: synthèse absente sur ${TTS_URL} — repli sur la voix du navigateur`)
      }
    }
    void probe()
    return () => { cancelled = true }
  }, 'voice-conversation: sonde de synthèse')
}
