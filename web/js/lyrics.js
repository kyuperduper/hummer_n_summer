/* HumScore — lyric distribution */
const HANGUL = /[\u3131-\u318E\uAC00-\uD7A3]/;

/**
 * Split a lyric line into singable syllables.
 * Korean/Chinese/Japanese characters count one syllable each; Latin words are
 * broken into rough vowel groups.
 */
export function syllables(text) {
  const out = [];
  const source = String(text || '').trim();
  if (!source) return out;
  let word = '';
  const flushWord = () => {
    if (!word) return;
    const parts = word.match(/[^aeiouyAEIOUY]*[aeiouyAEIOUY]+(?:[^aeiouyAEIOUY]*(?=$|[^aeiouyAEIOUY]))?/g);
    if (parts && parts.join('') === word) out.push(...parts);
    else out.push(word);
    word = '';
  };
  for (const ch of source) {
    if (/\s/.test(ch)) { flushWord(); continue; }
    if (HANGUL.test(ch) || /[\u3000-\u9FFF]/.test(ch)) {
      flushWord();
      out.push(ch);
      continue;
    }
    if (/[a-zA-Z']/.test(ch)) { word += ch; continue; }
    flushWord();
    out.push(ch);
  }
  flushWord();
  return out.filter(Boolean);
}

export function splitWords(text) {
  return String(text || '').trim().split(/\s+/).filter(Boolean);
}

/**
 * Distribute lyrics across notes.
 * mode: 'word' fills one word per note; 'syllable' one syllable per note.
 * Extra syllables spill onto following notes; when there are not enough
 * syllables the remaining notes stay blank.
 */
export function distributeLyrics(text, count, mode = 'word') {
  const tokens = mode === 'syllable' ? syllables(text) : splitWords(text);
  const result = new Array(count).fill('');
  if (!tokens.length || count <= 0) return result;
  if (mode === 'word') {
    for (let i = 0; i < count && i < tokens.length; i++) result[i] = tokens[i];
    if (tokens.length > count) {
      result[count - 1] = tokens.slice(count - 1).join(' ');
    }
    return result;
  }
  for (let i = 0; i < count && i < tokens.length; i++) result[i] = tokens[i];
  return result;
}

/** Apply lyrics to a list of notes (rests are skipped), starting at a note index. */
export function applyLyrics(notes, text, mode = 'word', startIndex = 0) {
  const targets = [];
  for (let i = Math.max(0, startIndex); i < notes.length; i++) {
    if (!notes[i].rest) targets.push(i);
  }
  const values = distributeLyrics(text, targets.length, mode);
  targets.forEach((noteIndex, i) => {
    const value = values[i];
    if (value) notes[noteIndex].lyric = value;
  });
  return notes;
}
