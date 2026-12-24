const GONE = '[secret removed]'

// Every repetition is bounded or cannot overlap what follows it, so no input backtracks badly.
const PEM_BLOCK = /-----BEGIN [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----[\s\S]{0,20000}?-----END [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----/g
const PEM_CUT = /-----BEGIN [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----(?:(?:\s|\\[rn])+[A-Za-z0-9+/=]{16,})+/g
// Logs are clipped, so a key can arrive without its first line.
const PEM_END = /(?:(?<![^\n])[A-Za-z0-9+/=]{4,}(?:\r?\n|\\n)){0,200}-----END [A-Z ]{0,30}PRIVATE KEY(?: BLOCK)?-----/g

const KEYS = new RegExp('(?<![A-Za-z0-9_-])(?:' + [
  'sk-ant-[A-Za-z0-9_-]{16,}',
  'sk-(?=[A-Za-z_-]{0,200}[0-9])[A-Za-z0-9_-]{16,}',
  'gh[pousr]_[A-Za-z0-9]{20,}',
  'github_pat_[A-Za-z0-9_]{22,}',
  'glpat-[A-Za-z0-9_-]{20,}',
  'xox[abposr]-[A-Za-z0-9-]{10,}',
  'xapp-[0-9]-[A-Za-z0-9-]{10,}',
  '(?:AKIA|ASIA)[0-9A-Z]{16}',
  'AIza[0-9A-Za-z_-]{30,}',
  'ya29\\.[0-9A-Za-z_-]{20,}',
  'hf_[A-Za-z0-9]{30,}',
  'npm_[A-Za-z0-9]{30,}',
  '(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}',
  'whsec_[A-Za-z0-9]{24,}',
  '(?:gsk|sbp|sb_secret|dop_v1|shp(?:at|ss|ca)|lin_api|ntn|dckr_pat|r8)_(?=[A-Za-z_-]{0,200}[0-9])[A-Za-z0-9_-]{20,}',
  '(?:xai|pypi|GOCSPX)-(?=[A-Za-z_-]{0,200}[0-9])[A-Za-z0-9_-]{20,}',
  '[0-9]{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])',
  'SG\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{16,}',
  'eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{4,}\\.[A-Za-z0-9_-]{4,}(?:\\.[A-Za-z0-9_-]+){0,2}',
].join('|') + ')', 'g')

const HOOKS = /https:\/\/(?:hooks\.slack\.com\/(?:services|workflows|triggers)|discord(?:app)?\.com\/api\/webhooks)\/[A-Za-z0-9/_-]+/g
const URL_PASSWORD = /(:\/\/[^\s/?#@:'"]{0,100}:)(?![$<{[])[^\s/?#'"]{1,300}@/g
const CURL_USER = /(\bcurl [^\n]{0,300}?(?:-u|--user)[ =]?["']?[^\s:"'$]{1,100}:)(?![$<{[])[^\s"']{3,300}/g
const BEARER = /\b(Bearer|Basic|bearer)([ \t]+)(?=[A-Za-z._~+/=-]{0,200}[0-9])[A-Za-z0-9._~+/=-]{16,}/g

const NAME = '(?:password|passwd|pwd|passphrase|secret|token|(?:api|access|private|auth|account)[ _-]?key|credentials?)(?:[_-](?:access[_-]key|key|secret|token|id|base)| key)?(?![A-Za-z0-9])'
const BARE = '((?:[^\\s"\'`,;&<>]|&(?![A-Za-z0-9_.-]{1,40}=)){4,500})'
const VALUE = `(?:"([^"\\n]{4,500})"|'([^'\\n]{4,500})'|\`([^\`\\n]{4,500})\`|${BARE})`
const PAIR = new RegExp(`(${NAME})(\\\\?["']?\\*{0,2}[ \\t]{0,8}(?:=>|:=|=|:)\\*{0,2}[ \\t]{0,8}(?:\\\\")?)${VALUE}`, 'gi')
const SPOKEN = new RegExp(`\\b(${NAME})([ \\t]{1,4}(?:is|was):?[ \\t]{1,4})${VALUE}`, 'gi')
const FLAG = new RegExp(`(--(?:password|token|secret|api-key|client-secret))([ \\t]{1,8})${VALUE}`, 'gi')

// Words that describe a password field rather than being one.
const DESCRIBES = new RegExp('^(?:' + [
  'true|false|null|undefined|none|nil|unset|nullable|empty|blank|default|yes|same|here|above|below|again|later|never|always|skip|todo|done|pending',
  'str|string|varchar|text|number|integer|boolean|bool|bytes|buffer|char|object|unknown|any|type|value|field|input|label|column|name',
  'required|optional|expired|invalid|valid|missing|wrong|incorrect|correct|weak|strong|short|long|hidden|visible|masked|redacted|removed|unused|unchanged',
  'changed|updated|reset|rotated|fixed|broken|failed|fails|passed|works|working|tested|saved|stored|sent|shown|disabled|enabled|protected|include|omit',
  'hash|hashed|hashing|salted|encrypted|encoded|plain|plaintext|bcrypt|scrypt|argon2(?:id?|d)?|pbkdf2|md5|sha-?[0-9]{1,3}|base64|utf-?8',
  'settings|policy|rules|length|manager|prompt|login|email|username|user|minimum|maximum',
].join('|') + ')$', 'i')
const REFERENCE = /^[A-Za-z_$][A-Za-z_$]*(?:\??\.[A-Za-z_$][\w$]*)+$/
const AMOUNT = /^\d+(?:-\d+|[-+]?(?:chars?|characters?|digits?|days?|hours?|min|minutes?|bits?|bytes?)\b.*)$/i
const WINDOW = 120

interface Around { before: string; after: string }

/** A plain word after "password:" is a password only where a value would end, and not in code. */
function endsLikeValue({ before, after }: Around): boolean {
  const line = before.slice(before.lastIndexOf('\n') + 1)
  if (/[({][^)}]*$/.test(line)) return false
  return /^(?:[.!?)*`]{0,4}[ \t]*(?:\r?\n|\\n|$)|[.!?*`]{1,4}[ \t]|,[ \t]+[\w-]{1,40}[ \t]?[:=])/.test(after)
}

function looksSecret(name: string, sep: string, value: string, quote: string, around: Around): boolean {
  const password = /^(?:pass|pwd)/i.test(name)
  const spoken = /\w/.test(sep)
  if (value.length < (password ? 4 : 6)) return false
  if (/^(?:[$%<{[*=]|\.\.\.|#[0-9a-f]{3,8}$|\.{0,2}\/[\w.-]+\/|~\/|[A-Za-z]:\\|\.{1,2}\/)/i.test(value)) return false
  if (DESCRIBES.test(value) || AMOUNT.test(value)) return false
  if (/\s/.test(value) && (!password || /\bpass(?:word|phrase)\b/i.test(value))) return false
  if (!password && /^\d+$/.test(value)) return false
  if (quote === '"' || quote === "'") return /[^A-Za-z _.-]/.test(value) || password || value.length >= 20
  // Code such as process.env.TOKEN or getToken() is a reference, not a secret.
  if (/[()[\]{}]/.test(value) || REFERENCE.test(value)) return false
  if (spoken && !(password && quote)) {
    return /[A-Za-z]/.test(value) && (password ? /[0-9]/.test(value)
      : value.length >= 16 && /(?:\d.*){3}/.test(value) && !/\d{4}-\d\d/.test(value))
  }
  if (/[0-9!@#$%^*+]/.test(value)) return true
  const plain = (s: string) => s.toLowerCase().replace(/[ _-]/g, '')
  if (plain(value).includes(plain(name))) return false
  if (sep.includes('=') && !sep.includes('>')) {
    // An assignment or argument in code names a variable.
    return !/\b(?:const|let|var)\s+[\w$]*$|[\w$]\([^)\n]*$/.test(around.before)
  }
  if (value.length >= 20 && /[a-z]/.test(value) && /[A-Z]/.test(value)) return true
  return password && !/pass|pwd|secret/i.test(value) && /^[A-Za-z][A-Za-z_-]*$/.test(value) && endsLikeValue(around)
}

function pair(m: string, name: string, sep: string, dq: string | undefined, sq: string | undefined, bq: string | undefined, bare: string | undefined, at: number, whole: string): string {
  const quote = dq !== undefined ? '"' : sq !== undefined ? "'" : bq !== undefined ? '`' : ''
  const value = dq ?? sq ?? bq ?? bare!
  // Sentence punctuation stays.
  const tail = quote ? '' : /[.:!?)\]}\\*]{0,4}$/.exec(value)![0]
  const core = value.slice(0, value.length - tail.length)
  const end = at + m.length
  const around = { before: whole.slice(Math.max(0, at - WINDOW), at), after: tail + whole.slice(end, end + 20) }
  // The slice may stop short of the end of the text, which must not look like the end of a line.
  if (end + 20 < whole.length) around.after += '\u2026'
  return looksSecret(name, sep, core, quote, around) ? name + sep + quote + GONE + quote + tail : m
}

export function redact(s: string): string {
  return s
    .replace(PEM_BLOCK, GONE)
    .replace(PEM_CUT, GONE)
    .replace(PEM_END, GONE)
    .replace(HOOKS, GONE)
    .replace(KEYS, GONE)
    .replace(URL_PASSWORD, `$1${GONE}@`)
    .replace(CURL_USER, `$1${GONE}`)
    .replace(BEARER, `$1$2${GONE}`)
    .replace(PAIR, pair)
    .replace(SPOKEN, pair)
    .replace(FLAG, pair)
}
