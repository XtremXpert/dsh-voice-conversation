/**
 * Configuration du service de synthèse du mode conversation.
 *
 * Les valeurs par défaut décrivent cette machine : un service Kokoro local sur
 * le port 9032 (le même que le pont Wazo) et, en repli, la voix macOS `Amelie`
 * déjà utilisée par `dsh-wazo-voice`. `resolveConfig` normalise la config de la
 * rangée `voice-conversation` du profil, puis les variables d'environnement du
 * processus Host, lues à l'activation.
 */

/** Valeurs par défaut : services locaux, aucune clé, aucun appel sortant. */
export const DEFAULTS = {
  /** Le navigateur parle à ce service : boucle locale seulement. */
  host: '127.0.0.1',
  /** Port du service ; 9033 suit l'ASR (9030) et le TTS du pont (9032). */
  port: 9033,
  tts: {
    /** `kokoro` (puis repli `say`) ou `say` directement. */
    provider: 'kokoro',
    url: 'http://127.0.0.1:9032/synthesize',
    voice: 'ff_siwis',
    speed: 1,
    /** Voix macOS de repli, celle du pont téléphonique. */
    sayVoice: 'Amelie',
    /** Fréquence du WAV renvoyé au navigateur. */
    sampleRate: 24000,
    timeoutMs: 30000,
    fallbackToSay: true,
  },
  /**
   * Longueur maximale du texte prononcé. Une réponse longue est coupée à la
   * dernière phrase complète : le reste demeure à l'écran.
   */
  maxTextChars: 700,
  /** Corps maximal accepté par le service (le texte est borné bien avant). */
  maxBodyBytes: 16384,
}

/**
 * Fusion récursive des surcharges sur les défauts (objets simples seulement).
 * @param {object} base configuration de référence
 * @param {object} override surcharges partielles
 * @returns {object} configuration fusionnée
 */
export function mergeConfig(base, override) {
  if (!isPlainObject(override)) return base
  const merged = { ...base }
  for (const [key, value] of Object.entries(override)) {
    merged[key] = isPlainObject(value) && isPlainObject(base[key])
      ? mergeConfig(base[key], value)
      : value
  }
  return merged
}

/**
 * Configuration effective : défauts, rangée du profil, environnement.
 * @param {object} raw config de la rangée `voice-conversation`
 * @param {NodeJS.ProcessEnv} env environnement du processus Host
 * @returns {object} configuration prête pour le service
 */
export function resolveConfig(raw = {}, env = process.env) {
  // Copie profonde : sans elle, la normalisation ci-dessous écrirait dans DEFAULTS.
  const config = mergeConfig(structuredClone(DEFAULTS), raw)
  config.port = intOf(env.DSH_VOICE_CONVERSATION_PORT, config.port)
  config.tts.url = env.DSH_VOICE_CONVERSATION_TTS_URL || config.tts.url
  config.tts.sayVoice = env.DSH_VOICE_CONVERSATION_SAY_VOICE || config.tts.sayVoice
  config.maxTextChars = positiveInt(config.maxTextChars, DEFAULTS.maxTextChars)
  config.tts.sampleRate = positiveInt(config.tts.sampleRate, DEFAULTS.tts.sampleRate)
  config.tts.speed = Number.isFinite(Number(config.tts.speed)) ? Number(config.tts.speed) : 1
  return config
}

/** Adresse de base du service, telle que le navigateur la joint. */
export function serviceUrl(config) {
  const host = config.host === '0.0.0.0' ? '127.0.0.1' : config.host
  return `http://${host}:${config.port}`
}

function intOf(value, fallback) {
  const number = Number(value)
  return Number.isInteger(number) && number >= 0 && number <= 65535 ? number : fallback
}

function positiveInt(value, fallback) {
  const number = Number(value)
  return Number.isInteger(number) && number > 0 ? number : fallback
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
