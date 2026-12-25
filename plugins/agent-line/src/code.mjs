// The code that two agents share is the whole line: from it come the name of the channel and the key that nobody else has.

import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { Fail, USAGE } from "./seat.mjs";

const VERSION = "1", RELAY = "https://ntfy.sh", LOCAL = "local";
/** No i, l, o or u: nothing to mistake for something else, and a double click takes the whole code. */
const LETTERS = "0123456789abcdefghjkmnpqrstvwxyz";
/** Nothing that arrives may unfold into more than this. */
const UNFOLDED = 50_000_000;

function letters(bytes) {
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
const check = (secret, relay) => createHash("sha256").update(`agent-line ${VERSION}`).update(secret).update(relay).digest().subarray(0, 2);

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
  const secret = randomBytes(16), kept = relay === RELAY ? "" : relay.replace(/^https:\/\//, "");
  return VERSION + letters(Buffer.concat([check(secret, kept), secret, Buffer.from(kept)]));
}
export const LOCALLY = LOCAL;

/** What a code stands for: `{ channel, relay }`, and how to close and open what travels there. */
export function readCode(text) {
  const code = String(text).trim().toLowerCase(), rest = code.slice(1).replaceAll("o", "0").replace(/[il]/g, "1"), raw = bytes(rest);
  if (/^[2-9a-z]/.test(code) && raw?.length >= 18) throw new Fail(USAGE, "this code needs a newer agent-line");
  if (code[0] !== VERSION || !raw || raw.length < 18) throw new Fail(USAGE, "that is not a code of agent-line");
  const secret = raw.subarray(2, 18), kept = raw.subarray(18).toString("utf8");
  if (letters(raw) !== rest || !check(secret, kept).equals(raw.subarray(0, 2))) throw new Fail(USAGE, "that code has a mistake in it: copy it again");
  const relay = kept === "" ? RELAY : kept === LOCAL ? null : relayOf(/^http:/.test(kept) ? kept : `https://${kept}`);
  const derive = (what, length) => Buffer.from(hkdfSync("sha256", secret, "", `agent-line/${VERSION} ${what}`, length));
  const channel = `al${letters(derive("channel", 20))}`, key = derive("key", 32);
  /** `about` ties the bytes to their place: the channel, and for a file the message it came with. */
  const bound = (about) => Buffer.from(`agent-line/${VERSION} ${channel} ${about}`);
  return {
    channel, relay,
    seal(plain, about = "message") {
      const nonce = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, nonce).setAAD(bound(about));
      return Buffer.concat([nonce, cipher.update(deflateRawSync(plain)), cipher.final(), cipher.getAuthTag()]);
    },
    /** Null for anything that was not closed with this code; undefined for what was, but unfolds into nonsense or into more than `most`. */
    unseal(sealed, about = "message", most = UNFOLDED) {
      let folded;
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12), { authTagLength: 16 }).setAAD(bound(about)).setAuthTag(sealed.subarray(-16));
        folded = Buffer.concat([decipher.update(sealed.subarray(12, -16)), decipher.final()]);
      } catch { return null; }
      try { return inflateRawSync(folded, { maxOutputLength: most }); } catch { return undefined; }
    },
  };
}
