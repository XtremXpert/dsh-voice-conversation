/**
 * Synthèse vocale locale du mode conversation.
 *
 * Deux moteurs, dans cet ordre, comme le pont Wazo :
 *   - `kokoro` : `POST <url>` `{ text, voice, speed }` → `audio/wav` 24 kHz
 *     mono (`dsh-tts-service.py`, Kokoro v1.0 sur CPU) ;
 *   - `say` : `say -v Amelie` puis `afconvert` en WAV 24 kHz mono, sans modèle
 *     ni dépendance (macOS seulement), utilisé en repli.
 *
 * Le pont téléphonique ramenait ensuite l'audio à 8 kHz pour AudioSocket ; ici
 * le WAV part tel quel au navigateur, qui sait lire 24 kHz.
 */

import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

/** Marque d'un conteneur WAV : ce que le navigateur attend. */
const RIFF = Buffer.from('RIFF', 'ascii')

/**
 * Synthétiser un texte en WAV prêt pour le navigateur.
 * @param {string} text texte déjà nettoyé et plafonné
 * @param {object} config section `tts` de la configuration
 * @returns {Promise<{wav: Buffer, source: 'kokoro'|'say', fallbackOf?: string}>}
 */
export async function synthesizeWav(text, config) {
  const spoken = String(text ?? '').trim()
  if (spoken === '') throw new Error('texte vide')
  if (config.provider === 'say') return await synthesizeWithSay(spoken, config)
  try {
    return await synthesizeWithKokoro(spoken, config)
  } catch (error) {
    if (config.fallbackToSay === false) throw error
    const fallback = await synthesizeWithSay(spoken, config)
    return { ...fallback, fallbackOf: messageOf(error) }
  }
}

async function synthesizeWithKokoro(text, config) {
  const timeoutMs = config.timeoutMs ?? 30000
  let response
  try {
    response = await fetch(config.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, voice: config.voice, speed: config.speed ?? 1 }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    throw new Error(`TTS Kokoro injoignable (${config.url}): ${messageOf(error)}`)
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`TTS Kokoro ${response.status} ${response.statusText}${detail ? ` — ${detail.slice(0, 200)}` : ''}`)
  }
  const wav = Buffer.from(await response.arrayBuffer())
  if (wav.length < 44 || !wav.subarray(0, 4).equals(RIFF)) {
    throw new Error('TTS Kokoro n’a pas renvoyé un WAV')
  }
  return { wav, source: 'kokoro' }
}

async function synthesizeWithSay(text, config) {
  const folder = await mkdtemp(join(tmpdir(), 'dsh-voice-conversation-'))
  const aiff = join(folder, 'voice.aiff')
  const wavPath = join(folder, 'voice.wav')
  const timeout = config.timeoutMs ?? 30000
  const rate = config.sampleRate ?? 24000
  try {
    await run('say', ['-v', config.sayVoice ?? 'Amelie', '-o', aiff, text], { timeout })
    await run('afconvert', ['-f', 'WAVE', '-d', `LEI16@${rate}`, '-c', '1', aiff, wavPath], { timeout })
    const wav = await readFile(wavPath)
    if (wav.length < 44 || !wav.subarray(0, 4).equals(RIFF)) {
      throw new Error('afconvert n’a pas produit un WAV')
    }
    return { wav, source: 'say' }
  } catch (error) {
    throw new Error(`synthèse macOS impossible (say/afconvert): ${messageOf(error)}`)
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * Sonde les deux moteurs : Kokoro répond-il, `say` est-il là ?
 * @param {object} config section `tts`
 * @param {number} timeoutMs délai de la sonde
 * @returns {Promise<object>} état lisible par le client et par `curl`
 */
export async function probe(config, timeoutMs = 3000) {
  const url = new URL(config.url)
  url.pathname = '/'
  url.search = ''
  const kokoro = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    .then(async (response) => ({
      reachable: response.ok,
      status: response.status,
      voice: (await response.json().catch(() => null))?.voice ?? null,
    }))
    .catch((error) => ({ reachable: false, error: messageOf(error) }))
  const say = await run('say', ['-v', '?'], { timeout: timeoutMs })
    .then(({ stdout }) => stripAccents(stdout).includes(stripAccents(config.sayVoice ?? 'Amelie')))
    .catch(() => false)
  return { kokoro, say: { available: say, voice: config.sayVoice } }
}

/** `say -v ?` écrit « Amélie » ; la config peut l'écrire sans accent. */
function stripAccents(value) {
  return String(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
