const SENTENCE_ENDS = new Set(['。', '！', '？', '!', '?', '；', ';', '…', '.']);
const CLOSERS = new Set(['”', '’', '）', ')', '】', '」', '』', '》', '"', "'", '…']);

function fenceCount(text) {
  let count = 0;
  let index = text.indexOf('```');
  while (index !== -1) {
    count += 1;
    index = text.indexOf('```', index + 3);
  }
  return count;
}

/** Keep a fenced block in one piece when the closing fence is close enough. */
function balancedCut(text, cut, hardLimit) {
  if (fenceCount(text.slice(0, cut)) % 2 === 0) return cut;
  const close = text.indexOf('```', cut);
  if (close !== -1 && close + 3 <= hardLimit) return close + 3;
  return cut;
}

function findBoundary(text, limit) {
  const window = text.slice(0, limit + 1);
  const lower = Math.floor(limit * 0.35);

  const blank = window.lastIndexOf('\n\n');
  if (blank >= lower) return balancedCut(text, blank + 2, limit);

  const newline = window.lastIndexOf('\n');
  if (newline >= lower) return balancedCut(text, newline + 1, limit);

  for (let index = window.length - 1; index >= Math.floor(limit * 0.3); index -= 1) {
    if (!SENTENCE_ENDS.has(window[index])) continue;
    let cut = index + 1;
    while (cut < text.length && CLOSERS.has(text[cut])) cut += 1;
    return balancedCut(text, cut, limit);
  }

  const space = window.lastIndexOf(' ');
  if (space >= Math.floor(limit * 0.5)) return balancedCut(text, space + 1, limit);

  return limit;
}

function mergeTiny(pieces, limit) {
  const out = [];
  for (const piece of pieces) {
    const previous = out[out.length - 1];
    const tiny = piece.length < Math.min(120, Math.max(24, limit * 0.25));
    if (previous && tiny && previous.length + 1 + piece.length <= limit) {
      out[out.length - 1] = `${previous}\n${piece}`;
    } else {
      out.push(piece);
    }
  }
  return out;
}

/**
 * Split one assistant reply into chat-sized pieces at natural boundaries:
 * blank lines, line breaks, sentence punctuation, then spaces, then a hard cut.
 */
export function splitReply(text, maxChars) {
  let rest = typeof text === 'string' ? text.replace(/\r\n/g, '\n').trim() : '';
  if (!rest) return [];
  const limit = Math.max(40, Math.round(Number(maxChars) || 480));
  if (rest.length <= limit) return [rest];

  const pieces = [];
  while (rest.length > limit) {
    const cut = Math.max(1, Math.min(findBoundary(rest, limit), rest.length - 1));
    const piece = rest.slice(0, cut).trim();
    rest = rest.slice(cut).trim();
    if (piece) pieces.push(piece);
  }
  if (rest) pieces.push(rest);
  return mergeTiny(pieces, limit);
}

/** Human-ish gap before the next bubble, derived from the text just sent. */
export function pacingDelayMs(text, segmentConfig) {
  const cfg = segmentConfig ?? {};
  const min = Math.max(0, Number(cfg.minDelayMs) || 0);
  const max = Math.max(min, Number(cfg.maxDelayMs) || min);
  const rate = Math.max(1, Number(cfg.charsPerSecond) || 12);
  const base = (String(text ?? '').length / rate) * 1000;
  const jitter = 0.85 + Math.random() * 0.3;
  return Math.min(max, Math.max(min, Math.round(base * jitter)));
}

/**
 * Split one assistant reply at the model's own paragraph boundaries.
 *
 * The model decides how many bubbles a reply becomes by how it structures the
 * answer; the plugin never invents a cut point or a character budget. Blank
 * lines outside fenced code separate bubbles. A single paragraph stays one
 * bubble, letting the channel decide how to transport a long message.
 */
export function splitParagraphs(text, { maxBubbles = 8 } = {}) {
  let body = typeof text === 'string' ? text.replace(/\r\n/g, '\n').trim() : '';
  if (!body) return [];

  const limit = Math.max(1, Math.round(Number(maxBubbles) || 1));
  const pieces = [];
  let current = [];
  let fenced = false;

  const flush = () => {
    const piece = current.join('\n').trim();
    if (piece) pieces.push(piece);
    current = [];
  };

  for (const line of body.split('\n')) {
    if (line.trimStart().startsWith('```')) {
      fenced = !fenced;
      current.push(line);
      continue;
    }
    if (!fenced && line.trim() === '') {
      flush();
      continue;
    }
    current.push(line);
  }
  flush();

  if (pieces.length <= limit) return pieces;
  const head = pieces.slice(0, limit - 1);
  head.push(pieces.slice(limit - 1).join('\n\n'));
  return head;
}