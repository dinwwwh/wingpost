/** What a video takes as it is. Safari records it, and Chrome on a Mac, Windows or Android. */
const AAC = 'audio/mp4;codecs=mp4a.40.2'

/** This browser can record a voice and put it in a video. */
export async function canRecord(): Promise<boolean> {
  // Only over https has a page the microphone.
  if (!navigator.mediaDevices || !('MediaRecorder' in window)) return false
  if (MediaRecorder.isTypeSupported(AAC)) return true
  const config = { codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 1 }
  return (
    'AudioEncoder' in window &&
    (await AudioEncoder.isConfigSupported(config).then(
      (x) => !!x.supported,
      () => false,
    ))
  )
}

/** Records from now on. `said` comes after `stop`, or when something else takes the microphone, as a call does. */
export async function recordVoice() {
  const mic = await navigator.mediaDevices.getUserMedia({ audio: true }).catch((e) => {
    throw new Error(
      e.name === 'NotAllowedError'
        ? 'Wingpost may not use the microphone. Allow it in your browser’s settings for this website.'
        : 'No microphone was found, or another app is using it.',
      { cause: e },
    )
  })
  const free = () => {
    for (const t of mic.getTracks()) t.stop()
  }
  try {
    const mimeType = MediaRecorder.isTypeSupported(AAC) ? AAC : undefined
    const recorder = new MediaRecorder(mic, { mimeType })
    const parts: Blob[] = []
    recorder.addEventListener('dataavailable', (e) => parts.push(e.data))
    const said = new Promise<File>((done) => {
      recorder.addEventListener('stop', () => {
        free()
        done(new File(parts, 'your voice', { type: recorder.mimeType }))
      })
    })
    recorder.start()
    const from = performance.now()
    return {
      said,
      seconds: () => (performance.now() - from) / 1000,
      stop() {
        if (recorder.state !== 'inactive') recorder.stop()
      },
    }
  } catch (e) {
    free()
    throw e
  }
}
