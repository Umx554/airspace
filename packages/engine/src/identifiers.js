// identifiers.js — language-agnostic identifier extraction and salted hashing.
//
// Used to spot "silent conflicts": two sessions touching the same symbol in
// different regions or files (POSSIBLE severity, ARCHITECTURE §4). Only the
// salted hashes leave the machine, never the identifiers themselves (D5).
//
// Design choice: deliberately simple and language-agnostic. We do NOT try to
// strip string literals or comments, because that needs per-language rules and
// identifiers inside strings are often real references (SQL in strings, config
// keys, reflection). Noise is controlled by the stop-list and the 3-char
// minimum instead. Matching is case-sensitive (so `userId` and `USERID` are
// different identifiers), but the stop-list is checked case-insensitively so
// `SELECT`/`select` and `True`/`true` are all dropped.
import { createHash } from 'node:crypto';

// Identifiers: [A-Za-z_][A-Za-z0-9_]{2,}, not preceded by a word character so
// hex/number suffixes like `0xff` or `10px` do not yield `xff` / `px`.
const IDENT_RE = /(?<![A-Za-z0-9_])[A-Za-z_][A-Za-z0-9_]{2,}/g;

const WORDS = `
  abstract and any as asc assert async await auto begin bool boolean break by byte
  case cast catch char class const constexpr continue create crate debugger declare
  def default defer del delete desc distinct do done double dyn elif else end enum
  esac except exec exists explicit export extends extern false fallthrough fi final
  finally float for foreach from func function get global goto group having
  if impl implements import in index inline insert instanceof int interface into
  is join key lambda left let limit long loop match mod module mut namespace native
  new nil none nonlocal not null nullptr object of offset on operator or order outer
  override package pass primary private protected pub public raise readonly ref
  register restrict return right select self set short signed sizeof static string
  struct super switch synchronized table template then this throw throws trait
  transient true try type typedef typeof undefined union unique unsafe unsigned
  update use using values var void volatile where while with yield
  yes off str elsif unless until local echo export source
  len print println printf range chan map make append nullable
  char16_t char32_t uint8_t uint16_t uint32_t uint64_t int8_t int16_t int32_t int64_t size_t
  i8 i16 i32 i64 u8 u16 u32 u64 f32 f64 usize isize
  include define ifdef ifndef endif pragma
  the
`;

/** Lower-cased stop-list: keywords shared by C/JS/TS/Python/Go/Java/Rust/SQL/YAML/shell
 *  plus very common words. Only words of ≥3 chars matter (shorter never match). */
export const STOP_WORDS = new Set(
  WORDS.split(/\s+/).filter((w) => w.length >= 3).map((w) => w.toLowerCase()),
);

/**
 * Extract unique identifiers from source lines, in first-seen order.
 * @param {string[]} lines changed lines (without the diff `+`/`-` prefix)
 * @returns {string[]}
 */
export function extractIdentifiers(lines) {
  const seen = new Set();
  const out = [];
  for (const line of lines ?? []) {
    if (typeof line !== 'string') continue;
    for (const [id] of line.matchAll(IDENT_RE)) {
      if (seen.has(id) || STOP_WORDS.has(id.toLowerCase())) continue;
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/**
 * Salted identifier hash: sha256(salt + ':' + id), hex, first 16 chars.
 * @param {string} id
 * @param {string} salt per-repo salt
 * @returns {string}
 */
export function hashIdentifier(id, salt) {
  if (typeof id !== 'string') throw new TypeError('hashIdentifier: id must be a string');
  if (typeof salt !== 'string') throw new TypeError('hashIdentifier: salt must be a string');
  return createHash('sha256').update(`${salt}:${id}`).digest('hex').slice(0, 16);
}

/**
 * Return copies of the hunks with `ids` set to the salted hashes of the
 * identifiers in their added + removed lines. Binary hunks get `ids: []`.
 * Input hunks are not mutated.
 * @param {object[]} hunks
 * @param {string} salt
 * @returns {object[]}
 */
export function attachIdentifiers(hunks, salt) {
  if (typeof salt !== 'string') throw new TypeError('attachIdentifiers: salt must be a string');
  return (hunks ?? []).map((h) => {
    if (h.binary) return { ...h, ids: [] };
    const ids = extractIdentifiers([...(h.removed ?? []), ...(h.added ?? [])]);
    return { ...h, ids: [...new Set(ids.map((id) => hashIdentifier(id, salt)))] };
  });
}
