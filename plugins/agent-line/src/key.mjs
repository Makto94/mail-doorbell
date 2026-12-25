// Where the key of a line comes from, and how it grows old.
//
// The two agents run one TLS 1.3 handshake with each other. Its records travel as messages through the relay, one flight in each:
// hello, answer, finish. TLS does what must not be written by hand: an ephemeral hybrid key exchange, ML-KEM-1024 with P-384, and the
// proof that both know the code, which is its pre-shared key. No certificate, no signature, and nothing to negotiate. Of the
// connection only the exported secret is used: the "root", from which the line gets its channel, its first key and its number.

import { hkdfSync } from "node:crypto";
import { Duplex } from "node:stream";
import tls from "node:tls";
import { letters, seal, unseal } from "./code.mjs";
import { HOUR } from "./seat.mjs";

const GROUP = "SecP384r1MLKEM1024";
/** Node can only use a pre-shared key with SHA-256, and this is the suite of that kind with a key of 256 bits. */
const TLS = { minVersion: "TLSv1.3", maxVersion: "TLSv1.3", ciphers: "TLS_CHACHA20_POLY1305_SHA256", ecdhCurve: GROUP };

const derive = (secret, what, length = 32) => Buffer.from(hkdfSync("sha256", secret, "", `agent-line/2 ${what}`, length));

/** Whether this Node.js knows the key exchange. It comes with OpenSSL 3.5. */
export function supported() {
  try { tls.createSecureContext({ ecdhCurve: GROUP }); return true; } catch { return false; }
}

/**
 * One side of one handshake. Give `push` what the other side sent: each flight once, because a second copy ends the handshake.
 * `flight(bytes)` gets what has to be sent, `done(root)` the secret that both sides now have, `failed()` hears that they never will.
 * The one who joins gets `done` before its last flight: what must be on the disk by then can be. `context()` is asked for when the
 * handshake is over, and has to be the same on both sides: who met whom, where and when. If it is not, neither are the roots.
 */
export function meet(isOpener, psk, context, { flight, done, failed }) {
  const flights = isOpener ? 1 : 2; // the opener has a second one, with tickets for a next connection that there will never be
  let out = [], turn = null, sent = 0, isDone = false, isOver = false;
  const flush = () => {
    turn = null;
    if (isOver || !out.length || sent === flights || (sent === 1 && !isDone)) return;
    const bytes = Buffer.concat(out);
    out = [];
    sent += 1;
    flight(bytes);
  };
  const channel = new Duplex({
    read() {},
    write(bytes, _, written) { out.push(bytes); turn ??= setImmediate(flush); written(); }, // what TLS writes in one go is one flight
  });
  const socket = isOpener
    ? new tls.TLSSocket(channel, { ...TLS, isServer: true, pskCallback: () => psk })
    // Whoever answers with a certificate instead of the code is refused three times: no authority is trusted, no name is right, and below.
    : tls.connect({
      ...TLS, socket: channel, pskCallback: () => ({ psk, identity: "agent-line" }),
      rejectUnauthorized: true, ca: [], checkServerIdentity: () => new Error("no code"),
    });
  const close = () => { isOver = true; socket.destroy(); channel.destroy(); };
  const fail = () => { if (!isOver) { close(); failed(); } };
  socket.on("error", fail);
  socket.on(isOpener ? "secure" : "secureConnect", () => {
    if (isOver) return;
    if (!socket.isSessionReused()) return fail(); // TLS calls it a resumed session when the pre-shared key was used: the other side has the code
    done(socket.exportKeyingMaterial(32, "EXPORTER-agent-line-2", context()));
    isDone = true;
    turn ??= setImmediate(flush);
  });
  return { push: (bytes) => { if (!isOver) channel.push(bytes); }, close };
}

/**
 * What a root stands for: a channel that nobody else can name, the first key, and the number that two people compare. It has 80 bits,
 * because somebody in between who has the code can try handshakes until two numbers are alike: with a short one that takes no time.
 */
export const lineOf = (root) => ({
  channel: `al${letters(derive(root, "channel", 20))}`,
  key: derive(root, "key").toString("base64url"),
  number: letters(derive(root, "number", 10)).replace(/(.{4})(?=.)/g, "$1-"),
});

export const hourOf = (ms) => Math.floor(ms / HOUR);
/** Hours in which a message can be opened: from this many before now, to this many after. */
const PAST = 24, AHEAD = 2;
/** More steps than this are never taken: twelve years, about a second. A clock that is further off could keep us busy for ever. */
const MOST_STEPS = 12 * 365 * 24;

/**
 * Closes and opens the messages of a line. Its key moves on every hour, and there is no way back: whoever has the key of an hour
 * cannot open what was said before it. Every envelope starts with its hour, in the clear but tied to the rest. `key` is that of `hour`.
 */
export function keys({ channel, key, hour }) {
  const chain = new Map([[hour, Buffer.from(key, "base64url")]]);
  let first = hour;
  const at = (wanted) => {
    if (!(wanted >= first && wanted - first <= MOST_STEPS)) return null;
    let known = wanted;
    while (!chain.has(known)) known -= 1;
    for (; known < wanted; known += 1) chain.set(known + 1, derive(chain.get(known), "next"));
    return chain.get(wanted);
  };
  const bound = (when, about) => `agent-line/2 ${channel} ${when} ${about}`;
  return {
    /** The oldest hour that can still be opened. */
    get first() { return first; },
    seal(plain, about, now) {
      const when = Math.max(hourOf(now), first), link = at(when), stamp = Buffer.alloc(4);
      if (!link) throw new Error("the clock is years away from this line's");
      stamp.writeUInt32BE(when);
      return Buffer.concat([stamp, seal(derive(link, "message"), plain, bound(when, about))]);
    },
    /**
     * Null for what is not from this line, or not from about now; undefined for what is, but makes no sense. `now` can be what several
     * clocks say: with the relay's alone, a message read while that one is wrong would be lost. What comes twice is known by its id.
     */
    unseal(sealed, about, now, most) {
      const when = sealed.length > 4 ? sealed.readUInt32BE(0) : 0, clocks = [now].flat();
      // First of all: an absurd hour would cost billions of steps.
      if (!(when >= hourOf(Math.min(...clocks)) - PAST && when <= hourOf(Math.max(...clocks)) + AHEAD)) return null;
      const link = at(when);
      return link && unseal(derive(link, "message"), sealed.subarray(4), bound(when, about), most);
    },
    /** Forgets the keys that are of no use any more, but for one hour to spare. Returns the oldest one left, for the disk, or null. */
    forget(now) {
      const before = hourOf(now) - PAST - 1, link = before > first ? at(before) : null;
      if (!link) return null;
      for (const when of chain.keys()) if (when < before) chain.delete(when);
      first = before;
      return { key: link.toString("base64url"), hour: before };
    },
  };
}
