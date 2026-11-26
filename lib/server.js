/**
 * Le service de synthèse que le navigateur appelle.
 *
 * Le page Web de DSH est servie par le Host ; elle ne peut pas lancer `say`
 * elle-même. Ce service écoute donc sur la boucle locale, synthétise avec
 * Kokoro (ou `say`) et renvoie un WAV que le navigateur joue. Rien ne sort de
 * la machine, aucune clé n'est lue, et le CORS n'autorise que ce qui est
 * nécessaire : la page peut demander un WAV, pas lire autre chose.
 */

import { createServer } from 'node:http'

import { limitSpoken, toSpoken } from './speech-text.js'
import { probe, synthesizeWav } from './tts.js'

/** En-têtes communs : la page vient d'un autre port, sur la même machine. */
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'access-control-expose-headers': 'x-voice-source, x-spoken-chars, x-truncated',
  'cache-control': 'no-store',
}

/**
 * Monter le service HTTP (sans l'écouter).
 * @param {object} options
 * @param {object} options.config configuration résolue
 * @param {object} [options.logger] journal du Host
 * @returns {{start: () => Promise<string>, stop: () => Promise<void>, url: string, port: () => number}}
 */
export function createSpeechService({ config, logger }) {
  /** Une synthèse à la fois : Kokoro est mono-thread et le navigateur n'attend qu'une réponse. */
  let queue = Promise.resolve()
  let listening = 0
  let lastError = null

  const speak = (text) => {
    const run = queue.then(async () => {
      listening += 1
      try {
        const spoken = toSpoken(text)
        if (spoken === '') throw new BadRequest('rien à prononcer après nettoyage')
        const limited = limitSpoken(spoken, config.maxTextChars)
        const result = await synthesizeWav(limited.text, config.tts)
        return { ...result, spoken: limited.text, truncated: limited.truncated }
      } catch (error) {
        lastError = { time: new Date().toISOString(), message: messageOf(error) }
        throw error
      } finally {
        listening -= 1
      }
    })
    queue = run.catch(() => {})
    return run
  }

  const server = createServer((request, response) => {
    void handle(request, response)
  })

  async function handle(request, response) {
    const url = new URL(request.url ?? '/', 'http://localhost')
    const send = (status, body, headers = {}) => {
      response.writeHead(status, { ...CORS, ...headers })
      response.end(body)
    }
    const json = (status, body) => {
      const payload = JSON.stringify(body)
      send(status, payload, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) })
    }

    if (request.method === 'OPTIONS') return send(204, '')
    if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/status')) {
      return json(200, {
        ready: true,
        service: 'dsh-voice-conversation',
        provider: config.tts.provider,
        voice: config.tts.provider === 'say' ? config.tts.sayVoice : config.tts.voice,
        maxTextChars: config.maxTextChars,
        busy: listening > 0,
        lastError,
      })
    }
    if (request.method === 'GET' && url.pathname === '/health') {
      const engines = await probe(config.tts).catch((error) => ({ error: messageOf(error) }))
      return json(200, { ready: true, engines, lastError })
    }
    if (request.method === 'POST' && url.pathname === '/synthesize') {
      const body = await readBody(request, config.maxBodyBytes).catch((error) => {
        json(400, { error: messageOf(error) })
        return undefined
      })
      if (body === undefined) return
      let text
      try {
        text = JSON.parse(body.toString('utf8'))?.text
      } catch {
        return json(400, { error: 'JSON invalide' })
      }
      if (typeof text !== 'string' || text.trim() === '') return json(400, { error: 'texte requis' })
      try {
        const result = await speak(text)
        logger?.info?.(`voice-conversation: ${result.spoken.length} caractères dits (${result.source})`)
        return send(200, result.wav, {
          'content-type': 'audio/wav',
          'content-length': String(result.wav.length),
          'x-voice-source': result.source,
          'x-spoken-chars': String(result.spoken.length),
          'x-truncated': result.truncated ? 'true' : 'false',
        })
      } catch (error) {
        return json(error instanceof BadRequest ? 400 : 502, { error: messageOf(error) })
      }
    }
    return json(404, { error: 'route inconnue' })
  }

  return {
    url: `http://${config.host}:${config.port}`,
    port: () => {
      const address = server.address()
      return typeof address === 'object' && address !== null ? address.port : config.port
    },
    async start() {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(config.port, config.host, () => {
          server.off('error', reject)
          resolve()
        })
      })
      return this.url
    },
    async stop() {
      await new Promise((resolve) => {
        server.closeAllConnections?.()
        server.close(() => { resolve() })
      })
    },
  }
}

/** Erreur de demande : la faute vient du client, pas de la synthèse. */
class BadRequest extends Error {}

function readBody(request, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBytes) {
        reject(new Error(`corps trop gros (> ${maxBytes} octets)`))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => { resolve(Buffer.concat(chunks)) })
    request.on('error', reject)
  })
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}
