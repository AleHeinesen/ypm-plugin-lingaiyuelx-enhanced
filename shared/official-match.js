const VERSION_PATTERNS = [
  ['live', /(?:^|[^a-z0-9])live(?:[^a-z0-9]|$)|现场版?|演唱會|演唱会/iu],
  ['remix', /(?:^|[^a-z0-9])remix(?:[^a-z0-9]|$)|混音版?/iu],
  ['acoustic', /(?:^|[^a-z0-9])(?:acoustic|unplugged)(?:[^a-z0-9]|$)|不插电版?|不插電版?/iu],
  ['demo', /(?:^|[^a-z0-9])demo(?:[^a-z0-9]|$)/iu],
  ['cover', /(?:^|[^a-z0-9])cover(?:[^a-z0-9]|$)|翻唱版?|翻自|原唱/iu],
  ['instrumental', /(?:^|[^a-z0-9])(?:instrumental|inst\.?|karaoke|off\s*vocal)(?:[^a-z0-9]|$)|伴奏版?|纯音乐版?|純音樂版?/iu],
  ['dj', /dj版/iu],
];

const QUALIFIER_HINT = /(?:\b(?:feat|ft|featuring|remaster|remastered|version|ver|edition|mix|edit|live|acoustic|unplugged|demo|cover|karaoke|instrumental|inst|off\s*vocal|dj|english|mandarin|cantonese|japanese|korean)\b|现场|現場|演唱會|演唱会|混音|不插电|不插電|伴奏|纯音乐|純音樂|翻唱|翻自|原唱|电影|電影|电视|電視|剧|劇|国语|國語|粤语|粵語|英语|英語|日语|日語|韩语|韓語|原声|原聲|钢琴|鋼琴|吉他|女声|女聲|男声|男聲|女生|男生|加速|降调|降調|升调|升調|版)/iu;

const STRUCTURAL_HINT = /[\d０-９]|第.{1,4}[部集章篇季期]|\b(?:part|pt|vol|volume|chapter|episode|disc)\b/iu;

const TRAILING_VERSION = /(?:^|[\s\-–—]+)((?:live|remix|acoustic|unplugged|demo|cover|instrumental|inst\.?|karaoke|off\s*vocal)(?:\s+(?:version|ver|mix|edit))?|现场版?|演唱會|演唱会|混音版?|不插电版?|不插電版?|伴奏版?|纯音乐版?|純音樂版?|翻唱版?|dj版)\s*$/iu;

const TRAILING_GENERIC = /[\s\-–—]+([^\s\-–—]{1,16}(?:版|version|ver|edition|mix|edit))\s*$/iu;

const TRAILING_CHINESE = /(现场版?|演唱會|演唱会|混音版?|不插电版?|不插電版?|伴奏版?|纯音乐版?|純音樂版?|翻唱版?|dj版)\s*$/iu;

const KANA_ROMAJI = {
  あ: ['a', 'a'], い: ['i', 'i'], う: ['u', 'u'], え: ['e', 'e'], お: ['o', 'o'],
  か: ['ka', 'ka'], き: ['ki', 'ki'], く: ['ku', 'ku'], け: ['ke', 'ke'], こ: ['ko', 'ko'],
  さ: ['sa', 'sa'], し: ['shi', 'si'], す: ['su', 'su'], せ: ['se', 'se'], そ: ['so', 'so'],
  た: ['ta', 'ta'], ち: ['chi', 'ti'], つ: ['tsu', 'tu'], て: ['te', 'te'], と: ['to', 'to'],
  な: ['na', 'na'], に: ['ni', 'ni'], ぬ: ['nu', 'nu'], ね: ['ne', 'ne'], の: ['no', 'no'],
  は: ['ha', 'ha'], ひ: ['hi', 'hi'], ふ: ['fu', 'hu'], へ: ['he', 'he'], ほ: ['ho', 'ho'],
  ま: ['ma', 'ma'], み: ['mi', 'mi'], む: ['mu', 'mu'], め: ['me', 'me'], も: ['mo', 'mo'],
  や: ['ya', 'ya'], ゆ: ['yu', 'yu'], よ: ['yo', 'yo'],
  ら: ['ra', 'ra'], り: ['ri', 'ri'], る: ['ru', 'ru'], れ: ['re', 're'], ろ: ['ro', 'ro'],
  わ: ['wa', 'wa'], を: ['o', 'o'], ん: ['n', 'n'],
  が: ['ga', 'ga'], ぎ: ['gi', 'gi'], ぐ: ['gu', 'gu'], げ: ['ge', 'ge'], ご: ['go', 'go'],
  ざ: ['za', 'za'], じ: ['ji', 'zi'], ず: ['zu', 'zu'], ぜ: ['ze', 'ze'], ぞ: ['zo', 'zo'],
  だ: ['da', 'da'], ぢ: ['ji', 'zi'], づ: ['zu', 'du'], で: ['de', 'de'], ど: ['do', 'do'],
  ば: ['ba', 'ba'], び: ['bi', 'bi'], ぶ: ['bu', 'bu'], べ: ['be', 'be'], ぼ: ['bo', 'bo'],
  ぱ: ['pa', 'pa'], ぴ: ['pi', 'pi'], ぷ: ['pu', 'pu'], ぺ: ['pe', 'pe'], ぽ: ['po', 'po'],
  ゔ: ['vu', 'vu'], ぁ: ['a', 'a'], ぃ: ['i', 'i'], ぅ: ['u', 'u'], ぇ: ['e', 'e'], ぉ: ['o', 'o'],
  ゃ: ['ya', 'ya'], ゅ: ['yu', 'yu'], ょ: ['yo', 'yo'], ゎ: ['wa', 'wa'],
  きゃ: ['kya', 'kya'], きゅ: ['kyu', 'kyu'], きょ: ['kyo', 'kyo'],
  しゃ: ['sha', 'sya'], しゅ: ['shu', 'syu'], しょ: ['sho', 'syo'],
  ちゃ: ['cha', 'tya'], ちゅ: ['chu', 'tyu'], ちょ: ['cho', 'tyo'],
  にゃ: ['nya', 'nya'], にゅ: ['nyu', 'nyu'], にょ: ['nyo', 'nyo'],
  ひゃ: ['hya', 'hya'], ひゅ: ['hyu', 'hyu'], ひょ: ['hyo', 'hyo'],
  みゃ: ['mya', 'mya'], みゅ: ['myu', 'myu'], みょ: ['myo', 'myo'],
  りゃ: ['rya', 'rya'], りゅ: ['ryu', 'ryu'], りょ: ['ryo', 'ryo'],
  ぎゃ: ['gya', 'gya'], ぎゅ: ['gyu', 'gyu'], ぎょ: ['gyo', 'gyo'],
  じゃ: ['ja', 'zya'], じゅ: ['ju', 'zyu'], じょ: ['jo', 'zyo'],
  びゃ: ['bya', 'bya'], びゅ: ['byu', 'byu'], びょ: ['byo', 'byo'],
  ぴゃ: ['pya', 'pya'], ぴゅ: ['pyu', 'pyu'], ぴょ: ['pyo', 'pyo'],
};

function basicText(value) {
  const text = String(value ?? '');
  try {
    return text.normalize('NFKC').toLowerCase().trim();
  } catch (_) {
    return text.toLowerCase().trim();
  }
}

function compactText(value) {
  return basicText(value).replace(/[^\p{L}\p{N}]+/gu, '');
}

function versionKinds(text) {
  const raw = basicText(text);
  const kinds = new Set();
  if (!raw) return kinds;
  for (const [kind, pattern] of VERSION_PATTERNS) {
    if (pattern.test(raw)) kinds.add(kind);
  }
  return kinds;
}

function descriptorLabel(text) {
  return compactText(text).replace(/(?:version|ver)$/u, '').replace(/版$/u, '');
}

function addDescriptor(value, parsed) {
  const raw = basicText(value);
  if (!raw) return true;
  if (/^(?:feat|ft|featuring)\b/iu.test(raw)) return true;
  if (/(?:remaster(?:ed)?|\bexplicit\b|\bclean\b)/iu.test(raw)) return true;
  const kinds = versionKinds(raw);
  if (kinds.size) {
    for (const kind of kinds) parsed.kinds.add(kind);
    return true;
  }
  if (!QUALIFIER_HINT.test(raw) && !STRUCTURAL_HINT.test(raw)) return false;
  const label = descriptorLabel(raw);
  if (label) parsed.tags.add(label);
  return true;
}

function stripTrailingVersions(text, parsed) {
  let current = text;
  for (let round = 0; round < 3; round++) {
    const match = TRAILING_VERSION.exec(current)
      || TRAILING_GENERIC.exec(current)
      || TRAILING_CHINESE.exec(current);
    if (!match) break;
    const rest = current.slice(0, match.index).trim();
    if (!rest) break;
    if (!addDescriptor(match[1], parsed) || rest === current) break;
    current = rest;
  }
  return current;
}

export function parseTitle(value) {
  let kept = basicText(value);
  let core = kept;
  const parsed = { base: '', core: '', kinds: new Set(), tags: new Set() };
  kept = kept.replace(/[（(\[【{]([^）)\]】}]*)[）)\]】}]/gu, (_, inner) => (
    addDescriptor(inner, parsed) ? ' ' : ' ' + inner + ' '
  ));
  core = core.replace(/[（(\[【{]([^）)\]】}]*)[）)\]】}]/gu, (_, inner) => (
    addDescriptor(inner, parsed) ? ' ' : ' '
  ));
  parsed.base = compactText(stripTrailingVersions(kept, parsed));
  parsed.core = compactText(stripTrailingVersions(core, parsed));
  return parsed;
}

function sameSet(left, right) {
  if (left.size !== right.size) return false;
  for (const value of left) if (!right.has(value)) return false;
  return true;
}

function versionsMatch(left, right) {
  return sameSet(left.kinds, right.kinds) && sameSet(left.tags, right.tags);
}

function splitArtistNames(value) {
  const result = [];
  for (const part of String(value || '').split(/\s*[/、,，&＆]\s*/)) {
    for (const name of part.split(/\s+(?:feat\.?|ft\.?|featuring)\s+/iu)) {
      const normalized = compactText(name);
      if (normalized) result.push(normalized);
    }
  }
  return [...new Set(result)];
}

function toHiragana(value) {
  return String(value || '').replace(/[\u30a1-\u30f6]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60));
}

function romanizeKana(value, kunrei) {
  const hiragana = toHiragana(value);
  let result = '';
  let doubleNext = false;
  for (let i = 0; i < hiragana.length; i++) {
    const ch = hiragana[i];
    if (ch === 'っ') {
      doubleNext = true;
      continue;
    }
    let piece = '';
    const pair = KANA_ROMAJI[ch + (hiragana[i + 1] || '')];
    if (pair) {
      piece = pair[kunrei ? 1 : 0];
      i++;
    } else if (ch === 'ー') {
      piece = /[aiueo]$/.test(result) ? result.slice(-1) : '';
    } else if (KANA_ROMAJI[ch]) {
      piece = KANA_ROMAJI[ch][kunrei ? 1 : 0];
    }
    if (doubleNext) {
      doubleNext = false;
      if (/^[bcdfghjklmnpqrstvwxyz]/.test(piece)) result += piece[0];
    }
    result += piece;
  }
  return result;
}

function kanaRomanizations(name) {
  const runs = String(name || '').match(/[\u3041-\u3096\u30a1-\u30fa\u30fc]+/g) || [];
  const variants = new Set();
  for (const run of runs) {
    variants.add(romanizeKana(run, false));
    variants.add(romanizeKana(run, true));
  }
  variants.delete('');
  return variants;
}

function romanizedKanaMatches(fromNames, toNames) {
  const targetSet = new Set(toNames);
  for (const name of fromNames) {
    for (const variant of kanaRomanizations(name)) {
      if (targetSet.has(variant)) return true;
    }
  }
  return false;
}

function artistMatchScore(artist, track) {
  const source = splitArtistNames(artist);
  if (!source.length) return -1;
  const candidates = [];
  for (const item of track?.artists || []) {
    candidates.push(...splitArtistNames(item?.name));
  }
  const candidateSet = new Set(candidates);
  if (source.every((name) => candidateSet.has(name))) return 30;
  if (romanizedKanaMatches(source, candidates) || romanizedKanaMatches(candidates, source)) return 15;
  return -1;
}

export function scoreOfficialCandidate(detail, track) {
  if (!track?.id) return -1;
  const sourceTitle = parseTitle(detail?.title);
  const candidateTitle = parseTitle(track.name);
  const sameTitle = (sourceTitle.base && sourceTitle.base === candidateTitle.base)
    || (sourceTitle.core && sourceTitle.core === candidateTitle.core);
  if (!sameTitle) return -1;
  if (!versionsMatch(sourceTitle, candidateTitle)) return -1;

  const artistScore = artistMatchScore(detail?.artist, track);
  if (artistScore < 0) return -1;

  let score = 50 + artistScore;
  const duration = Number(detail?.duration) || 0;
  const candidateDuration = (Number(track.duration) || 0) / 1000;
  if (artistScore < 30) {
    if (!(duration > 10 && candidateDuration > 10)) return -1;
    const gap = Math.abs(duration - candidateDuration);
    if (gap > 5) return -1;
    return score + 20;
  }
  if (duration > 10 && candidateDuration > 10) {
    const gap = Math.abs(duration - candidateDuration);
    if (gap > Math.max(5, duration * 0.03)) return -1;
    score += gap <= 5 ? 20 : 12;
  } else {
    score += 5;
  }
  return score;
}

// Older hosts may consider same-title pressings interchangeable. Keep
// only candidates with a compatible year and a single destination album.
function consistentEditions(detail, tracks, ranked) {
  const year = row => Number(row?.year) || Number(String(row?.album?.released || '').slice(0, 4));
  const from = year(detail);
  const byId = new Map(tracks.map(row => [String(row?.id), row]));
  const codes = ranked.filter(row => row.path === 'isrc');
  if (codes.length) return codes;
  const albums = new Set();
  const eligible = ranked.filter(row => {
    const track = byId.get(String(row.id));
    if (!track || (from && year(track) && Math.abs(from - year(track)) > 1)) return false;
    if (track.album?.id) albums.add(String(track.album.id));
    return true;
  });
  return albums.size > 1 ? [] : eligible;
}

export function rankOfficialCandidates(detail, tracks, limit = 3) {
  if (typeof globalThis.host?.matchTracks === 'function') {
    const target = {
      name: detail.title, album: detail.album, duration: detail.durationMs || Math.round(Number(detail.duration || 0) * 1000),
      artists: detail.artists || String(detail.artist || '').split(/\s+[\/&]\s+|[、,，]/).filter(Boolean),
      isrc: detail.isrc, trackNo: detail.trackNo, disc: detail.disc, year: detail.year, aliases: detail.aliases,
    };
    const ranked = globalThis.host.matchTracks(target, tracks).filter(row => row.confident);
    return consistentEditions(detail, tracks, ranked)
      .slice(0, Math.max(1, Number(limit) || 3)).map(({ id, score }) => ({ id, score }));
  }
  const ranked = [];
  const seen = new Set();
  const max = Math.max(1, Number(limit) || 3);
  (Array.isArray(tracks) ? tracks : []).forEach((track, index) => {
    const score = scoreOfficialCandidate(detail, track);
    if (score < 80) return;
    const id = String(track.id);
    if (!id || seen.has(id)) return;
    seen.add(id);
    ranked.push({ id, score, index });
  });
  ranked.sort((a, b) => (b.score - a.score) || (a.index - b.index));
  return consistentEditions(detail, tracks || [], ranked).slice(0, max).map(({ id, score }) => ({ id, score }));
}

// Keep only IDs in the host-managed cache. Rights and stream URLs must be
// checked again on every use, including the first play after a restart.
const CACHE_FILE = 'matching/official-v4.json';
const TTL = 7 * 86400000;
let cacheGeneration = 0;

export function clearOfficialCache() {
  cacheGeneration++;
  try { globalThis.host?.cache?.remove?.(CACHE_FILE); } catch { /* Best effort. */ }
}

export function officialCache(scope) {
  const generation = cacheGeneration;
  const api = globalThis.host;
  const digest = key => api.crypto.md5(JSON.stringify([scope, key]));
  function entries() {
    const raw = api.cache.readText(CACHE_FILE);
    let rows;
    try { rows = JSON.parse(raw || '[]'); } catch { return []; }
    const now = Date.now();
    return Array.isArray(rows) ? rows.filter(row => row && typeof row.key === 'string' &&
      typeof row.targetId === 'string' && row.targetId && typeof row.accountId === 'string' &&
      Number.isFinite(row.at) && row.at <= now && now - row.at < TTL).slice(-300) : [];
  }
  function update(key, targetId, accountId) {
    if (generation !== cacheGeneration) return;
    try {
      const id = digest(key);
      const rows = entries().filter(row => row.key !== id);
      if (targetId) rows.push({ key: id, targetId: String(targetId), accountId: String(accountId || ''), at: Date.now() });
      api.cache.write(CACHE_FILE, JSON.stringify(rows.slice(-300)));
    } catch { /* A full or disabled cache must not interrupt playback. */ }
  }
  return {
    get(key) {
      if (generation !== cacheGeneration) return null;
      try {
        const id = digest(key);
        return entries().find(row => row.key === id) || null;
      } catch { return null; }
    },
    put: update,
    delete(key) { update(key, null); },
  };
}
