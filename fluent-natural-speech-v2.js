(() => {
  'use strict';

  if (typeof Worker !== 'function' || typeof WebAssembly !== 'object'
      || typeof BigInt64Array !== 'function') return;

  const workerURL = new URL('./fluent-voice-worker-v2.js', document.currentScript.src);
  const SAMPLE_RATE = 24000;

  function wave(samples) {
    const dataBytes = samples.length * 2;
    const buffer = new ArrayBuffer(44 + dataBytes);
    const data = new DataView(buffer);
    data.setUint32(0, 0x52494646); // RIFF
    data.setUint32(4, 36 + dataBytes, true);
    data.setUint32(8, 0x57415645); // WAVE
    data.setUint32(12, 0x666d7420); // fmt
    data.setUint32(16, 16, true);
    data.setUint16(20, 1, true); // PCM
    data.setUint16(22, 1, true); // mono
    data.setUint32(24, SAMPLE_RATE, true);
    data.setUint32(28, SAMPLE_RATE * 2, true);
    data.setUint16(32, 2, true);
    data.setUint16(34, 16, true);
    data.setUint32(36, 0x64617461); // data
    data.setUint32(40, dataBytes, true);
    for (let index = 0; index < samples.length; index++) {
      data.setInt16(44 + index * 2, Math.round(Math.max(-1, Math.min(1, samples[index])) * 32767), true);
    }
    return { blob: new Blob([buffer], { type: 'audio/wav' }), duration: samples.length / SAMPLE_RATE };
  }

  function usePlaybackSession() {
    try {
      const session = navigator.audioSession;
      if (!session || session.type === 'playback') return;
      const previous = session.type;
      session.type = 'playback';
      return () => {
        try {
          if (session.type === 'playback') session.type = previous;
        } catch {
          // The page may already be inactive.
        }
      };
    } catch {
      // The media element works on browsers without the Audio Session API.
    }
  }

  function speechInput(text, { locale, rate }) {
    const number = Number(rate);
    return {
      text: text.trim().normalize('NFC'),
      locale: locale === 'en-GB' ? 'en-GB' : 'en-US',
      rate: Number.isFinite(number) && number > 0 ? Math.max(0.5, Math.min(1.5, number)) : 1,
    };
  }

  function clipKey({ text, locale, rate }) {
    return JSON.stringify([locale, rate, text]);
  }

  window.createFluentSpeech = function () {
    const media = new Audio();
    media.preload = 'auto';
    const recentClips = new Map();
    let worker;
    let active;
    let epoch = 0;
    let authorized = false;

    function stop() {
      const request = active;
      active = undefined;
      worker?.postMessage({ type: 'cancel' });
      if (!request) return;
      clearTimeout(request.timer);
      clearTimeout(request.retryTimer);
      media.onplaying = media.onended = media.onerror = null;
      media.pause();
      media.removeAttribute('src');
      media.load();
      if (request.url) URL.revokeObjectURL(request.url);
      request.restoreSession?.();
    }

    function finish(request, callback) {
      if (active !== request) return;
      stop();
      callback?.();
    }

    function startMedia(request, clip) {
      if (active !== request) return;
      const previousURL = request.url;
      request.url = URL.createObjectURL(clip.blob);
      media.src = request.url;
      if (previousURL) URL.revokeObjectURL(previousURL);
      media.onplaying = () => {
        if (active !== request) return;
        clearTimeout(request.timer);
        request.timer = setTimeout(() => finish(request, request.onError), (clip.duration + 5) * 1000);
      };
      media.onended = () => {
        if (media.ended) finish(request, request.onEnd);
      };
      media.onerror = () => {
        if (media.error) finish(request, request.onError);
      };
      request.timer = setTimeout(() => finish(request, request.onError), 5000);
      Promise.resolve(media.play()).catch(() => {
        if (active !== request) return;
        authorized = false;
        finish(request, request.onError);
      });
    }

    async function playWave(request, clip) {
      clearTimeout(request.timer);
      request.timer = setTimeout(() => finish(request, request.onError), 5000);
      try {
        await request.permission;
        clearTimeout(request.timer);
        startMedia(request, clip);
      } catch {
        if (active !== request) return;
        authorized = false;
        finish(request, request.onError);
      }
    }

    function requestVoice(request) {
      if (active !== request) return;
      const { id, text, locale, rate } = request;
      try {
        connectWorker().postMessage({ type: 'play', id, text, locale, rate });
      } catch {
        retryVoice(request);
      }
    }

    function retryVoice(request) {
      if (!request || active !== request || request.hasWave) return;
      if (request.retried) {
        finish(request, request.onError);
        return;
      }
      request.retried = true;
      request.retryTimer = setTimeout(() => requestVoice(request), 350);
    }

    function connectWorker() {
      if (!worker) {
        const instance = new Worker(workerURL, { type: 'module' });
        worker = instance;
        instance.addEventListener('error', () => {
          if (worker !== instance) return;
          instance.terminate();
          worker = undefined;
          retryVoice(active);
        });
        instance.addEventListener('message', ({ data }) => {
          if (worker !== instance) return;
          const request = active;
          if (!request || data.id !== request.id || request.hasWave) return;
          if (data.error) {
            retryVoice(request);
          } else {
            try {
              const clip = wave(data.waveform);
              // Reuse a few recent clips within this page. No audio is saved to disk.
              recentClips.set(request.key, clip);
              if (recentClips.size > 8) recentClips.delete(recentClips.keys().next().value);
              clearTimeout(request.retryTimer);
              request.hasWave = true;
              playWave(request, clip);
            } catch {
              retryVoice(request);
            }
          }
        });
      }
      return worker;
    }

    function prime() {
      try {
        connectWorker().postMessage({ type: 'warm' });
      } catch {
        // A tap can start the voice worker again after a warm-up failure.
      }
    }

    function play(text, options) {
      stop();
      if (typeof text !== 'string' || !text.trim()) {
        options.onError();
        return;
      }
      const input = speechInput(text, options);
      const request = {
        ...input, key: clipKey(input), id: ++epoch, timer: undefined,
        onEnd: options.onEnd, onError: options.onError,
        restoreSession: usePlaybackSession(),
      };
      active = request;
      try {
        if (!authorized) {
          // Start the reusable media element inside the tap. WebKit preserves
          // permission on that element when the synthesized source replaces it.
          request.url = URL.createObjectURL(wave(new Float32Array(1200)).blob);
          media.src = request.url;
          request.permission = Promise.resolve(media.play()).then(() => {
            if (active === request) authorized = true;
          });
          request.permission.catch(() => {
            if (active === request) finish(request, request.onError);
          });
        }
        const recent = recentClips.get(request.key);
        if (recent) {
          request.hasWave = true;
          playWave(request, recent);
          return;
        }
        request.timer = setTimeout(() => finish(request, request.onError), 30000);
        requestVoice(request);
      } catch {
        finish(request, request.onError);
      }
    }

    function prepareNext(text, options) {
      if (!worker || !active || typeof text !== 'string' || !text.trim()) return;
      const input = speechInput(text, options);
      if (!recentClips.has(clipKey(input))) worker.postMessage({ type: 'next', ...input });
    }

    prime();
    return { play, stop, prime, prepareNext };
  };

})();
