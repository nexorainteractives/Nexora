/* Nexora chat moderation engine.
 *
 *   NexoraChatFilter.clean(text)        -> text with bad words starred
 *   NexoraChatFilter.hasProfanity(text) -> true if clean() would change it
 *   NexoraChatFilter.analyze(text)      -> { text, changed, categories, severe,
 *                                            links, personalInfo, grooming,
 *                                            selfHarm }
 *   NexoraChatFilter.tidy(text)         -> text with letter floods and
 *                                          shouting toned down
 *
 * Word matching sees through common evasions:
 *  - capitals and repeated letters (FUUUCK)
 *  - look-alike characters (sh1t, $hit, @ss, ph -> f is NOT assumed)
 *  - accents, full-width letters, Cyrillic/Greek look-alikes (fúck, ｆｕｃｋ, аss)
 *  - invisible zero-width characters inserted between letters
 *  - punctuation between letters (f.u.c.k, f-u-c-k) and vowels replaced by
 *    * or # (f*ck, sh#t)
 *  - words spelled out with spaces (f u c k)
 *
 * Each category has two lists:
 *  - anywhere: censored even inside longer words (motherfucker, bullshit).
 *    Only put words here that never appear inside normal words.
 *  - word: censored only as a word on its own (plus endings like -s, -ed,
 *    -ing), so normal words that contain them are left alone
 *    (class, assess, Dickens, cockpit, title, scum, analysis, technique).
 *    Entries with spaces are phrases; any spacing or punctuation matches.
 *
 * Add words in lower case, without accents. Run the self-test in a browser
 * console with NexoraChatFilter._selfTest() after changing the lists.
 *
 * This runs in the browser, so it is a courtesy filter, not a guarantee: a
 * modified client can skip it. */
(function () {
  'use strict';

  var CATEGORIES = {
    profanity: {
      anywhere: [
        'fuck', 'fck', 'fuk', 'phuck', 'phuk', 'fvck', 'shit', 'bitch', 'biatch',
        'bastard', 'asshole', 'arsehole', 'dumbass', 'jackass', 'smartass',
        'fatass', 'dipshit', 'goddamn', 'cocksucker', 'douche', 'bollocks',
        'bellend', 'twat', 'skank', 'shithead', 'dickhead', 'dickwad',
        'dickface', 'cumbucket', 'cumdumpster', 'bullcrap', 'clusterfuck'
      ],
      word: [
        'ass', 'arse', 'damn', 'dammit', 'damnit', 'crap', 'crappy', 'piss',
        'pissed', 'prick', 'bugger', 'wanker', 'wank', 'tosser', 'shyt', 'shiet',
        'fuq', 'fuc', 'fking', 'fkn', 'fk', 'wtf', 'stfu', 'gtfo', 'mf', 'mofo',
        'mfer', 'dick', 'dicks', 'cock', 'cocks', 'knobhead',
        'cunt', 'tit', 'tits', 'turd', 'son of a bitch',
        'piece of shit', 'shut the fuck up'
      ]
    },

    sexual: {
      anywhere: [
        'pussy', 'dildo', 'blowjob', 'handjob', 'rimjob', 'footjob', 'jizz',
        'cumshot', 'creampie', 'deepthroat', 'butthole', 'buttplug',
        'masturbat', 'ejaculat', 'orgasm', 'gangbang', 'cameltoe', 'queef',
        'smegma', 'hentai', 'pornhub', 'xvideos', 'xhamster', 'onlyfans',
        'brazzers', 'chaturbate', 'redtube', 'youporn', 'shemale', 'molest',
        'incest', 'bestiality', 'zoophil', 'pedophil', 'paedophil', 'cocksuck',
        'titfuck', 'boobjob', 'sexting', 'nudez'
      ],
      word: [
        'porn', 'porno', 'nude', 'nudes', 'sex', 'sexy', 'sexual',
        'horny', 'penis', 'penises', 'vagina', 'vaginas', 'clit', 'clitoris',
        'boner', 'erection', 'orgy', 'cum', 'cumming', 'semen', 'boob', 'boobs',
        'boobies', 'titty', 'titties', 'nipple', 'nipples', 'anal', 'anus',
        'bj', 'fap', 'fapping', 'jerkoff', 'jerk off', 'jack off', 'blow job',
        'hand job', 'thot', 'milf', 'dilf', 'gilf', 'hooker', 'hookers',
        'prostitute', 'stripper', 'bdsm', 'bondage', 'fetish',
        'kinky', 'vibrator', 'threesome', 'sext', 'xxx', 'nsfw',
        'rape', 'raped', 'raping', 'rapist', 'pedo', 'pedos', 'paedo', 'loli',
        'lolis', 'shota', 'dick pic', 'dick pics', 'send nudes', 'suck my',
        'sit on my face', 'sugar daddy', 'feet pics', 'pegging', 'rimming',
        'fisting', 'thicc', 'gyat', 'gyatt'
      ]
    },

    slurs: {
      anywhere: [
        'nigger', 'nigga', 'niggah', 'nigguh', 'niglet', 'faggot', 'tranny',
        'trannie', 'shemale', 'mongoloid', 'jigaboo', 'porchmonkey',
        'junglebunny', 'wetback', 'raghead', 'towelhead', 'sandnigger',
        'zipperhead', 'chingchong', 'golliwog', 'beaner', 'whitepower',
        'siegheil', 'heilhitler'
      ],
      word: [
        'fag', 'fags', 'fagot', 'faggy', 'dyke', 'dykes', 'retard', 'retards',
        'tard', 'spaz', 'spastic', 'coon', 'coons', 'chink', 'chinks', 'gook',
        'gooks', 'spic', 'spics', 'kike', 'kikes', 'kyke', 'yid', 'paki',
        'pakis', 'darkie', 'darkies', 'honky', 'cracker ass', 'nazi', 'nazis',
        'heil', 'heil hitler', 'sieg heil', 'white power', 'gas the jews',
        'n word', 'nword', 'nigg', 'niga', 'nigs', 'negroid', 'jap', 'japs',
        'tranny', 'trannies', 'ladyboy', 'kkk'
      ]
    },

    harassment: {
      anywhere: [
        'killyourself', 'killurself', 'neckyourself'
      ],
      word: [
        'kys', 'kill yourself', 'kill urself', 'kill ur self', 'kill your self',
        'go die', 'hope you die', 'hope u die', 'neck yourself', 'rope yourself',
        'drink bleach', 'slit your wrists', 'unalive yourself',
        'nobody likes you', 'everyone hates you', 'you should die',
        'i will kill you', 'ill kill you', 'gonna kill you', 'shoot up the school',
        'bomb the school', 'stfu loser', 'die in a hole', 'go to hell'
      ]
    },

    foreign: {
      anywhere: [
        // Spanish
        'mierda', 'pendejo', 'pendeja', 'cabron', 'chingad', 'chingar',
        'gilipollas', 'maricon', 'hijueputa', 'hijodeputa', 'malparido',
        'culero', 'mamaguevo', 'concha de tu madre',
        // Portuguese
        'caralho', 'buceta', 'arrombado', 'filhodaputa', 'desgracado',
        // French
        'putain', 'connard', 'connasse', 'encule', 'fils de pute',
        // German
        'scheisse', 'scheiss', 'arschloch', 'wichser', 'hurensohn',
        'schlampe', 'fotze', 'missgeburt',
        // Italian
        'vaffanculo', 'puttana', 'stronzo', 'minchia', 'cazzo', 'coglione',
        // Dutch
        'klootzak', 'godverdomme'
      ],
      word: [
        'puta', 'putas', 'puto', 'putos', 'verga', 'culo', 'joder', 'jodete',
        'marica', 'pinche', 'zorra', 'chinga', 'mamon', 'hijo de puta',
        'porra', 'foda', 'foder', 'fodase', 'viado', 'merda', 'merde', 'pute',
        'salope', 'nique', 'batard', 'ntm', 'tering', 'kut', 'kanker', 'arsch', 'cyka', 'suka',
        'blyat', 'blyad', 'pizda', 'kurwa', 'chuj', 'jebac', 'orospu', 'amk',
        'siktir'
      ]
    }
  };

  // Categories bad enough that the chat refuses to send the message at all.
  var SEVERE = { slurs: true, harassment: true };

  /* ---------- Normalisation ---------- */

  // Characters from other alphabets that look like Latin letters.
  var HOMOGLYPHS = {
    'а': 'a', 'в': 'b', 'е': 'e', 'ё': 'e', 'к': 'k', 'м': 'm', 'н': 'h', 'о': 'o',
    'р': 'p', 'с': 'c', 'т': 't', 'у': 'y', 'х': 'x', 'і': 'i', 'ї': 'i', 'ј': 'j',
    'ѕ': 's', 'ԁ': 'd', 'ԛ': 'q', 'ԝ': 'w', 'ɡ': 'g', 'ı': 'i', 'ł': 'l',
    'α': 'a', 'β': 'b', 'ε': 'e', 'η': 'n', 'ι': 'i', 'κ': 'k', 'ν': 'v', 'ο': 'o',
    'ρ': 'p', 'τ': 't', 'υ': 'u', 'χ': 'x', 'ω': 'w', 'ß': 'ss', 'æ': 'ae',
    'œ': 'oe', 'ø': 'o', 'đ': 'd', 'ð': 'd', 'þ': 'th', '¡': 'i', '€': 'e',
    '£': 'l', '¢': 'c', '¥': 'y', '©': 'c', '®': 'r', '×': 'x'
  };
  var INVISIBLE = /[­͏؜ᅟᅠ឴឵᠋-᠎​-‏‪-‮⁠-⁯ㅤ︀-️﻿ﾠ]/;

  function mapChar(ch) {
    if (INVISIBLE.test(ch)) return '';
    var lower = ch.toLowerCase();
    if (HOMOGLYPHS[lower]) return HOMOGLYPHS[lower];
    var plain = lower;
    try { plain = lower.normalize('NFKD').replace(/[̀-ͯ]/g, ''); } catch (e) {}
    if (!plain) return '';
    if (plain.length > 1 && /[^\x00-\x7f]/.test(lower)) {
      // Ligatures and full-width forms decompose to ASCII; other multi-char
      // results (rare scripts) are left as they were.
      return /^[\x00-\x7f]+$/.test(plain) ? plain.toLowerCase() : lower;
    }
    return HOMOGLYPHS[plain] || plain.toLowerCase();
  }

  // Build a matchable "skeleton" of the text plus a map from each skeleton
  // character back to the original character it came from.
  function skeletonOf(chars) {
    var out = '';
    var map = [];
    for (var i = 0; i < chars.length; i++) {
      var m = mapChar(chars[i]);
      for (var j = 0; j < m.length; j++) { out += m[j]; map.push(i); }
    }
    return { text: out, map: map };
  }

  /* ---------- Pattern building ---------- */

  var LOOKALIKE = {
    a: 'a@4^', b: 'b8', c: 'c(<k', e: 'e3', g: 'g96', i: 'i1!|y', k: 'kc',
    l: 'l1|', o: 'o0', s: 's$5z', t: 't7+', u: 'uv', z: 'z2s'
  };
  // Punctuation allowed between letters (f.u.c.k, f-u-c-k). Spaces are not
  // allowed here, or "this hit" would read as "shit"; spelled-out words are
  // handled separately.
  var GAP = '[._~\\-\'"`]{0,2}';
  var PHRASE_GAP = '[\\s._~\\-\'"`]+';

  function esc(ch) { return ch.replace(/[-\\^$*+?.()|[\]{}\/]/g, '\\$&'); }

  function letterPattern(ch) {
    var set = LOOKALIKE[ch] || ch;
    // '*' and '#' often stand in for a vowel: f*ck, sh#t
    if ('aeiou'.indexOf(ch) !== -1) set += '*#';
    var unique = '';
    for (var i = 0; i < set.length; i++) if (unique.indexOf(set[i]) === -1) unique += set[i];
    return '[' + unique.split('').map(esc).join('') + ']+';
  }

  function wordPattern(word) {
    return word.split(' ').map(function (part) {
      return part.split('').map(letterPattern).join(GAP);
    }).join(PHRASE_GAP);
  }

  var ENDINGS = '(?:s|es|ed|d|ing|er|ers|ez|z|y)?';
  // A "y" ending is only allowed on words where it can't create a normal
  // word (spic -> spicy, cock -> cocky). Checked after matching.
  var NO_Y = { spic: 1, cock: 1, knob: 1, ass: 1, tit: 1, cum: 1, kink: 1, nig: 1, porn: 1 };

  function compile(category) {
    var anywhere = category.anywhere.slice().sort(function (a, b) { return b.length - a.length; });
    var word = category.word.slice().sort(function (a, b) { return b.length - a.length; });
    return {
      anywhere: anywhere.length ? new RegExp(anywhere.map(wordPattern).join('|'), 'g') : null,
      word: word.length
        ? new RegExp('(^|[^a-z0-9])((?:' + word.map(wordPattern).join('|') + ')' + ENDINGS + ')(?![a-z0-9])', 'g')
        : null,
      wordList: word
    };
  }

  var COMPILED = {};
  Object.keys(CATEGORIES).forEach(function (name) { COMPILED[name] = compile(CATEGORIES[name]); });

  /* ---------- Matching ---------- */

  // Returns [{start, end, category}] in skeleton coordinates.
  function findMatches(skel) {
    var found = [];
    Object.keys(COMPILED).forEach(function (name) {
      var c = COMPILED[name];
      var m;
      if (c.anywhere) {
        c.anywhere.lastIndex = 0;
        while ((m = c.anywhere.exec(skel)) !== null) {
          if (!m[0]) { c.anywhere.lastIndex++; continue; }
          found.push({ start: m.index, end: m.index + m[0].length, category: name });
        }
      }
      if (c.word) {
        c.word.lastIndex = 0;
        while ((m = c.word.exec(skel)) !== null) {
          var start = m.index + m[1].length;
          var hit = m[2];
          if (/y$/.test(hit)) {
            var stem = hit.slice(0, -1).replace(/[^a-z]/g, '');
            if (NO_Y[stem]) {
              c.word.lastIndex = start + hit.length;
              continue;
            }
          }
          found.push({ start: start, end: start + hit.length, category: name });
          // Let the next search start at the boundary character again.
          c.word.lastIndex = start + hit.length;
        }
      }
    });
    return found;
  }

  // Words spelled out with single spaces: "f u c k", "n i g g a".
  function findSpacedMatches(skel) {
    var found = [];
    var re = /(?:^|\s)((?:[a-z0-9@$!|*#+](?:\s+|$)){3,})/g;
    var m;
    while ((m = re.exec(skel)) !== null) {
      var run = m[1];
      var runStart = m.index + m[0].length - run.length;
      // Join the letters, remembering where each one sits in the text, so
      // only the bad letters are starred ("a f u c k" keeps the "a").
      var joined = '';
      var pos = [];
      for (var i = 0; i < run.length; i++) {
        if (!/\s/.test(run[i])) { joined += run[i]; pos.push(runStart + i); }
      }
      findMatches(joined).forEach(function (hit) {
        found.push({ start: pos[hit.start], end: pos[hit.end - 1] + 1, category: hit.category });
      });
    }
    return found;
  }

  /* ---------- Safety detectors (run on the skeleton) ---------- */

  var LINK_RE = /\b(?:https?:\/\/|www\.)\S+|\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.(?:com|net|org|gg|io|xyz|co|ly|tv|app|dev|site|online|link|info|uk|ru|tk|ml|ga|cf|gq|top|club|space|fun|lol|live|store|shop|biz|cc|vip|win|click|gl|gd|fm|ai|pw|su|ws)(?:\/\S*)?\b/g;
  var EMAIL_RE = /\b[a-z0-9._%+-]+\s*(?:@|\(at\)|\[at\])\s*[a-z0-9.-]+\s*(?:\.|\(dot\)|\[dot\])\s*[a-z]{2,}\b/g;
  var PHONE_RE = /(?:\+?\d{1,3}[\s.\-]?)?(?:\(\d{3}\)|\d{3})[\s.\-]?\d{3}[\s.\-]?\d{4}\b|\b\d{10,}\b/g;
  var ADDRESS_RE = /\b\d{1,6}\s+(?:[a-z0-9.']+\s+){1,4}(?:street|st|avenue|ave|road|rd|boulevard|blvd|lane|ln|drive|dr|court|ct|circle|cir|terrace|parkway|pkwy|highway|hwy|trail|trl|crescent)\b\.?/g;
  // "my snap is jake123", "snap: jake123", "discord @jake123". Plain mentions
  // ("roblox is fun") are left alone.
  var PLATFORMS = '(?:snap(?:chat)?|sc|insta(?:gram)?|ig|discord|tiktok|kik|whatsapp|telegram|wickr|wizz|yubo|twitter|facebook|fb|psn|xbox|steam|roblox|fortnite|epic)';
  var HANDLE = '@?[a-z0-9._#-]{3,32}\\b';
  var HANDLE_RE = new RegExp(
    '\\bmy\\s+' + PLATFORMS + '(?:\\s+(?:user(?:name)?|name|id|tag|acc(?:ount)?|code))?\\s+(?:is|=|:|-)\\s*' + HANDLE +
    '|\\b' + PLATFORMS + '\\s*(?::|=)\\s*' + HANDLE +
    '|\\b' + PLATFORMS + '\\s+@[a-z0-9._#-]{3,32}\\b',
    'g'
  );
  var CONTACT_ASK_RE = /\b(?:add|dm|text|call|message|msg|hmu|hit me up)\s+(?:me\s+)?(?:on|at|@)\s+(?:snap(?:chat)?|sc|insta(?:gram)?|ig|discord|dc|tiktok|kik|whatsapp|telegram|wizz|yubo)\b/;

  var GROOMING = [
    /\bhow old (?:are|r) (?:you|u|ya)\b/, /\bwhats? (?:is )?(?:your|ur) age\b/, /\ba\s*\/?\s*s\s*\/?\s*l\b/,
    /\bwhere (?:do|d) (?:you|u) live\b/, /\bwhere (?:are|r) (?:you|u) from\b/,
    /\bwhat(?:s| is)? (?:your|ur) (?:address|number|phone|snap|insta|school|real name|last name|full name|location)\b/,
    /\bwhat (?:school|grade|city|town|state)\b/,
    /\b(?:send|show|share) (?:me )?(?:a |some |ur |your |more )?(?:pic|pics|picture|pictures|photo|photos|selfie|selfies|nudes?|feet|body|face)\b/,
    /\bare (?:you|u) (?:alone|home alone|by yourself)\b/, /\bparents? (?:home|around|watching)\b/,
    /\b(?:dont|don't|do not|never) tell (?:your|ur|anyone|any1|nobody)\b/,
    /\b(?:our|a|this|its) (?:little )?secret\b/, /\bkeep (?:this|it) (?:between us|secret|a secret)\b/,
    /\bmeet (?:up|me|irl|in person|in real life)\b/, /\b(?:wanna|want to|lets|let's) (?:video ?)?(?:call|facetime|vc)\b/,
    /\bturn (?:on )?(?:your|ur) (?:cam|camera|webcam)\b/, /\bdelete (?:this|these|our) (?:chat|messages?)\b/,
    /\b(?:i'?ll|i will|ill) (?:buy|get|send) (?:you|u) (?:robux|vbucks|v-bucks|gift ?card|money|nitro)\b/,
    /\bfree (?:robux|vbucks|v-bucks|nitro)\b/, /\b(?:you'?re|ur|you are) (?:so )?mature for (?:your|ur) age\b/,
    /\b(?:are|r) (?:you|u) (?:a )?(?:boy|girl|virgin|single)\b/, /\b(?:bf|gf|boyfriend|girlfriend)\?/
  ];

  var SELF_HARM = [
    /\b(?:kill|hurt|cut|harm|end) (?:myself|my self|meself)\b/, /\bkms\b/, /\bunalive (?:myself|me)\b/,
    /\b(?:want|wanna|going|gonna|ready) (?:to )?die\b/, /\bsuicid(?:e|al)\b/, /\bend (?:it all|my life|everything)\b/,
    /\bno reason to (?:live|be alive)\b/, /\b(?:dont|don't|do not) want to (?:be alive|live|exist)\b/,
    /\bbetter off (?:dead|without me)\b/, /\bwish i (?:was|were) (?:dead|never born)\b/,
    /\bi (?:cut|starve) myself\b/
  ];

  /* ---------- Public API ---------- */

  function starRange(chars, map, start, end) {
    if (start >= end) return;
    var from = map[start];
    var to = map[end - 1];
    for (var i = from; i <= to; i++) {
      if (!/\s/.test(chars[i])) chars[i] = '*';
    }
  }

  function replaceRange(chars, map, start, end, label) {
    if (start >= end) return;
    var from = map[start];
    var to = map[end - 1];
    chars[from] = label;
    for (var i = from + 1; i <= to; i++) chars[i] = '';
  }

  function analyze(text) {
    var result = {
      text: text, changed: false, categories: [], severe: false,
      links: false, personalInfo: false, grooming: false, selfHarm: false
    };
    if (text == null || text === '') return result;

    var chars = Array.from(String(text));
    var skel = skeletonOf(chars);
    var s = skel.text;

    // Safety checks look at the plain text before anything is hidden.
    var plain = s.replace(/[^a-z0-9?'\/\s]/g, ' ').replace(/\s+/g, ' ');
    result.grooming = GROOMING.some(function (re) { return re.test(plain); }) || CONTACT_ASK_RE.test(plain);
    result.selfHarm = SELF_HARM.some(function (re) { return re.test(plain); });

    // Personal info and links are replaced with a label.
    var hides = [];
    function collect(re, label, flag) {
      re.lastIndex = 0;
      var m;
      while ((m = re.exec(s)) !== null) {
        if (!m[0]) { re.lastIndex++; continue; }
        hides.push({ start: m.index, end: m.index + m[0].length, label: label, flag: flag });
      }
    }
    collect(EMAIL_RE, '[email hidden]', 'personalInfo');
    collect(LINK_RE, '[link removed]', 'links');
    collect(PHONE_RE, '[number hidden]', 'personalInfo');
    collect(ADDRESS_RE, '[address hidden]', 'personalInfo');
    collect(HANDLE_RE, '[contact hidden]', 'personalInfo');

    // Drop overlaps (first one wins: email before link, etc.).
    hides.sort(function (a, b) { return a.start - b.start; });
    var kept = [];
    hides.forEach(function (h) {
      var last = kept[kept.length - 1];
      if (!last || h.start >= last.end) { kept.push(h); result[h.flag] = true; }
    });

    var matches = findMatches(s).concat(findSpacedMatches(s));
    var cats = {};
    matches.forEach(function (m) {
      cats[m.category] = true;
      if (SEVERE[m.category]) result.severe = true;
      starRange(chars, skel.map, m.start, m.end);
    });
    result.categories = Object.keys(cats);

    kept.forEach(function (h) { replaceRange(chars, skel.map, h.start, h.end, h.label); });

    result.text = chars.join('');
    result.changed = result.text !== String(text);
    return result;
  }

  function clean(text) {
    if (text == null) return text;
    return analyze(text).text;
  }

  function hasProfanity(text) {
    if (text == null || text === '') return false;
    return analyze(text).categories.length > 0;
  }

  // Tone down letter floods ("hiiiiiiii" -> "hiiii", "!!!!!!!!!" -> "!!!!")
  // and long all-caps shouting.
  function tidy(text) {
    if (!text) return text;
    var out = String(text).replace(/(.)\1{4,}/gu, '$1$1$1$1');
    var letters = out.replace(/[^A-Za-z]/g, '');
    if (letters.length >= 12) {
      var upper = letters.replace(/[^A-Z]/g, '').length;
      if (upper / letters.length > 0.7) {
        out = out.toLowerCase().replace(/(^\s*\w|[.!?]\s+\w)/g, function (c) { return c.toUpperCase(); });
      }
    }
    return out;
  }

  function selfTest() {
    var shouldCatch = [
      'fuck you', 'FUUUCK', 'f.u.c.k', 'f*ck this', 'f u c k', 'sh1t', '$hit', 'bullshit',
      'motherfucker', 'you are an ass', 'a55', '@sshole', 'b1tch', 'dumb bitches', 'kys',
      'retarded', 'crappy', 'damn it', 'wtf', 'fúck', 'ｆｕｃｋ', 'аss', 'f​uck',
      'kill yourself', 'go die', 'puta', 'mierda', 'scheiße', 'n i g g a', 'send nudes', 'porn'
    ];
    var shouldPass = [
      'this hit hard', 'class assignment', 'assess the passage', 'Charles Dickens', 'cockpit',
      'title', 'scum', 'shoe', 'Hello, how are you?', 'grass is green', 'Scunthorpe',
      'cumulative', 'spicy food', 'suspicious', 'swanky', 'analysis', 'therapist',
      'hitting the books', 'tilt', 'sussex', 'classic', 'technique', 'unique', 'computation',
      'passholder', 'cocktail', 'assassin', 'butter', 'pianist', 'grape',
      'document', 'peacock', 'hancock', 'sextant', 'essex', 'japan', 'skyscraper',
      'i love this game', 'gg wp', 'a b c', 'I am so mad lol', 'heyyy', 'escape',
      'ambassador', 'bass guitar', 'circumstance', 'scrapbook', 'hello world', 'shuttle',
      'raccoon', 'tycoon', 'cocoon', 'kitty', 'what time is it', 'night', 'cumin',
      'catering', 'door knob', 'no way', 'roblox is fun', 'ok so', 'cyst', 'mountain', 'cute af',
      'escort mission', 'squirtle', 'naked eye', 'Hercule', 'tsunami', 'sushi'
    ];
    var failures = [];
    shouldCatch.forEach(function (t) { if (!hasProfanity(t)) failures.push('MISSED: ' + t); });
    shouldPass.forEach(function (t) { if (hasProfanity(t)) failures.push('FALSE HIT: ' + t + ' -> ' + clean(t)); });
    return failures;
  }

  window.NexoraChatFilter = {
    clean: clean,
    hasProfanity: hasProfanity,
    analyze: analyze,
    tidy: tidy,
    _selfTest: selfTest
  };
})();
