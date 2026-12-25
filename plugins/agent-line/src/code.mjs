// The code that one agent gives to the other. Between two computers it works once, and only proves who is coming in: the two meet on a
// channel that it names, and the line gets a key that is not in it (key.mjs). On one computer it is the name of a file, and no more.

import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { Fail, USAGE } from "./seat.mjs";

/** The first letter of a code: a line in a file of this computer, and a line through a relay. There is no other way to meet, so nothing to fall back to. */
const HERE = "1", FAR = "2", SECRET = { [HERE]: 16, [FAR]: 32 };
const RELAY = "https://ntfy.sh", LOCAL = "local";
/** No i, l, o or u: nothing to mistake for something else, and a double click takes the whole code. */
const LETTERS = "0123456789abcdefghjkmnpqrstvwxyz";
/** Nothing that arrives may unfold into more than this. */
const UNFOLDED = 50_000_000;

export function letters(bytes) {
  let out = "", bits = 0, value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    for (bits += 8; bits >= 5; bits -= 5) out += LETTERS[(value >> (bits - 5)) & 31];
    value &= 255;
  }
  return bits ? out + LETTERS[(value << (5 - bits)) & 31] : out;
}
function bytes(text) {
  const out = [];
  let bits = 0, value = 0;
  for (const letter of text) {
    const n = LETTERS.indexOf(letter);
    if (n < 0) return null;
    value = ((value << 5) | n) & 4_095;
    if ((bits += 5) >= 8) out.push((value >> (bits -= 8)) & 255);
  }
  return Buffer.from(out);
}
const check = (version, secret, relay) => createHash("sha256").update(`agent-line ${version}`).update(secret).update(relay).digest().subarray(0, 2);

/** A relay's address without what is always there. Plain http is for this computer only. */
export function relayOf(text) {
  let url;
  try { url = new URL(text); } catch { throw new Fail(USAGE, "--relay takes an address such as https://ntfy.example.com"); }
  const here = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(url.hostname);
  if (!(url.protocol === "https:" || (url.protocol === "http:" && here)) || url.username || url.password || url.search || url.hash)
    throw new Fail(USAGE, "--relay takes a plain https:// address");
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

/** Makes the code of a new line: on the usual relay, on the one given, or in a folder of this computer ("local"). */
export function newCode(relay = RELAY) {
  const version = relay === LOCAL ? HERE : FAR, secret = randomBytes(SECRET[version]), kept = relay === RELAY ? "" : relay.replace(/^https:\/\//, "");
  return version + letters(Buffer.concat([check(version, secret, kept), secret, Buffer.from(kept)]));
}
export const LOCALLY = LOCAL;

/**
 * What a code stands for. On one computer: `{ channel }`. Between two: `{ channel, relay }` of the meeting, the `psk` that proves the
 * code, and the envelope around what is said there, which hides names and times from the relay and protects nothing else.
 */
export function readCode(text) {
  const code = String(text).trim().toLowerCase(), version = code[0], rest = code.slice(1).replaceAll("o", "0").replace(/[il]/g, "1"), raw = bytes(rest);
  if (/^[3-9a-z]/.test(code) && raw?.length >= 18) throw new Fail(USAGE, "this code needs a newer agent-line");
  const end = 2 + SECRET[version];
  if (!raw || !(raw.length >= end)) throw new Fail(USAGE, "that is not a code of agent-line");
  const secret = raw.subarray(2, end), kept = raw.subarray(end).toString("utf8");
  if (letters(raw) !== rest || !check(version, secret, kept).equals(raw.subarray(0, 2))) throw new Fail(USAGE, "that code has a mistake in it: copy it again");
  const derive = (what, length) => Buffer.from(hkdfSync("sha256", secret, "", `agent-line/${version} ${what}`, length));
  const channel = `al${letters(derive("channel", 20))}`;
  if (version === HERE) {
    if (kept === LOCAL) return { channel, relay: null };
    throw new Fail(USAGE, "this line is from agent-line 1, which this version does not speak: update both sides, then make a new one with agent-line open");
  }
  const relay = kept === "" ? RELAY : relayOf(/^http:/.test(kept) ? kept : `https://${kept}`), key = derive("envelope", 32).toString("base64url");
  return { channel, relay, key, psk: derive("psk", 32), ...envelope(channel, key) };
}

/** Closes and opens what is said at a meeting. */
export function envelope(channel, key) {
  const secret = Buffer.from(key, "base64url"), bound = (about) => `agent-line/2 ${channel} ${about}`;
  return {
    seal: (plain, about = "message") => seal(secret, plain, bound(about)),
    unseal: (sealed, about = "message", _now, most) => unseal(secret, sealed, bound(about), most),
  };
}

/** Compresses and encrypts with AES-256-GCM. `bound` ties the bytes to their place: the channel, and what they are there. */
export function seal(key, plain, bound) {
  const nonce = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, nonce).setAAD(Buffer.from(bound));
  return Buffer.concat([nonce, cipher.update(deflateRawSync(plain)), cipher.final(), cipher.getAuthTag()]);
}

/** Null for anything that was not closed with this key; undefined for what was, but unfolds into nonsense or into more than `most`. */
export function unseal(key, sealed, bound, most = UNFOLDED) {
  let folded;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12), { authTagLength: 16 });
    decipher.setAAD(Buffer.from(bound)).setAuthTag(sealed.subarray(-16));
    folded = Buffer.concat([decipher.update(sealed.subarray(12, -16)), decipher.final()]);
  } catch { return null; }
  try { return inflateRawSync(folded, { maxOutputLength: most }); } catch { return undefined; }
}
