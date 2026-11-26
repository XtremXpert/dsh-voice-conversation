import assert from 'node:assert/strict'
import test from 'node:test'

import { createSpeechService } from '../lib/server.js'
import { DEFAULTS, mergeConfig, resolveConfig } from '../lib/config.js'
import { probe, synthesizeWav } from '../lib/tts.js'

/** Section `tts` qui parle par macOS, sans dépendre de Kokoro. */
const SAY_TTS = {
  ...DEFAULTS.tts,
  provider: 'say',
  sayVoice: 'Amelie',
  sampleRate: 24000,
  timeoutMs: 30000,
}

/** Lit les morceaux RIFF d'un WAV : `afconvert` intercale un `fact`. */
function wavChunks(wav) {
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF')
  assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE')
  const chunks = new Map()
  let offset = 12
  while (offset + 8 <= wav.length) {
    const id = wav.subarray(offset, offset + 4).toString('ascii')
    const size = wav.readUInt32LE(offset + 4)
    chunks.set(id, { at: offset + 8, size })
    offset += 8 + size + (size % 2)
  }
  return chunks
}

/** Décrit le WAV reçu par le navigateur : format PCM et durée. */
function wavFormat(wav) {
  const chunks = wavChunks(wav)
  const fmt = chunks.get('fmt ')
  const data = chunks.get('data')
  assert.ok(fmt && data, `morceaux manquants : ${[...chunks.keys()].join(', ')}`)
  return {
    channels: wav.readUInt16LE(fmt.at + 2),
    sampleRate: wav.readUInt32LE(fmt.at + 4),
    bits: wav.readUInt16LE(fmt.at + 14),
    dataBytes: data.size,
  }
}

test('say produit un WAV mono 24 kHz que le navigateur sait lire', async () => {
  const result = await synthesizeWav('Bonjour, ceci est un essai de synthèse.', SAY_TTS)
  assert.equal(result.source, 'say')
  const header = wavFormat(result.wav)
  assert.equal(header.channels, 1)
  assert.equal(header.sampleRate, 24000)
  assert.equal(header.bits, 16)
  assert.ok(header.dataBytes > 8000, `audio trop court : ${header.dataBytes} octets`)
})

test('un Kokoro injoignable bascule sur say au lieu d’échouer', async () => {
  const result = await synthesizeWav('Bonjour.', {
    ...SAY_TTS,
    provider: 'kokoro',
    url: 'http://127.0.0.1:9/synthesize',
    fallbackToSay: true,
  })
  assert.equal(result.source, 'say')
  assert.match(result.fallbackOf, /injoignable/)
  wavFormat(result.wav)
})

test('resolveConfig laisse l’environnement surcharger le port et la voix', () => {
  const config = resolveConfig({}, {
    DSH_VOICE_CONVERSATION_PORT: '9040',
    DSH_VOICE_CONVERSATION_SAY_VOICE: 'Thomas',
  })
  assert.equal(config.port, 9040)
  assert.equal(config.tts.sayVoice, 'Thomas')
  assert.equal(config.tts.provider, 'kokoro', 'les défauts restent')
})

test('mergeConfig fusionne en profondeur sans muter les défauts', () => {
  const merged = mergeConfig(DEFAULTS, { tts: { sayVoice: 'Thomas' }, maxTextChars: 500 })
  assert.equal(merged.tts.sayVoice, 'Thomas')
  assert.equal(merged.tts.voice, DEFAULTS.tts.voice)
  assert.equal(merged.maxTextChars, 500)
  assert.equal(DEFAULTS.tts.sayVoice, 'Amelie')
})

test('le service répond sur /status, /synthesize et le CORS', async () => {
  const config = resolveConfig({ port: 0, tts: SAY_TTS })
  const service = createSpeechService({ config, logger: { info() {} } })
  await service.start()
  const base = `http://127.0.0.1:${service.port()}`
  try {
    const status = await fetch(`${base}/status`)
    assert.equal(status.status, 200)
    assert.equal(status.headers.get('access-control-allow-origin'), '*')
    const body = await status.json()
    assert.equal(body.ready, true)
    assert.equal(body.maxTextChars, config.maxTextChars)

    const preflight = await fetch(`${base}/synthesize`, { method: 'OPTIONS' })
    assert.equal(preflight.status, 204)
    assert.match(preflight.headers.get('access-control-allow-methods'), /POST/)

    const response = await fetch(`${base}/synthesize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '## Titre\n\nLe **service** répond.\n\n```js\nconst x = 1\n```' }),
    })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'audio/wav')
    assert.equal(response.headers.get('x-voice-source'), 'say')
    const spoken = Number(response.headers.get('x-spoken-chars'))
    assert.ok(spoken > 10 && spoken < 60, `texte parlé inattendu : ${spoken} caractères`)
    wavFormat(Buffer.from(await response.arrayBuffer()))
  } finally {
    await service.stop()
  }
})

test('le service refuse un texte vide et une route inconnue', async () => {
  const config = resolveConfig({ port: 0, tts: SAY_TTS })
  const service = createSpeechService({ config })
  await service.start()
  const base = `http://127.0.0.1:${service.port()}`
  try {
    const empty = await fetch(`${base}/synthesize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '   ' }),
    })
    assert.equal(empty.status, 400)
    const missing = await fetch(`${base}/nope`)
    assert.equal(missing.status, 404)
  } finally {
    await service.stop()
  }
})

test('probe voit la voix macOS et un Kokoro absent', async () => {
  const health = await probe({ ...SAY_TTS, provider: 'kokoro', url: 'http://127.0.0.1:9/synthesize' })
  assert.equal(health.say.available, true)
  assert.equal(health.kokoro.reachable, false)
})
