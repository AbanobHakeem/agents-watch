// Talking to agents: dictate a message, and hear their replies.
// Dictation uses the browser's speech recognition. In Chrome, that sends the audio to Google to be
// turned into text. Reading aloud uses the voices installed on this computer.

const LANG_KEY = 'aw-voice-lang';
const READ_KEY = 'aw-read-aloud';

export const VOICE_LANGUAGES = [
  ['', 'Browser language'],
  ['en-US', 'English'],
  ['ar', 'Arabic'],
];

const Recognition = globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition;

export const canDictate = !!Recognition;
export const canRead = 'speechSynthesis' in globalThis;

export function voiceLanguage() {
  return localStorage.getItem(LANG_KEY) ?? '';
}

export function setVoiceLanguage(lang) {
  localStorage.setItem(LANG_KEY, lang);
}

const ERRORS = {
  'not-allowed': 'The microphone is blocked. Allow it for this page in the browser’s site settings.',
  'service-not-allowed': 'The microphone is blocked. Allow it for this page in the browser’s site settings.',
  'audio-capture': 'No microphone was found.',
  network: 'Speech recognition could not reach its service. It needs the internet, and works in Google Chrome or Edge.',
  'language-not-supported': 'This language is not available for dictation. Pick another one.',
};

/**
 * Dictation into a text box. What you say is added after what is already there; nothing is sent
 * until you send it. `onChange(listening, message)` reports state and problems.
 */
export function createDictation(textarea, onChange) {
  let recognition;
  let before = '';
  let heard = '';

  const stop = () => recognition?.stop();

  const start = () => {
    if (!Recognition || recognition) return;
    recognition = new Recognition();
    recognition.lang = voiceLanguage() || navigator.language;
    recognition.continuous = true;
    recognition.interimResults = true;
    before = textarea.value.replace(/\s+$/, '');
    heard = '';
    recognition.onresult = (e) => {
      let interim = '';
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const words = e.results[i][0].transcript;
        if (e.results[i].isFinal) heard += words;
        else interim += words;
      }
      textarea.value = [before, (heard + interim).trim()].filter(Boolean).join(' ');
      textarea.dispatchEvent(new Event('input'));
    };
    recognition.onerror = (e) => {
      if (e.error !== 'no-speech' && e.error !== 'aborted') onChange(false, ERRORS[e.error] ?? `Dictation stopped (${e.error}).`);
    };
    recognition.onend = () => {
      recognition = undefined;
      onChange(false);
      textarea.focus();
    };
    try {
      recognition.start();
      onChange(true);
    } catch (err) {
      recognition = undefined;
      onChange(false, `Dictation could not start: ${err.message}`);
    }
  };

  return {
    get listening() {
      return !!recognition;
    },
    toggle: () => (recognition ? stop() : start()),
    stop,
  };
}

export function readingAloud() {
  return localStorage.getItem(READ_KEY) === 'on';
}

export function setReadingAloud(on) {
  localStorage.setItem(READ_KEY, on ? 'on' : 'off');
  if (!on && canRead) speechSynthesis.cancel();
}

/** Markdown and code read badly aloud: keep the words. */
export function speakable(text) {
  return text
    .replace(/```[\s\S]*?```/g, ' (code) ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|[-*+]|\d+\.)\s+/gm, '')
    .replace(/\*\*|__|~~|\*/g, '')
    .replace(/[>|#]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/ ([,.;:!?])/g, '$1')
    .trim();
}

export function speak(text) {
  if (!canRead) return;
  const words = speakable(text);
  if (!words) return;
  const utterance = new SpeechSynthesisUtterance(words);
  // Pick the language from the text itself, so an Arabic reply is not read with an English voice.
  utterance.lang = /[؀-ۿ]/.test(words) ? 'ar' : voiceLanguage() || navigator.language;
  speechSynthesis.speak(utterance);
}

export function stopSpeaking() {
  if (canRead) speechSynthesis.cancel();
}
