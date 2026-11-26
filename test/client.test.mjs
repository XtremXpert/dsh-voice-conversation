import assert from 'node:assert/strict'
import test from 'node:test'

/**
 * Le client est un module chargé par le ModuleLoader de la page : il appelle
 * `window.__ModuleLoader__.load` au chargement. On pose donc une fenêtre
 * factice, puis on récupère la factory et ses fonctions pures (`__test`).
 */
const loaded = []
globalThis.window = {
  __ModuleLoader__: { load: (module) => { loaded.push(module) } },
}

await import('../client.js')

assert.equal(loaded.length, 1, 'le module client s’enregistre une fois')
const module = loaded[0]
assert.equal(module.id, 'dsh-voice-conversation')

const fakeReact = { createElement: () => null, useCallback: (fn) => fn, useEffect() {}, useRef: () => ({ current: null }), useState: (value) => [value, () => {}] }
const plugin = module.factory((id) => {
  if (id === 'react') return fakeReact
  throw new Error(`module inattendu : ${id}`)
})

assert.deepEqual(plugin.inject, ['slots', 'locale', 'sessions', 'remote', 'remote.speech'])
assert.equal(typeof plugin.apply, 'function')
const { cleanSpeech, capText, splitForSpeech, pickSpeechVoice, encodeWave, toBase64, looksLikeSpeech } = plugin.__test

test('cleanSpeech retire ce que la page ne doit pas lire', () => {
  const spoken = cleanSpeech('# Titre\n\n```js\nconst a = 1\n```\n\nVoir [le journal](https://exemple.test).')
  assert.doesNotMatch(spoken, /const a|```|https?:|\[/)
  assert.match(spoken, /Voir le journal/)
})

test('capText coupe à une phrase et le signale', () => {
  const long = `${'Une phrase courte. '.repeat(30)}Fin.`
  const capped = capText(long, 80)
  assert.ok(capped.length <= 81)
  assert.match(capped, /\.$|…$/)
  assert.equal(capText('Bonjour.', 80), 'Bonjour.')
})

test('splitForSpeech ne perd aucun mot', () => {
  const pieces = splitForSpeech('Un. Deux. Trois. Quatre. Cinq.', 12)
  assert.ok(pieces.length > 1)
  assert.equal(pieces.join(' '), 'Un. Deux. Trois. Quatre. Cinq.')
})

test('pickSpeechVoice préfère une voix française', () => {
  const voices = [
    { name: 'Samantha', lang: 'en-US', voiceURI: 'com.apple.samantha' },
    { name: 'Thomas', lang: 'fr-FR', voiceURI: 'com.apple.thomas' },
    { name: 'Amélie', lang: 'fr-CA', voiceURI: 'com.apple.amelie' },
  ]
  assert.equal(pickSpeechVoice(voices).name, 'Amélie')
  assert.equal(pickSpeechVoice(voices, 'Thomas').name, 'Thomas')
  assert.equal(pickSpeechVoice([{ name: 'Samantha', lang: 'en-US', voiceURI: 'x' }]).name, 'Samantha')
  assert.equal(pickSpeechVoice([]), null)
})

test('encodeWave produit un WAV PCM16 16 kHz mono', () => {
  const samples = new Float32Array(16000)
  for (let i = 0; i < samples.length; i += 1) samples[i] = Math.sin((i / 16000) * 2 * Math.PI * 440) * 0.5
  const wav = encodeWave(samples)
  const view = new DataView(wav.buffer)
  assert.equal(wav.length, 44 + samples.length * 2)
  assert.equal(String.fromCharCode(...wav.subarray(0, 4)), 'RIFF')
  assert.equal(String.fromCharCode(...wav.subarray(8, 12)), 'WAVE')
  assert.equal(view.getUint16(22, true), 1, 'mono')
  assert.equal(view.getUint32(24, true), 16000)
  assert.equal(view.getUint16(34, true), 16)
  let peak = 0
  for (let at = 0; at < samples.length; at += 1) peak = Math.max(peak, Math.abs(view.getInt16(44 + at * 2, true)))
  assert.ok(peak > 15000, `le signal est encodé (crête ${peak})`)
  assert.equal(toBase64(wav).length, Math.ceil(wav.length / 3) * 4)
})

test('un bruit transcrit en langue étrangère ne devient pas un message', () => {
  // Cas réel : bruit de fond, Whisper hallucine « самого Maurice ».
  assert.equal(looksLikeSpeech('самого Maurice'), false)
  assert.equal(looksLikeSpeech('你好'), false)
  assert.equal(looksLikeSpeech(''), false)
  assert.equal(looksLikeSpeech('Bonjour, ceci est un essai.'), true)
  assert.equal(looksLikeSpeech('Oui.'), true)
})
