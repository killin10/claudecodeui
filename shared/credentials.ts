//----------------- CREDENTIALS IN DISPLAY TEXT ------------
const hidden = '[REDACTED]';

// Match suffixes for environment variables and camelCase JSON fields, but not
// arbitrary business keys (event_key, cache_key) or ordinary commit hashes.
const name = /(?:authorization|cookie|_pass|password|passwd|secret|token|api[ _-]?key|access[_-]?key(?:[_-]?id)?|(?:private|signing|secret|encryption|auth)[_-]?key|credential|capability|database_url|signature|\bauth|\bbearer)s?(?:_file)?/;
const separator = /\\?["']?[ \t]*[:=：][ \t]*/;
const flag = /--(?:[\w-]{1,64}-)?(?:token|secret|password|api[_-]?key|cookie|credential|capability)[ \t]+/;
// An unfinished quote consumes the rest of its line. An existing mask must
// stop at ']' so a second pass preserves subsequent URL parameters.
const quoted = /\\"[^\r\n]*?(?:\\"|(?=[\r\n]|$))|"(?:\\.|[^"\\\r\n])*"?|'(?:\\.|[^'\\\r\n])*'?|`[^`\r\n]*`?/;
const bare = /\[REDACTED\]|[^\s,;}"'`，。；！？]+/;
const value = `(?:${quoted.source}|${bare.source})`;
const assignment = new RegExp(`(${name.source}${separator.source}|${flag.source})(${value})`, 'gi');
const sensitiveParam = new RegExp(`(?:${name.source}|^key|^sig|^sign|^pwd|^code_verifier|^sas)$`, 'i');

// Raw headers may carry several pairs. Quoted JSON fields instead go through
// the single-value assignment rule, which keeps surrounding JSON intact.
const pair = String.raw`[\w.-]+[ \t]*=[ \t]*${value}?`;
const header = /(?:[ \t]*[:=][ \t]*|[ \t]+)/;
const cookies = new RegExp(
  String.raw`(?:\b|_)cookie(?:[ \t]*[:=][ \t]*(?:${pair}|${value})|[ \t]+${pair})(?:;[ \t]*${pair})*`, 'gi',
);
// A colon or '=' marks an explicit header, including provider-specific schemes.
// Without a delimiter, only known schemes qualify (“authorization failed for …” is prose).
const authScheme = /(?:basic|bearer|token|apikey|digest|bot|AWS4-HMAC-SHA256)/;
const customScheme = /[ \t]*[:=：][ \t]*[a-z][\w.-]{0,63}[ \t]+(?![\/\\]|https?:\/\/)/;
const authorization = new RegExp(
  String.raw`(?:\b|_)authorization(?:${header.source}${authScheme.source}[ \t]+|${customScheme.source})(?:${pair}(?:,[ \t]*${pair})*|${value})`, 'gi',
);
const scheme = new RegExp(String.raw`\b(Basic|Bearer|x-api-key|api_key|api key)[ \t]+(${quoted.source}|[\w+~-][\w.~+/-]*=*)`, 'gi');

function maskAssignment(match: string, prefix: string, raw: string) {
  if (/^(true|false|null)$/i.test(raw) && /auth["']?\s*:/i.test(prefix)) return match;
  if (/token\s*：/i.test(prefix) && /^(?:已过期|已失效|无效)$/.test(raw)) return match;
  const quote = /^(?:\\"|["'`])/.exec(raw)?.[0] ?? '';
  return prefix + quote + hidden + quote;
}

function maskScheme(match: string, scheme: string, token: string) {
  if (/^["'`]/.test(token)) return hidden;
  if (/^api key$/i.test(scheme) && /^[a-z]{1,15}$/i.test(token)) return match;
  // Bare Basic credentials encode user:password. Don't hide “Basic auth”.
  if (/^basic$/i.test(scheme) && token.length < 16) {
    try {
      return atob(token).includes(':') ? hidden : match;
    } catch {
      return match;
    }
  }
  // Only bare schemes need to distinguish explanatory prose from values.
  return /^(?:auth|authentication|authorization|token|tokens|rotation|is|required|expired|failed|missing)$/i.test(token)
    ? match : hidden;
}

// Match each name first, so an ordinary parameter can contain another signed
// URL. Only query values end at '&' or '#'; passwords elsewhere may contain both.
function maskParameters(text: string) {
  const parameter = /[?&#]([\w.%+-]+)=/g;
  const content = /[^&#\s"'<>，。；！？]+/y;
  let result = '', start = 0;
  for (let match; (match = parameter.exec(text));) {
    const key = match[1].replace(/%([\da-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    if (!sensitiveParam.test(key)) continue;
    content.lastIndex = parameter.lastIndex;
    if (!content.test(text)) continue;
    result += text.slice(start, parameter.lastIndex) + hidden;
    // Keep a Markdown link's closing delimiter, never a suffix after an internal ')'.
    start = content.lastIndex - Number(text[content.lastIndex - 1] === ')');
    parameter.lastIndex = content.lastIndex;
  }
  return result + text.slice(start);
}

/** Shared by Roz's browser capture guard and server read projections. Mask
 * credentials before splitting, searching or clipping; never use for authentication. */
export function redactCredentials(text: string): string {
  const plain = text
    .replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/gi, hidden)
    .replace(/(\b[a-z][\w+.-]{0,31}:\/\/)[^/?#\s]+@/gi, `$1${hidden}@`);
  return maskParameters(plain)
    .replace(cookies, hidden)
    .replace(authorization, hidden)
    .replace(assignment, maskAssignment)
    .replace(scheme, maskScheme)
    .replace(/\b(?:secret|token|capability)[ \t]+[a-f\d]{64}\b/gi, hidden)
    .replace(/\b(?:sk-|gh[pousr]_|ck_|github_pat_|glpat-|xox[baprs]-)[\w.-]+|\b(?:AKIA|ASIA)[A-Z\d]{16}/gi, hidden)
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, hidden);
}
