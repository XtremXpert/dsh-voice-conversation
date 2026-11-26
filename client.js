/**
 * `dsh-voice-conversation` — mode conversation mains libres, côté navigateur.
 *
 * La boucle : le micro écoute, un silence met fin à l'énoncé, Whisper le
 * transcrit, le message part tout seul dans la session, et la réponse est lue
 * à voix haute avant que l'écoute reprenne. Le pont Wazo fait exactement le
 * même travail sur une ligne téléphonique (`lib/calls.js`) ; ici le tour de
 * parole est le tour normal de la session : outils, mémoire et preset compris.
 *
 * La page ne peut pas lancer `say` : la moitié Host expose donc le service de
 * synthèse sur la boucle locale (port 9033), et la page joue le WAV renvoyé.
 * Sans service joignable, on retombe sur les voix du navigateur.
 *
 * Le module est chargé par le ModuleLoader du page : il n'a pas de build, ses
 * dépendances se limitent à `react`, fourni par la table de modules.
 */

window.__ModuleLoader__.load({
  id: 'dsh-voice-conversation',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    /** Espace de noms des libellés de ce plugin. */
    const NS = 'voiceConversation'

    /** Service de synthèse local, ouvert par la moitié Host du même bundle. */
    const SERVICE_URL = 'http://127.0.0.1:9033'

    /** Le Host attend un WAV canonique 16 kHz mono PCM16. */
    const TARGET_RATE = 16000

    /** Réglages de la boucle, en un seul endroit pour les ajuster. */
    /** Une couleur par phase : le point doit dire l'état, pas seulement le son. */
    const PHASE_COLORS = {
      starting: '#8e8e93',
      listening: '#2f9e44',
      transcribing: '#e8a33d',
      thinking: '#247bbf',
      speaking: '#7c5cd6',
      error: '#d9534f',
    }

    const VAD = {
      /** Énergie RMS au-dessus de laquelle on considère qu'une voix parle. */
      threshold: 0.02,
      /** Silence qui clôt l'énoncé. */
      endSilenceMs: 900,
      /** Une toux ou un clic ne déclenche pas un tour. */
      minSpeechMs: 600,
      /** Sans un mot, on redonne la parole au lieu d'attendre indéfiniment. */
      noSpeechMs: 15000,
      /** Silence au-delà duquel on oublie un énoncé avorté (bruit seul). */
      forgetMs: 3000,
      /** Un monologue se coupe ici, comme le plafond du pont. */
      maxUtteranceMs: 45000,
      tickMs: 100,
    }

    /** Plafond du texte lu quand la synthèse locale manque (voix du navigateur). */
    const SPOKEN_LIMIT = 700

    // ---------------------------------------------------------------------
    // Texte : ce qui se dit (le Host refait ce nettoyage, en autorité, pour
    // la synthèse locale ; ici c'est le repli navigateur qui en a besoin).
    // ---------------------------------------------------------------------

    /** Retirer ce qui ne se prononce pas : blocs de code, balisage, URL. */
    function cleanSpeech(text) {
      if (typeof text !== 'string' || text === '') return ''
      return text
        .replace(/```[\s\S]*?(?:```|$)/g, ' ')
        .replace(/`([^`]*)`/g, '$1')
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/https?:\/\/\S+/g, ' ')
        .replace(/[*_~#>|]/g, ' ')
        .replace(/^\s*[-+]\s+/gm, '')
        .replace(/\s+/g, ' ')
        .trim()
    }

    /** Couper à une frontière de phrase, plutôt qu'au milieu d'un mot. */
    function capText(text, max) {
      const limit = Number.isInteger(max) && max > 0 ? max : SPOKEN_LIMIT
      if (text.length <= limit) return text
      const window = text.slice(0, limit)
      const sentence = window.search(/[.!?…][^.!?…]*$/)
      if (sentence > limit * 0.4) return window.slice(0, sentence + 1).trim()
      const space = window.lastIndexOf(' ')
      return `${(space > 0 ? window.slice(0, space) : window).replace(/[\s,;:]+$/, '')}…`
    }

    /** Découper en morceaux que la synthèse du navigateur dit d'un trait. */
    function splitForSpeech(text, maxChars = 220) {
      const pieces = []
      let rest = text.trim()
      while (rest !== '') {
        if (rest.length <= maxChars) { pieces.push(rest); break }
        const window = rest.slice(0, maxChars)
        const sentence = window.search(/[.!?…][^.!?…]*$/)
        const at = sentence > maxChars * 0.4 ? sentence + 1 : Math.max(1, window.lastIndexOf(' '))
        pieces.push(rest.slice(0, at).trim())
        rest = rest.slice(at).trim()
      }
      return pieces.filter((piece) => piece !== '')
    }

    /**
     * Choisir une voix française du navigateur.
     * @param {readonly SpeechSynthesisVoice[]} voices voix disponibles
     * @param {string} [preferred] nom ou identifiant demandé
     * @returns {SpeechSynthesisVoice | null} voix retenue
     */
    function pickSpeechVoice(voices, preferred) {
      if (!Array.isArray(voices) || voices.length === 0) return null
      if (preferred) {
        const wanted = String(preferred).toLowerCase()
        const hit = voices.find((voice) => String(voice.name).toLowerCase() === wanted || String(voice.voiceURI).toLowerCase() === wanted)
        if (hit) return hit
      }
      const french = voices.filter((voice) => /^fr\b/i.test(voice.lang) || /^fr[-_]/i.test(voice.lang))
      return french.find((voice) => /[-_]CA$/i.test(voice.lang))
        ?? french.find((voice) => /[-_]FR$/i.test(voice.lang))
        ?? french[0]
        ?? voices[0]
        ?? null
    }

    // ---------------------------------------------------------------------
    // Audio : capture du micro et WAV canonique
    // ---------------------------------------------------------------------

    /** Encode des échantillons mono en WAV PCM16 little-endian. */
    function encodeWave(samples, sampleRate = TARGET_RATE) {
      const bytes = new Uint8Array(44 + samples.length * 2)
      const view = new DataView(bytes.buffer)
      const text = (at, value) => { for (let i = 0; i < value.length; i += 1) bytes[at + i] = value.charCodeAt(i) }
      text(0, 'RIFF'); view.setUint32(4, bytes.length - 8, true); text(8, 'WAVE'); text(12, 'fmt ')
      view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true)
      view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true)
      view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, 'data')
      view.setUint32(40, samples.length * 2, true)
      for (let i = 0; i < samples.length; i += 1) {
        const value = Math.max(-1, Math.min(1, samples[i]))
        view.setInt16(44 + i * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true)
      }
      return bytes
    }

    /** Base64 canonique, sans préfixe data URL (contrat de la Remote `speech`). */
    function toBase64(bytes) {
      let text = ''
      for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192))
      return btoa(text)
    }

    /**
     * Une acquisition du micro, du premier niveau mesuré au WAV final.
     * `level()` sert au VAD : l'analyseur lit le signal sans toucher au
     * MediaRecorder, donc la détection ne coupe pas l'enregistrement.
     */
    /**
     * Le son de la réflexion, d'après le lever du soleil de Strauss.
     *
     * Trois notes qui montent — do, sol, do — puis l'accord tenu, et une
     * descente lente par la mineure et la sous-dominante avant de revenir.
     * Version électronique : deux sinus très légèrement désaccordés donnent le
     * battement de l'orgue, sans en avoir le poids.
     *
     * Boucle de 32 s, tout est écrit à l'avance : aucune note tirée au hasard,
     * donc la boucle se referme exactement. Deux modes : la transcription ne
     * joue que le motif et les accords, la rédaction ajoute la ligne et les
     * étincelles.
     */
    const CUE_KEY = 'dsh-voice-conversation:cue'
    const CUE_DEFAULTS = { enabled: true, volume: 0.12 }

    const BEAT_MS = 1000 // 60 bpm : une pulsation par seconde
    const BAR_MS = 4 * BEAT_MS
    const BARS = 8
    const PERIOD_MS = BARS * BAR_MS

    /** Fréquence d'une note MIDI. */
    function midiToHz(midi) {
      return 440 * 2 ** ((midi - 69) / 12)
    }

    /**
     * Toutes les notes de la boucle, écrites une fois.
     * `t` en secondes depuis le début, `layer` distingue ce qui reste en mode
     * allégé (`motif`, `pad`) de ce qui n'apparaît qu'en rédaction.
     */
    function buildEvents() {
      const events = []
      const add = (t, midi, dur, type, amp, decay, attack, layer, detune = 0) => {
        events.push({ t, midi, dur, type, amp, decay, attack, layer, detune })
      }
      // Le motif du lever.
      add(0.0, 36, 0.55, 'triangle', 0.22, 1.1, 0.01, 'motif')
      add(0.55, 43, 0.55, 'triangle', 0.22, 1.1, 0.01, 'motif')
      add(1.1, 48, 2.4, 'triangle', 0.26, 2.0, 0.01, 'motif')
      // L'accord tenu, à la manière d'un orgue : deux sinus désaccordés.
      for (const midi of [48, 60, 64, 67, 72]) {
        add(1.1, midi, 3.2, 'sine', 0.072, null, 0.35, 'pad')
        add(1.1, midi, 3.2, 'sine', 0.050, null, 0.45, 'pad', 5)
      }
      // Le développement : C, Am, F, C, G, F.
      const progression = [
        [8, [48, 60, 64, 67], 0.10],
        [12, [45, 57, 60, 64], 0.09],
        [16, [41, 53, 57, 60], 0.09],
        [20, [48, 60, 64, 67], 0.10],
        [24, [43, 55, 59, 62], 0.09],
        [28, [41, 53, 57, 60], 0.09],
      ]
      for (const [t, chord, amp] of progression) {
        for (const midi of chord) {
          add(t, midi, 4.4, 'sine', amp, null, 0.35, 'pad')
          add(t, midi, 4.4, 'sine', amp * 0.7, null, 0.45, 'pad', 5)
        }
      }
      // La ligne lente, au-dessus.
      for (const [t, midi, dur] of [[8, 72, 2], [12, 76, 2], [16, 77, 2], [20, 79, 2], [24, 77, 2], [28, 72, 3]]) {
        add(t, midi, dur, 'triangle', 0.055, 1.2, 0.08, 'lead')
      }
      // Les étincelles hautes, rares.
      for (const [t, midi] of [[1.1, 84], [13, 88], [22, 91], [30, 84]]) {
        add(t, midi, 0.5, 'sine', 0.035, 0.25, 0.004, 'lead')
      }
      return events.sort((left, right) => left.t - right.t)
    }

    const EVENTS = buildEvents()

    function readCue() {
      try {
        const stored = JSON.parse(window.localStorage?.getItem(CUE_KEY) ?? '{}')
        return {
          enabled: typeof stored.enabled === 'boolean' ? stored.enabled : CUE_DEFAULTS.enabled,
          volume: Number.isFinite(stored.volume) ? Math.min(0.3, Math.max(0, stored.volume)) : CUE_DEFAULTS.volume,
        }
      } catch { return { ...CUE_DEFAULTS } }
    }

    function writeCue(next) {
      try { window.localStorage?.setItem(CUE_KEY, JSON.stringify(next)) } catch { /* page sans stockage */ }
    }

    class Cue {
      constructor() {
        this.context = null
        this.master = null
        this.timer = null
        this.mode = null
        this.cursor = 0
        this.loopStart = 0
      }

      /** Ouvrir le contexte au premier geste de l'utilisateur. */
      start() {
        const Context = window.AudioContext ?? window.webkitAudioContext
        if (Context === undefined) return
        if (this.context !== null && this.context.state !== 'closed') return
        try {
          this.context = new Context()
          this.master = this.context.createGain()
          this.master.gain.value = 0
          this.master.connect(this.context.destination)
        } catch {
          this.context = null
          this.master = null
        }
      }

      /** Émettre une note : attaque, tenue, extinction. */
      emit(begin, event) {
        const context = this.context
        if (context === null || this.master === null) return
        const oscillator = context.createOscillator()
        const envelope = context.createGain()
        oscillator.type = event.type
        oscillator.frequency.value = midiToHz(event.midi)
        if (event.detune !== 0) oscillator.detune.value = event.detune
        envelope.gain.setValueAtTime(0, begin)
        envelope.gain.linearRampToValueAtTime(event.amp, begin + Math.max(0.004, event.attack))
        if (event.decay === null) {
          envelope.gain.setValueAtTime(event.amp, begin + event.dur * 0.75)
          envelope.gain.linearRampToValueAtTime(0, begin + event.dur)
        } else {
          envelope.gain.exponentialRampToValueAtTime(0.001, begin + event.dur)
        }
        oscillator.connect(envelope)
        envelope.connect(this.master)
        oscillator.start(begin)
        oscillator.stop(begin + event.dur + 0.05)
      }

      /** Programmer ce qui entre dans la fenêtre de 1,5 s à venir. */
      pump() {
        const context = this.context
        if (context === null) return
        const horizon = context.currentTime + 1.5
        for (;;) {
          if (this.cursor >= EVENTS.length) {
            this.loopStart += PERIOD_MS / 1000
            this.cursor = 0
          }
          const event = EVENTS[this.cursor]
          if (this.loopStart + event.t > horizon) return
          if (this.mode === 'full' || event.layer !== 'lead') {
            this.emit(this.loopStart + event.t, event)
          }
          this.cursor += 1
        }
      }

      /**
       * Faire tourner la boucle dans un mode donné.
       * @param {'full'|'light'} mode rédaction complète ou transcription allégée
       */
      startLoop(mode = 'full') {
        const settings = readCue()
        if (!settings.enabled) return
        this.start()
        const context = this.context
        if (context === null) return
        void context.resume?.()
        this.master.gain.setTargetAtTime(settings.volume, context.currentTime, 0.02)
        if (this.timer !== null && this.mode === mode) return
        if (this.timer !== null) { clearInterval(this.timer); this.timer = null }
        this.mode = mode
        this.cursor = 0
        this.loopStart = context.currentTime + 0.08
        this.timer = setInterval(() => { this.pump() }, 100)
        this.pump()
      }

      /** Couper net : silence immédiat, puis arrêt de la programmation. */
      stopLoop() {
        if (this.timer !== null) { clearInterval(this.timer); this.timer = null }
        this.mode = null
        if (this.master !== null && this.context !== null) {
          this.master.gain.cancelScheduledValues?.(this.context.currentTime)
          this.master.gain.setTargetAtTime(0, this.context.currentTime, 0.01)
        }
      }

      /** Jouer une boucle complète, pour le bouton « Écouter ». */
      preview() {
        this.start()
        const context = this.context
        if (context === null) return
        void context.resume?.()
        this.master.gain.setTargetAtTime(readCue().volume, context.currentTime, 0.02)
        for (const event of EVENTS) {
          if (event.t > 8) continue
          this.emit(context.currentTime + 0.1 + event.t, event)
        }
        setTimeout(() => { this.stopLoop() }, 8800)
      }

      /** Fermer le contexte quand la boucle s'arrête. */
      dispose() {
        this.stopLoop()
        const context = this.context
        this.context = null
        this.master = null
        if (context !== null && context.state !== 'closed') void context.close().catch(() => {})
      }
    }

    class Capture {
      constructor() {
        this.stream = null
        this.recorder = null
        this.context = null
        this.analyser = null
        this.buffer = null
        this.chunks = []
        this.disposed = false
      }

      /** Ouvrir le micro et démarrer l'enregistrement. */
      async start() {
        const devices = navigator.mediaDevices
        if (!devices?.getUserMedia) throw new Error('micro-indisponible')
        this.stream = await devices.getUserMedia({
          audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
          video: false,
        })
        if (this.disposed) { this.#release(); return }
        this.context = new AudioContext()
        await this.context.resume?.()
        this.analyser = this.context.createAnalyser()
        this.analyser.fftSize = 1024
        this.buffer = new Float32Array(this.analyser.fftSize)
        this.context.createMediaStreamSource(this.stream).connect(this.analyser)
        this.recorder = new MediaRecorder(this.stream)
        this.recorder.ondataavailable = (event) => { if (event.data.size > 0) this.chunks.push(event.data) }
        this.recorder.start()
      }

      /** Niveau RMS courant, entre 0 et 1. */
      level() {
        if (!this.analyser || !this.buffer) return 0
        this.analyser.getFloatTimeDomainData(this.buffer)
        let sum = 0
        for (const sample of this.buffer) sum += sample * sample
        return Math.sqrt(sum / this.buffer.length)
      }

      /** Arrêter la capture et rendre le WAV 16 kHz mono. */
      async stop() {
        const recorder = this.recorder
        const context = this.context
        if (!recorder || !context || recorder.state !== 'recording') {
          await this.dispose()
          return null
        }
        try {
          await new Promise((resolve, reject) => {
            recorder.onstop = () => { resolve() }
            recorder.onerror = () => { reject(new Error('enregistrement-interrompu')) }
            recorder.stop()
          })
          const blob = new Blob(this.chunks, { type: recorder.mimeType })
          if (blob.size === 0) return null
          const decoded = await context.decodeAudioData(await blob.arrayBuffer())
          const frames = Math.max(1, Math.floor(decoded.duration * TARGET_RATE))
          const offline = new OfflineAudioContext(1, frames, TARGET_RATE)
          const source = offline.createBufferSource()
          source.buffer = decoded
          source.connect(offline.destination)
          source.start()
          const rendered = await offline.startRendering()
          return encodeWave(rendered.getChannelData(0))
        } finally {
          await this.dispose()
        }
      }

      /** Libérer micro, analyseur et contexte audio. */
      async dispose() {
        this.disposed = true
        if (this.recorder?.state === 'recording') {
          try { this.recorder.stop() } catch { /* déjà arrêté */ }
        }
        this.chunks = []
        this.#release()
        const context = this.context
        this.context = null
        this.analyser = null
        this.buffer = null
        if (context && context.state !== 'closed') await context.close().catch(() => {})
      }

      #release() {
        this.stream?.getTracks().forEach((track) => { track.stop() })
        this.stream = null
      }
    }

    // ---------------------------------------------------------------------
    // État observable par le composant (getSnapshot / subscribe)
    // ---------------------------------------------------------------------

    /** Petit magasin compatible avec les hooks de slot du harnais. */
    function createStore(initial) {
      let state = initial
      const listeners = new Set()
      return {
        getSnapshot: () => state,
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        set(patch) {
          state = { ...state, ...patch }
          for (const listener of listeners) listener()
        },
      }
    }

    // ---------------------------------------------------------------------
    // Le tour de parole
    // ---------------------------------------------------------------------

    /**
     * Une boucle par session : écoute, transcrit, envoie, lit la réponse,
     * réécoute. Les phases servent le libellé du bouton et les garde-fous.
     */
    class VoiceLoop {
      constructor(ctx, sessionId, translate) {
        this.ctx = ctx
        this.sessionId = sessionId
        this.translate = translate ?? ((key, fallback) => fallback ?? key)
        this.store = createStore({ phase: 'off', hint: '', level: 0 })
        this.capture = null
        this.audio = null
        this.audioUrl = null
        this.utterance = null
        this.expecting = false
        this.lastReply = ''
        this.unsubscribe = null
        this.generation = 0
        this.lastEngine = null
        this.finishPlayback = null
        this.cue = new Cue()
        // Un seul endroit décide du son : la phase publiée par la boucle.
        this.unsubscribeCue = this.store.subscribe(() => {
          const phase = this.store.getSnapshot().phase
          if (phase === 'thinking') this.cue.startLoop('full')
          else if (phase === 'transcribing') this.cue.startLoop('light')
          else this.cue.stopLoop()
        })
      }

      /** État courant. */
      get phase() { return this.store.getSnapshot().phase }

      /** Basculer le mode : allumé → écoute, éteint → tout s'arrête. */
      async toggle() {
        if (this.phase === 'off') await this.start()
        else await this.stop()
      }

      /** Démarrer : s'abonner au journal de la session, puis écouter. */
      async start() {
        if (this.#binding() === undefined) { this.#fail('session-introuvable'); return }
        this.cue.start()
        this.#watchEvents()
        await this.#listen()
      }

      /** Arrêter proprement : capture, lecture, abonnement. */
      async stop() {
        this.generation += 1
        this.expecting = false
        const capture = this.capture
        this.capture = null
        await capture?.dispose()
        this.#stopSpeaking()
        this.unsubscribe?.()
        this.unsubscribe = null
        this.store.set({ phase: 'off', hint: '', level: 0 })
        this.cue.dispose()
      }

      /** Interrompre la voix de l'agent et reprendre l'écoute (barge-in). */
      async interrupt() {
        if (this.phase !== 'speaking' && this.phase !== 'thinking') return
        this.generation += 1
        this.#stopSpeaking()
        await this.#listen()
      }

      /** Libérer la boucle quand le plugin quitte. */
      async dispose() { await this.stop() }

      // -- session ---------------------------------------------------------

      #binding() {
        try { return this.ctx.sessions?.binding(this.sessionId) } catch { return undefined }
      }

      #watchEvents() {
        const binding = this.#binding()
        if (binding === undefined) return
        this.unsubscribe?.()
        this.unsubscribe = binding.eventSource.subscribe(() => { this.#onWindow(binding.eventSource.getSnapshot().change) })
      }

      /** Le journal publie des deltas : on ne lit que ceux d'un tour qu'on a lancé. */
      #onWindow(change) {
        if (!this.expecting || change === undefined) return
        if (change.kind === 'settle-assistant') {
          const event = change.entry?.event
          if (event?.type === 'assistant/message') this.#captureReply(event)
          return
        }
        if (change.kind !== 'append') return
        for (const entry of change.entries) {
          if (entry?.type !== 'event') continue
          const event = entry.event
          if (event.type === 'assistant/message') { this.#captureReply(event); continue }
          if (event.type === 'turn/end') { this.expecting = false; void this.#respond(this.lastReply); return }
        }
      }

      #captureReply(event) {
        const content = event?.data?.message?.content
        let text = ''
        if (typeof content === 'string') text = content
        else if (Array.isArray(content)) {
          text = content.filter((block) => block?.type === 'text' && typeof block.text === 'string')
            .map((block) => block.text).join(' ')
        }
        text = text.trim()
        if (text !== '') this.lastReply = text
      }

      // -- écoute ----------------------------------------------------------

      /** Écoute jusqu'à un énoncé, puis transcrit et envoie. */
      async #listen() {
        const generation = ++this.generation
        console.debug('[conv] listen start gen', generation)
        this.store.set({ phase: 'listening', hint: '', level: 0 })
        while (generation === this.generation) {
          const capture = new Capture()
          this.capture = capture
          try {
            await capture.start()
          } catch (error) {
            this.capture = null
            this.#fail(microphoneKey(error))
            return
          }
          const outcome = await this.#awaitUtterance(capture, generation)
          console.debug('[conv] outcome', outcome, 'gen', generation)
          if (generation !== this.generation) { await capture.dispose(); return }
          if (outcome === 'speech') {
            // Toute la chaîne est sous surveillance : une exception ici laissait
            // la boucle morte en phase « écoute », sans message ni reprise.
            try {
              const wav = await capture.stop()
              this.capture = null
              console.debug('[conv] wav', wav === null ? 'VIDE' : wav.byteLength + 'o')
              if (wav === null) {
                this.store.set({ phase: 'listening', hint: this.translate('hint.nothingHeard', 'Rien entendu.') })
                continue
              }
              const text = await this.#transcribe(wav, generation)
              if (text === null || generation !== this.generation) return
              if (text === '' || !looksLikeSpeech(text)) {
                console.debug('[conv] énoncé rejeté', JSON.stringify(text).slice(0, 80))
                this.store.set({ phase: 'listening', hint: this.translate('hint.noise', 'Bruit ignoré.') })
                continue
              }
              await this.#send(text, generation)
              return
            } catch (error) {
              this.capture = null
              console.error('[conv] traitement de l’énoncé', error)
              this.#fail('traitement-echoue', messageOf(error))
              return
            }
          }
          await capture.dispose()
          this.capture = null
          if (outcome === 'cancelled') return
        }
      }

      /**
       * Attendre la fin d'un énoncé.
       * @returns {'speech'|'silence'|'max'|'cancelled'} ce qui a clos l'attente
       */
      #awaitUtterance(capture, generation) {
        return new Promise((resolve) => {
          const started = performance.now()
          let lastTick = started
          let voicedMs = 0
          let lastVoiceAt = 0
          const timer = setInterval(() => {
            if (generation !== this.generation) { clearInterval(timer); resolve('cancelled'); return }
            const level = capture.level()
            const now = performance.now()
            const dt = now - lastTick
            lastTick = now
            if (!this._lastTrace || now - this._lastTrace >= 1000) {
              this._lastTrace = now
              console.debug('[conv] level', level.toFixed(3), 'voicedMs', Math.round(voicedMs), 'gen', generation)
            }
            this.store.set({ level })
            if (level >= VAD.threshold) {
              voicedMs += dt
              lastVoiceAt = now
              if (voicedMs >= VAD.maxUtteranceMs) { clearInterval(timer); resolve('speech'); return }
              return
            }
            if (lastVoiceAt === 0) {
              if (now - started >= VAD.noSpeechMs) { clearInterval(timer); resolve('silence') }
              return
            }
            const silentFor = now - lastVoiceAt
            if (voicedMs >= VAD.minSpeechMs && silentFor >= VAD.endSilenceMs) {
              clearInterval(timer); resolve('speech'); return
            }
            // Une parole hachée par le seuil ne doit pas être jetée : on ne remet
            // le compteur à zéro qu'après une vraie pause, pas après un creux.
            if (silentFor >= VAD.forgetMs) { voicedMs = 0; lastVoiceAt = 0 }
          }, VAD.tickMs)
        })
      }

      /** Transcrire : Whisper local, par la Remote `speech` déjà branchée. */
      async #transcribe(wav, generation) {
        // `remote.speech` est un namespace monté dynamiquement : y accéder
        // avant son montage lève, et `?.` n'y changerait rien.
        let remote
        try { remote = this.ctx.remote?.speech } catch { remote = undefined }
        console.debug('[conv] remote.speech', remote === undefined ? 'ABSENT' : 'ok', 'octets', wav?.byteLength)
        if (remote === undefined) { this.#fail('transcription-indisponible'); return null }
        this.store.set({ phase: 'transcribing' })
        try {
          const result = await remote.transcribe({ audioBase64: toBase64(wav) }, AbortSignal.timeout(60000))
          if (generation !== this.generation) return null
          // La Remote répond une enveloppe `{ok, value: {text}}` — pas `{text}`.
          if (result?.ok === false) {
            this.#fail('transcription-failed', result?.error?.message)
            return null
          }
          const text = result?.value?.text ?? result?.text ?? ''
          console.debug('[conv] transcription', String(text).length, 'caractères')
          return String(text).trim()
        } catch (error) {
          if (generation !== this.generation) return null
          this.#fail('transcription-failed', messageOf(error))
          return null
        }
      }

      /** Envoyer le message : c'est la soumission normale de la session. */
      async #send(text, generation) {
        const binding = this.#binding()
        if (binding === undefined) { this.#fail('session-introuvable'); return }
        this.expecting = true
        this.lastReply = ''
        this.store.set({ phase: 'thinking', hint: text })
        try {
          const result = await binding.session.prompt([{ type: 'text', text }], 'queue')
          if (generation !== this.generation) return
          if (result?.ok === false) {
            this.expecting = false
            this.#fail('envoi-refuse', result?.error?.message)
          }
        } catch (error) {
          if (generation !== this.generation) return
          this.expecting = false
          this.#fail('envoi-refuse', messageOf(error))
        }
      }

      // -- parole ----------------------------------------------------------

      /** Lire la réponse, puis rendre la parole au micro. */
      async #respond(text) {
        const generation = this.generation
        if (typeof text !== 'string' || text.trim() === '') {
          this.store.set({ phase: 'listening', hint: this.translate('hint.noReply', 'Réponse vide.') })
          await this.#listen()
          return
        }
        await this.#speak(text, generation)
        if (generation !== this.generation) return
        await this.#listen()
      }

      /** Synthèse locale d'abord, voix du navigateur en repli. */
      async #speak(text, generation) {
        this.store.set({ phase: 'speaking', hint: '' })
        try {
          const response = await fetch(`${SERVICE_URL}/synthesize`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text }),
          })
          if (!response.ok) throw new Error(`service ${response.status}`)
          const blob = await response.blob()
          this.lastEngine = response.headers.get('x-voice-source') ?? 'service'
          if (generation !== this.generation) return
          const truncated = response.headers.get('x-truncated') === 'true'
          if (truncated) this.store.set({ hint: this.translate('hint.truncated', 'Réponse longue : la voix s’est arrêtée, la suite est à l’écran.') })
          await this.#play(blob, generation)
        } catch (error) {
          this.lastEngine = 'navigateur'
          await this.#speakHere(text, generation)
        }
      }

      /** Jouer un WAV ; la promesse se résout quand la voix se tait. */
      #play(blob, generation) {
        const url = URL.createObjectURL(blob)
        this.audioUrl = url
        const audio = new Audio(url)
        this.audio = audio
        return new Promise((resolve) => {
          const finish = () => {
            if (this.audio === audio) this.audio = null
            if (this.audioUrl === url) this.audioUrl = null
            if (this.finishPlayback === finish) this.finishPlayback = null
            URL.revokeObjectURL(url)
            resolve()
          }
          // `stop()` et l'interruption doivent résoudre cette promesse, sinon
          // le tour resterait suspendu sur une lecture annulée.
          this.finishPlayback = finish
          audio.onended = finish
          audio.onerror = finish
          audio.play().catch(finish)
          if (generation !== this.generation) finish()
        })
      }

      /** Repli : `speechSynthesis` du navigateur, morceau par morceau. */
      async #speakHere(text, generation) {
        const synth = window.speechSynthesis
        if (!synth) { this.#fail('voix-indisponible'); return }
        const voice = pickSpeechVoice(synth.getVoices?.() ?? [])
        const pieces = splitForSpeech(capText(cleanSpeech(text), SPOKEN_LIMIT))
        for (const piece of pieces) {
          if (generation !== this.generation) return
          await new Promise((resolve) => {
            const utterance = new SpeechSynthesisUtterance(piece)
            utterance.lang = voice?.lang ?? 'fr-CA'
            if (voice) utterance.voice = voice
            this.utterance = utterance
            utterance.onend = () => { resolve() }
            utterance.onerror = () => { resolve() }
            synth.speak(utterance)
          })
          this.utterance = null
        }
      }

      #stopSpeaking() {
        const audio = this.audio
        if (audio) { audio.onended = null; audio.onerror = null; try { audio.pause() } catch { /* déjà fini */ } this.audio = null }
        if (this.audioUrl) { URL.revokeObjectURL(this.audioUrl); this.audioUrl = null }
        try { window.speechSynthesis?.cancel() } catch { /* pas de synthèse */ }
        this.utterance = null
        const finish = this.finishPlayback
        this.finishPlayback = null
        finish?.()
      }

      // -- erreurs ---------------------------------------------------------

      #fail(key, detail) {
        console.warn('[conv] FAIL', key, detail ?? '')
        this.store.set({ phase: 'error', hint: this.translate(`error.${key}`, key) + (detail ? ` — ${detail}` : '') })
        this.#stopSpeaking()
        this.capture?.dispose()
        this.capture = null
      }
    }

    /**
     * Un texte prononçable : au moins deux lettres latines. Whisper, sur du
     * bruit seul, invente des phrases — parfois en cyrillique ou en chinois.
     * Envoyer cela à la session, c'est parler à la place de l'humain.
     * @param {string} text transcription brute
     */
    function looksLikeSpeech(text) {
      const value = String(text ?? '')
      const latin = value.match(/[A-Za-zÀ-ÖØ-öø-ÿ]/g)?.length ?? 0
      const foreign = value.match(/[\u0400-\u04FF\u4E00-\u9FFF\u3040-\u30FF\uAC00-\uD7AF]/g)?.length ?? 0
      if (latin < 2) return false
      // Un énoncé français peut citer un mot étranger ; une hallucination de
      // bruit est surtout étrangère. On refuse quand l'autre écriture domine.
      return foreign < 2 || foreign < latin / 2
    }

    function messageOf(error) {
      return error instanceof Error ? error.message : String(error)
    }

    function microphoneKey(error) {
      const name = error?.name
      if (name === 'NotAllowedError') return 'permission'
      if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'deviceMissing'
      if (error instanceof Error && error.message === 'micro-indisponible') return 'unavailable'
      return 'unknown'
    }

    // ---------------------------------------------------------------------
    // Le bouton
    // ---------------------------------------------------------------------

    /** Libellés de repli : la locale du plugin les remplace quand elle est chargée. */
    const FALLBACK = {
      'button.off': 'Conversation',
      'button.on': 'Conversation',
      'state.off': 'Mode conversation éteint',
      'state.starting': 'Ouverture du micro…',
      'state.listening': 'Je vous écoute…',
      'state.transcribing': 'Transcription…',
      'state.thinking': 'L’agent réfléchit…',
      'state.speaking': 'Il répond…',
      'state.error': 'Erreur',
      'action.interrupt': 'Interrompre',
      'action.stop': 'Arrêter',
      'button.enter': 'Passer en mode conversation',
      'action.leave': 'Quitter le mode conversation',
      'error.permission': 'Micro refusé : autorisez le microphone pour cette page.',
      'error.deviceMissing': 'Aucun microphone disponible.',
      'error.unavailable': 'Le micro exige HTTPS ou la boucle locale.',
      'error.session-introuvable': 'Session introuvable.',
      'error.traitement-echoue': 'Traitement de l’énoncé impossible.',
      'error.transcription-indisponible': 'La Saisie vocale n’est pas montée : activez le plugin Saisie vocale.',
      'error.envoi-refuse': 'L’envoi a été refusé.',
      'error.voix-indisponible': 'Ni service de synthèse ni voix du navigateur.',
      'error.unknown': 'Le micro n’a pas pu démarrer.',
      'hint.nothingHeard': 'Rien entendu.',
      'hint.noise': 'Bruit ignoré.',
      'hint.noReply': 'Réponse vide.',
    }

    /**
     * La barre du mode conversation, sous le compositeur.
     * La session est celle du slot : une boucle par session.
     */
    function VoiceBar(props) {
      const toggle = props.toggle
      const interrupt = props.interrupt
      const stop = props.stop
      const useVoice = typeof props.useVoice === 'function' ? props.useVoice : null
      const t = typeof props.t === 'function'
        ? (key) => props.t(key)
        : (key) => FALLBACK[key] ?? key
      const phase = useVoice ? useVoice((state) => state.phase) : 'off'
      const hint = useVoice ? useVoice((state) => state.hint) : ''
      const level = useVoice ? useVoice((state) => state.level) : 0

      const on = phase !== 'off'
      const label = on ? t('button.on') : t('button.off')
      const stateKey = `state.${phase}`
      const stateText = phase === 'off' ? '' : t(stateKey)
      const failed = phase === 'error'

      // La rangée du composeur est partagée avec d'autres plugins : sans
      // contrainte de largeur, ce bloc poussait le bouton d'auto-review et
      // finissait par se superposer à lui. `minWidth: 0` + ellipse règle ça.
      return h('div', {
        style: {
          display: 'flex', alignItems: 'center', gap: '6px',
          padding: '0', fontSize: '12px', lineHeight: '18px',
          color: 'var(--dsw-alias-label-secondary)',
          minWidth: 0, maxWidth: '100%', flex: '0 1 auto', overflow: 'hidden',
        },
        title: [stateText, hint].filter(Boolean).join(' · '),
      },
      h('button', {
        type: 'button',
        onClick: () => { void toggle() },
        'aria-pressed': on,
        title: on ? t('action.leave') : t('button.enter'),
        style: {
          display: 'inline-flex', alignItems: 'center', gap: '6px',
          padding: '2px 10px', borderRadius: '999px', cursor: 'pointer',
          font: 'inherit', fontSize: '12px', flexShrink: 0, whiteSpace: 'nowrap',
          border: `1px solid ${on ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-border-l1)'}`,
          background: on ? 'var(--dsw-alias-bg-layer-2)' : 'transparent',
          color: on ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-label-secondary)',
        },
      },
      h('span', {
        'aria-hidden': true,
        style: {
          width: '8px', height: '8px', borderRadius: '50%',
          background: on
            ? (phase === 'listening'
              ? (level > VAD.threshold ? PHASE_COLORS.listening : '#7fa88c')
              : (PHASE_COLORS[phase] ?? 'var(--dsw-alias-brand-primary)'))
            : 'var(--dsw-alias-state-idle-primary)',
        },
      }),
      label),

      phase !== 'off' && phase !== 'listening' && h('span', {
        style: {
          flexShrink: 1, minWidth: 0, maxWidth: '9em',
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          ...(failed ? { color: 'var(--dsw-alias-state-error-primary)' } : {}),
        },
        title: stateText,
      }, stateText),

      (phase === 'speaking' || phase === 'thinking') && h('button', {
        type: 'button',
        onClick: () => { void interrupt() },
        style: {
          font: 'inherit', fontSize: '12px', padding: '1px 8px', borderRadius: '6px', cursor: 'pointer',
          border: '1px solid var(--dsw-alias-border-l1)', background: 'transparent',
          color: 'var(--dsw-alias-label-secondary)', flexShrink: 0, whiteSpace: 'nowrap',
        },
      }, t('action.interrupt')),

      on && h('button', {
        type: 'button',
        onClick: () => { void stop() },
        title: t('action.stop'),
        'aria-label': t('action.stop'),
        style: {
          font: 'inherit', fontSize: '12px', padding: '1px 8px', borderRadius: '6px', cursor: 'pointer',
          border: 'none', background: 'transparent', color: 'var(--dsw-alias-label-secondary)',
          flexShrink: 0,
        },
      }, '✕'),

      hint !== '' && h('span', {
        style: {
          color: failed ? 'var(--dsw-alias-state-error-primary)' : 'var(--dsw-alias-label-secondary)',
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          flexShrink: 1, minWidth: 0, maxWidth: '18em',
        },
        title: hint,
      }, hint))
    }

    /**
     * La carte de réglages du carillon, dans la fiche du plugin
     * (Plugins → Mode conversation → configuration).
     */
    function CueSettings() {
      const [state, setState] = React.useState(readCue)
      const update = (patch) => {
        const next = { ...state, ...patch }
        setState(next)
        writeCue(next)
      }
      const label = { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', margin: '4px 0' }
      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } },
        h('label', { style: label },
          h('input', {
            type: 'checkbox',
            checked: state.enabled,
            onChange: (event) => { update({ enabled: event.target.checked }) },
          }),
          'Mélodie pendant que l’agent réfléchit'),
        h('label', { style: label },
          h('span', { style: { minWidth: '7em' } }, 'Volume'),
          h('input', {
            type: 'range', min: 0, max: 0.2, step: 0.01, value: state.volume,
            onChange: (event) => { update({ volume: Number(event.target.value) }) },
          }),
          h('span', { style: { minWidth: '3em' } }, `${Math.round(state.volume * 100)} %`)),
        h('button', {
          type: 'button',
          onClick: () => {
            const cue = new Cue()
            cue.preview()
            setTimeout(() => { cue.dispose() }, 800)
          },
          style: { alignSelf: 'flex-start', fontSize: '12px', padding: '2px 10px', borderRadius: '6px', cursor: 'pointer' },
        }, 'Écouter'))
    }

    // ---------------------------------------------------------------------
    // Montage
    // ---------------------------------------------------------------------

    const FR = {
      'button.off': 'Conversation',
      'button.on': 'Conversation',
      'state.off': 'Mode conversation éteint',
      'state.starting': 'Ouverture du micro…',
      'state.listening': 'Je vous écoute…',
      'state.transcribing': 'Transcription…',
      'state.thinking': 'L’agent réfléchit…',
      'state.speaking': 'Il répond…',
      'state.error': 'Erreur',
      'action.interrupt': 'Interrompre',
      'action.stop': 'Arrêter',
      'button.enter': 'Passer en mode conversation',
      'action.leave': 'Quitter le mode conversation',
      'error.permission': 'Micro refusé : autorisez le microphone pour cette page.',
      'error.deviceMissing': 'Aucun microphone disponible.',
      'error.unavailable': 'Le micro exige HTTPS ou la boucle locale.',
      'error.session-introuvable': 'Session introuvable.',
      'error.traitement-echoue': 'Traitement de l’énoncé impossible.',
      'error.transcription-indisponible': 'La Saisie vocale n’est pas montée : activez le plugin Saisie vocale.',
      'error.envoi-refuse': 'L’envoi a été refusé.',
      'error.voix-indisponible': 'Ni service de synthèse ni voix du navigateur.',
      'error.unknown': 'Le micro n’a pas pu démarrer.',
      'hint.nothingHeard': 'Rien entendu.',
      'hint.noise': 'Bruit ignoré.',
      'hint.noReply': 'Réponse vide.',
      'hint.truncated': 'Réponse longue : la voix s’est arrêtée, la suite est à l’écran.',
    }

    const EN = {
      'button.off': 'Conversation',
      'button.on': 'Conversation',
      'state.off': 'Conversation mode is off',
      'state.starting': 'Opening the microphone…',
      'state.listening': 'Listening…',
      'state.transcribing': 'Transcribing…',
      'state.thinking': 'The agent is thinking…',
      'state.speaking': 'Reading the answer…',
      'state.error': 'Error',
      'action.interrupt': 'Interrupt',
      'action.stop': 'Stop',
      'button.enter': 'Start conversation mode',
      'action.leave': 'Leave conversation mode',
      'error.permission': 'Microphone denied: allow the microphone for this page.',
      'error.deviceMissing': 'No microphone available.',
      'error.unavailable': 'The microphone needs HTTPS or loopback.',
      'error.session-introuvable': 'Session not found.',
      'error.traitement-echoue': 'The utterance could not be processed.',
      'error.transcription-indisponible': 'Voice input is not mounted: enable Voice input.',
      'error.envoi-refuse': 'The message was refused.',
      'error.voix-indisponible': 'Neither the speech service nor a browser voice is available.',
      'error.unknown': 'The microphone could not start.',
      'hint.nothingHeard': 'Nothing heard.',
      'hint.noise': 'Background noise ignored.',
      'hint.noReply': 'Empty answer.',
      'hint.truncated': 'Long answer: the voice stopped, the rest is on screen.',
    }

    return {
      // `sessions` porte la session de la boucle (`binding(sessionId)`) et
      // `remote` la Remote de la saisie vocale, dont on lit `.speech`.
      // Cordis vérifie l'injection à chaque propriété lue : `remote` autorise
      // `ctx.remote`, `remote.speech` autorise `.speech` — les deux sont
      // nécessaires, et aucun des deux ne suffit seul.
      inject: ['slots', 'locale', 'sessions', 'remote', 'remote.speech'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, 'fr', FR), 'voice-conversation: libellés fr')
        ctx.effect(() => ctx.locale.register(NS, 'en', EN), 'voice-conversation: libellés en')

        const loops = new Map()
        const loopFor = (sessionId) => {
          let loop = loops.get(sessionId)
          if (loop === undefined) {
            // `bind` lit la locale courante à chaque appel ; une clé absente
            // retombe sur le libellé français plutôt que sur son identifiant.
            const translate = (key, fallback) => {
              let value
              try { value = ctx.locale.bind(NS)(key) } catch { value = undefined }
              if (typeof value !== 'string' || value === '' || value === key) return FALLBACK[key] ?? fallback ?? key
              return value
            }
            loop = new VoiceLoop(ctx, sessionId, translate)
            loops.set(sessionId, loop)
          }
          return loop
        }
        ctx.effect(() => () => {
          for (const loop of loops.values()) void loop.dispose()
          loops.clear()
        }, 'voice-conversation: boucles')

        // Rangée d'outils du composeur, à côté du micro : la pastille sous la
        // carte (`conversation.composer.dock`) se rendait bien mais restait
        // invisible en pratique — texte gris de 12 px sous le champ de saisie.
        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'voice-conversation',
          order: 20,
          locale: NS,
          inject: (sessionId) => {
            const loop = loopFor(sessionId)
            return {
              hooks: { voice: loop.store },
              toggle: () => loop.toggle(),
              interrupt: () => loop.interrupt(),
              stop: () => loop.stop(),
            }
          },
        }, VoiceBar))

        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: 'dsh-voice-conversation',
          locale: NS,
          inject: () => ({}),
        }, CueSettings))
      },
      // Les fonctions pures sont exportées pour les tests hors navigateur.
      __test: { cleanSpeech, capText, splitForSpeech, pickSpeechVoice, encodeWave, toBase64, looksLikeSpeech },
    }
  },
})
