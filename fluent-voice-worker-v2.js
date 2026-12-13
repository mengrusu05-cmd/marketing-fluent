import * as ort from './fluent-voice-runtime-v2.js';

ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;
ort.env.wasm.wasmPaths = {
  mjs: new URL('./fluent-voice-wasm-loader-v2.js', import.meta.url).href,
  wasm: new URL('./fluent-voice-runtime-v2.wasm', import.meta.url).href,
};

const SAMPLE_RATE = 24000;
const STYLE_ROWS = 510;
const STYLE_DIMENSIONS = 256;
let resources;
let foreground;
let nextLine;
let preparedLine;
let requestedId;
let running = false;

async function file(name, method) {
  const response = await fetch(new URL(name, import.meta.url));
  if (!response.ok) throw new Error('Voice asset unavailable');
  return response[method]();
}

function prepare() {
  if (!resources) {
    resources = Promise.all([
      file('fluent-voice-pronunciations-v2.json', 'json'),
      file('fluent-voice-female-styles-v2.f32', 'arrayBuffer'),
      file('fluent-voice-en-int4-v2.onnx', 'arrayBuffer'),
    ]).then(async ([book, voice, model]) => ({
      book,
      voices: new Float32Array(voice),
      session: await ort.InferenceSession.create(new Uint8Array(model), { executionProviders: ['wasm'] }),
    }))
      .catch(error => {
        resources = undefined;
        throw error;
      });
  }
  return resources;
}

function chunks(phonemes) {
  const parts = phonemes.match(/[^.!?]+[.!?]*/g) || [phonemes];
  return parts.flatMap(part => part.match(/.{1,350}(?:\s|$)|.{1,350}/gu) || []);
}

async function synthesize(job) {
  const { book, voices, session } = await prepare();
  const british = job.locale === 'en-GB';
  const accent = british ? 1 : 0;
  const entry = Object.hasOwn(book.entries, job.text) && book.entries[job.text];
  const pronunciation = entry?.[accent];
  if (!pronunciation) throw new Error('Missing pronunciation');

  const waveforms = [];
  for (const part of chunks(pronunciation)) {
    const tokens = [0, ...Array.from(part, char => book.vocab[char]).filter(n => n !== undefined), 10, 0];
    const row = accent * STYLE_ROWS + Math.min(tokens.length - 1, STYLE_ROWS - 1);
    const style = voices.subarray(row * STYLE_DIMENSIONS, (row + 1) * STYLE_DIMENSIONS);
    const output = await session.run({
      input_ids: new ort.Tensor('int64', BigInt64Array.from(tokens, BigInt), [1, tokens.length]),
      style: new ort.Tensor('float32', style, [1, STYLE_DIMENSIONS]),
      speed: new ort.Tensor('float32', Float32Array.of(job.rate), [1]),
    });
    const audio = output.waveform.data;
    const durations = output.durations.data;
    const frames = durations.reduce((sum, duration) => sum + Number(duration), 0);
    const frameSize = Math.max(1, Math.round(audio.length / Math.max(1, frames)));
    const padding = Math.max(0, Number(durations[durations.length - 1]) - 1) * frameSize;
    const cut = padding + frameSize < audio.length ? audio.length - padding : audio.length;
    const waveform = audio.slice(0, cut);
    const fade = Math.min(120, Math.floor(waveform.length / 8));
    let peak = 0;
    for (const value of waveform) {
      if (!Number.isFinite(value)) throw new Error('Invalid waveform');
      peak = Math.max(peak, Math.abs(value));
    }
    if (peak < 0.005) throw new Error('Silent waveform');
    for (let index = 0; index < fade; index++) {
      const gain = index / fade;
      waveform[index] *= gain;
      waveform[waveform.length - index - 1] *= gain;
    }
    waveforms.push(waveform);
  }

  if (waveforms.length === 1) return waveforms[0];
  const gap = Math.round(SAMPLE_RATE * 0.15);
  const samples = new Float32Array(waveforms.reduce((count, waveform) => count + waveform.length, 0)
    + gap * (waveforms.length - 1));
  let offset = 0;
  for (const waveform of waveforms) {
    samples.set(waveform, offset);
    offset += waveform.length + gap;
  }
  return samples;
}

function sameLine(first, second) {
  return first?.text === second.text && first.locale === second.locale && first.rate === second.rate;
}

function output(job, waveform) {
  if (requestedId === job.id) {
    self.postMessage({ id: job.id, waveform }, [waveform.buffer]);
  }
}

async function drain() {
  if (running) return;
  running = true;
  while (foreground || nextLine) {
    const job = foreground || nextLine;
    const prefetch = !foreground;
    if (prefetch) nextLine = undefined;
    else foreground = undefined;

    try {
      if (!prefetch && sameLine(preparedLine, job)) {
        const ready = preparedLine;
        preparedLine = undefined;
        output(job, ready.waveform);
        continue;
      }
      const waveform = await synthesize(job);
      if (prefetch) {
        // Keep one upcoming line in memory so scene playback can continue smoothly.
        preparedLine = { text: job.text, locale: job.locale, rate: job.rate, waveform };
      } else {
        output(job, waveform);
      }
    } catch {
      if (!prefetch && requestedId === job.id) self.postMessage({ id: job.id, error: true });
    }
  }
  running = false;
}

self.addEventListener('message', ({ data }) => {
  switch (data.type) {
    case 'warm':
      prepare().catch(() => {});
      break;
    case 'cancel':
      requestedId = undefined;
      foreground = undefined;
      nextLine = undefined;
      break;
    case 'play':
      requestedId = data.id;
      foreground = data;
      drain();
      break;
    case 'next':
      nextLine = data;
      drain();
  }
});
