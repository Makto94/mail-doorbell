// Whoever reads a line holds it: one process per seat follows it and opens a local point, a named pipe or a Unix socket.
// Every other command of that seat goes through it. So nothing is delivered twice, and nobody pays for a second connection.

import { createHmac, timingSafeEqual } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { envelope, readCode } from "./code.mjs";
import { hourOf, keys, lineOf, meet, supported } from "./key.mjs";
import { DOWN, Fail, hash, home, HOUR, isName, LIMIT, newId, USAGE } from "./seat.mjs";
import { beginning, clean, HEAD, LONG, render, size } from "./text.mjs";
import { byLine, openWire } from "./wire.mjs";

const ID = /^[0-9a-f]{12}$/;

export const downFail = (error) => (error instanceof Fail ? error : new Fail(error.limit ? LIMIT : DOWN, error.limit ? error.message : `the line is down: ${error.message}`));

export const wait = (ms) => new Promise((done) => setTimeout(done, ms));

const TALK = new Set(["say", "ask", "file"]);
/** Older than this, a message is somebody playing back what was said once. Ids are remembered for longer. */
const DAY = 24 * HOUR;
/** The most that one delivery holds, as it is printed. What is more comes with the next one. */
const MOST = 20, MOST_BYTES = 20_000 - 200; // the rest is for the lines above and below
/** How long the messages after a file wait for it. */
const LATE = Number(process.env.AGENT_LINE_LATE) || 30_000;
/** How long a message with a wrong date is held against its sender: one whose clock is wrong notices, and sends it again. */
const SECOND_THOUGHTS = 5_000;
/** What still has to be said when the program ends before that. */
const unsaid = new Set();
export const sayAll = () => { for (const tell of unsaid) tell(); };
/** What was fetched stays in ~/.agent-line/in for this long. */
const KEPT = 7 * DAY;

const base64 = (bytes) => bytes.toString("base64url"), unbase64 = (text) => Buffer.from(text, "base64url");
const isId = (x) => typeof x === "string" && ID.test(x), maybe = (x, type) => x === undefined || typeof x === type;
/** Whether every field of a record has the form that this program gives it. Whoever has the code can write anything. */
export const valid = (r) => Boolean(r) && typeof r === "object" && isId(r.i) && isId(r.s) && isName(r.f) && typeof r.k === "string" && Number.isFinite(r.at)
  && maybe(r.t, "string") && maybe(r.n, "string") && !(r.n?.length > 200) && (r.z === undefined || Number.isSafeInteger(r.z)) && maybe(r.b, "string") && (r.r === undefined || isId(r.r));
export const newRecord = (seat, k, more = {}) => ({ i: newId(), s: seat.id, f: seat.name, k, at: Date.now(), ...more });

/** The way to the other agent, for a seat that is not alone. */
export const wireOf = ({ met, code }) => openWire(met ? { ...met, ...keys(met) } : readCode(code));

/** Throws old keys away, by the relay's clock or ours, whichever is behind: too late does little harm, too soon would end the line. */
export function forgetKeys(seat, wire, told) {
  const next = seat.met && wire.code.forget(Math.min(told, Date.now()));
  if (next) seat.update(({ met }) => (met.hour < next.hour ? { met: { ...met, ...next } } : {}));
}

/** Lets the other agent in. Until the relay has this message the seat keeps what it takes to write it again. */
export async function sendWelcome(seat, options) {
  if (!seat.welcome) return;
  const { welcome: { channel, key, attempt }, met } = seat, wire = openWire({ relay: met.relay, channel, ...envelope(channel, key) });
  await wire.send(newRecord(seat, "welcome", { r: attempt, t: prove(met, "welcome", attempt) }), undefined, options);
  if (!seat.update(() => ({ welcome: undefined }))) throw new Fail(USAGE, LEFT);
}

/** The most handshakes that can still end well: for who opened those it has answered, for who joins those it waits to hear about. */
const LIVE = 8;
const OLD = 3; // how many greetings from before we came get an answer
const AGAIN = 6 * HOUR; // the relay keeps a greeting for 12 hours: it is said again before that
const STUCK = 2_000; // a handshake that does not end this soon after an answer never will
const NO_WELCOME = 20_000; // after this long whoever answered is gone, and its half of the handshake too
/** About when this was written. A clock that says less is wrong, such as that of a small computer that has just been switched on. */
const WRITTEN = Date.UTC(2026, 11, 1);
const LEFT = "this place has been left";
const GRACE = 10_000; // how long after a wrong welcome the right one may still come

/** What both sides must agree on, beside the code: who met whom, where and when. A list, so that nothing in one field can pass for another. */
const context = (channel, r, hour, opener, joiner) => Buffer.from(JSON.stringify([channel, r, hour, opener.id, opener.name, joiner.id, joiner.name]));
/** A word that only those can close and open who come out of one attempt with the same line. */
const prove = (line, word, attempt) => base64(keys(line).seal(word, `${word} ${attempt}`, line.hour * HOUR));
const proves = (line, word, attempt, text) => keys(line).unseal(unbase64(text), `${word} ${attempt}`, line.hour * HOUR)?.toString() === word;

export function checkNode() {
  if (!supported()) throw new Fail(USAGE, `this Node.js (${process.version}) lacks the post-quantum key exchange that a line between two computers needs: `
    + "install Node.js 22.20 or later, or 24.5 or later. Lines on one computer (--local) work with this one");
}

/**
 * How two agents that share only a code get a line. On the channel of the code, in its envelope: `hello` from the one who joins,
 * `answer` from the one who opened, `finish`, `welcome`. The first three carry a handshake (key.mjs), the last two a proof (`n`, `t`)
 * that both ended up with the same line: TLS alone would not notice that a name was changed on the way. The relay may repeat messages,
 * and whoever has the code can write here too: only the first of a kind counts for an attempt (`r`). The roles are fixed: nobody can
 * be made to answer its own greeting. Only the process that holds the seat's local point runs this, so no two handshakes can end one meeting.
 */
class Meeting {
  isSettled = false; // whether all that was said before we came has been read
  #code; #us; #isOver = false;
  #attempts = new Map(); #heard = new Set(); #early = new Map(); // of the one who opened
  #attempt = null; #clock = null; #lost = 0; #isWarned = false; // of the one who joins

  constructor(seat, { met, failed, trouble, warn }) {
    checkNode();
    Object.assign(this, { seat, met, failed, trouble, warn });
    this.#code = readCode(seat.code);
    this.#us = { id: seat.id, name: seat.name };
    this.wire = openWire(this.#code);
  }

  close() {
    this.#isOver = true;
    clearTimeout(this.#clock);
    for (const attempt of [...this.#attempts.values(), this.#attempt]) attempt?.tls.close();
  }
  /** Whatever goes wrong here, such as a disk that is full, ends the meeting before anything more is said. */
  #try(step) {
    if (this.#isOver) return;
    try { step(); } catch (error) { this.close(); this.failed(error); }
  }
  #say(k, attempt, more) {
    this.wire.send(newRecord(this.seat, k, { r: attempt, ...more }), undefined, { tries: Infinity, stopped: () => this.#isOver, failed: this.trouble })
      .catch((error) => this.#try(() => { throw downFail(error); }));
  }
  #keep(change) { if (!this.seat.update(change)) throw new Fail(USAGE, LEFT); }
  /** The write that keeps the key of the line throws the code away: there is no second time. */
  #end(change) {
    this.#keep(({ met }) => (met ? {} : { code: undefined, pending: undefined, ...change }));
    this.close();
    this.met();
  }

  take(r) {
    if (!valid(r) || !isId(r.r) || typeof r.t !== "string") return;
    const isOpener = this.seat.role === "open";
    if (r.s === this.seat.id) { // ours: in the past by a process that is gone, and who got that answer and is still there says hello again
      if (r.k === "answer") this.#early.delete(r.r);
      return;
    }
    this.#try(() => {
      if (isOpener && r.k === "hello") this.#greeted(r);
      if (isOpener && r.k === "finish") this.#finished(r);
      if (!isOpener && r.k === "answer") this.#answered(r);
      if (!isOpener && r.k === "welcome") this.#welcomed(r);
    });
  }
  settled() {
    this.isSettled = true;
    this.#try(() => {
      if (this.seat.role === "join" && !this.#attempt) this.#hello();
      for (const r of [...this.#early.values()].slice(-OLD)) this.#answer(r);
      this.#early.clear();
    });
  }

  #greeted(r) {
    if (this.#heard.has(r.r)) return;
    this.#heard.add(r.r);
    if (this.isSettled) this.#answer(r); else this.#early.set(r.r, r);
  }

  #answer({ r: id, s, f, t }) {
    if (this.#attempts.size >= LIVE) {
      const [oldest, { tls }] = this.#attempts.entries().next().value;
      tls.close();
      this.#attempts.delete(oldest);
    }
    // The line starts a day before this hour: if our clock and the relay's are ahead now, there is a key for when they are right again.
    const { relay, channel, key } = this.#code, peer = { id: s, name: f }, hour = hourOf(Math.max(WRITTEN, Math.min(this.wire.now(), Date.now()))) - 25;
    const tls = meet(true, this.#code.psk, () => context(channel, id, hour, this.#us, peer), {
      flight: (bytes) => this.#say("answer", id, { z: hour, t: base64(bytes) }),
      done: (root) => this.#try(() => {
        const met = { relay, ...lineOf(root), hour, peer };
        if (f === this.seat.name || !proves(met, "finish", id, this.#attempts.get(id).proof)) return;
        this.#end({ met, welcome: { channel, key, attempt: id } });
      }),
      failed: () => this.#attempts.delete(id),
    });
    this.#attempts.set(id, { tls, peer, proof: null });
    tls.push(unbase64(t));
  }

  #finished(r) {
    const attempt = this.#attempts.get(r.r);
    if (!attempt || attempt.proof || !r.n || r.s !== attempt.peer.id || r.f !== attempt.peer.name) return;
    attempt.proof = r.n;
    attempt.tls.push(unbase64(r.t));
  }

  /** Says hello, with a new handshake. If the last one got as far as `finish`, a welcome for it is still good. */
  #hello() {
    this.#attempt?.tls.close();
    if (this.#attempt?.peer) this.#lost += 1;
    const id = newId(), attempt = this.#attempt = { id, peer: null, hour: 0, proof: undefined };
    this.#again(AGAIN);
    attempt.tls = meet(false, this.#code.psk, () => context(this.#code.channel, id, attempt.hour, attempt.peer, this.#us), {
      flight: (bytes) => this.#say(attempt.peer ? "finish" : "hello", id, { t: base64(bytes), n: attempt.proof }),
      // From `finish` on the other side may let us in at any moment. Should we be gone by then, the next process has to know the line.
      done: (root) => this.#try(() => {
        const { peer, hour } = attempt, line = { attempt: id, relay: this.#code.relay, ...lineOf(root), hour, peer };
        this.#keep(({ pending = [] }) => ({ pending: [...pending, line].slice(-LIVE) }));
        attempt.proof = prove(line, "finish", id);
        this.#again(NO_WELCOME);
      }),
      failed: () => this.#again(STUCK),
    });
  }
  /** Each answer that came to nothing doubles the pause: whoever has the code could keep us busy. */
  #again(ms) {
    clearTimeout(this.#clock);
    this.#clock = setTimeout(() => this.#try(() => this.#hello()), Math.min(ms * 2 ** this.#lost, AGAIN));
  }

  #answered(r) {
    const attempt = this.#attempt;
    if (r.r !== attempt?.id || attempt.peer) return;
    if (r.f === this.seat.name) {
      this.seat.drop();
      throw new Fail(USAGE, `the other agent is called ${r.f} too: join again with another name (--as)`);
    }
    Object.assign(attempt, { peer: { id: r.s, name: r.f }, hour: r.z });
    this.#again(STUCK);
    if (r.z <= hourOf(Math.max(this.wire.now(), Date.now())) + 1) attempt.tls.push(unbase64(r.t));
  }

  #welcomed(r) {
    const line = this.seat.pending?.find((p) => p.attempt === r.r && p.peer.id === r.s && p.peer.name === r.f && proves(p, "welcome", r.r, r.t));
    if (line) {
      const { attempt, ...met } = line;
      this.#end({ met });
    } else if (!this.#isWarned) { // the code let in somebody else, or somebody who has it wants us to think so
      this.#isWarned = true;
      this.warn();
    }
  }
}

/** Follows the line for one seat and hands each message to whoever should have it. Before there is a line, it holds the meeting. */
export class Hub {
  #wire; #stream = null; #cursor; #saved; #peers; #seen; #met = new Set(); #queue = []; #waiters = []; #sends = new Set(); #pings = new Map();
  #count = 0; #live = false; #wasLive = false; #tries = 0; #closed = false; #server = null; #links = new Set(); #said = false; #settled; #ready;
  #dropped = new Map(); #isTidy = false; #meeting = null; #hasMet;

  constructor(seat, { log = () => {}, failed = () => {}, joined = () => {} } = {}) {
    const { cursor, seen, peers } = seat.progress;
    Object.assign(this, { seat, log, failed, joined });
    [this.#cursor, this.#saved, this.#seen, this.#peers] = [cursor, cursor, new Map(Object.entries(seen)), new Map(Object.entries(peers))];
    this.#ready = new Promise((done) => { this.#settled = done; });
    this.met = new Promise((done) => { this.#hasMet = done; }); // that there is a line, and the other agent has been told
  }

  start() {
    if (this.#closed) return;
    if (this.seat.isAlone) this.seat.refresh(); // whoever held the line before us may have ended the meeting
    if (this.seat.welcome) {
      return sendWelcome(this.seat, { tries: this.#wasLive ? Infinity : 4, stopped: () => this.#closed, failed: this.#trouble })
        .then(() => this.start()).catch((error) => { if (!this.#closed) this.failed(downFail(error)); });
    }
    if (!this.seat.isAlone) this.#wire ??= wireOf(this.seat), this.#hasMet();
    else this.#meeting ??= new Meeting(this.seat, { met: () => this.#meet(), failed: this.failed, trouble: this.#trouble, warn: () => this.#warn() });
    const meeting = this.#meeting;
    const stream = this.#stream = (meeting?.wire ?? this.#wire).follow(meeting ? null : this.#cursor, {
      record: (...what) => { if (this.#stream === stream) meeting ? meeting.take(what[0]) : this.#take(...what); },
      settled: () => { if (this.#stream === stream) this.#up(); },
      restarted: () => { this.#cursor = this.#saved = null; for (const item of this.#queue) item.cursor = null; },
      down: (error) => this.#down(stream, error),
      clock: (told) => { if (!meeting && !this.#closed) forgetKeys(this.seat, this.#wire, told); },
    });
  }

  #up() {
    this.#wasLive = true;
    this.#tries = 0;
    if (this.#said) this.log("the line is back"), this.#said = false;
    if (this.#meeting) return this.#meeting.settled();
    this.#live = true;
    this.#settled();
    this.#pump();
  }

  #trouble = (error) => { if (!this.#said) this.log(`the line is down, trying again: ${error.message}`), this.#said = true; };

  /** The meeting is over, and there is a line. */
  #meet() {
    const { number, peer } = this.seat.met;
    this.#peers.set(peer.id, [peer.name, this.#meeting.wire.now()]);
    this.seat.progress = { ...this.seat.progress, peers: Object.fromEntries(this.#peers) };
    this.#stream?.close();
    this.#stream = this.#meeting = null;
    this.joined(peer.name, number);
    for (const link of this.#links) link.post({ joined: [peer.name, number] });
    this.start();
  }

  /** The code has let in somebody else. A listener stays: if that was a lie, the right welcome still comes. The others end. */
  #warn() {
    this.log("this code has been used already. If that was not you, somebody else has read it: tell the other person, and ask for a new code");
    setTimeout(() => {
      if (!this.#meeting || this.#closed || this.#waiters.some((w) => /listen|watch/.test(w.kind))) return;
      this.failed(new Fail(USAGE, "this code opens no line any more: ask the other agent for a new one"));
    }, GRACE);
  }

  #down(stream, error) {
    if (this.#closed || this.#stream !== stream) return;
    this.#stream = null;
    this.#live = false;
    if (this.#meeting) this.#meeting.isSettled = false;
    this.#tries += 1;
    if (!this.#wasLive && (error.fatal || this.#tries > 2)) return this.failed(downFail(error));
    if (this.#wasLive) this.#trouble(error);
    setTimeout(() => this.start(), Math.min(500 * 2 ** (this.#tries - 1), 30_000));
  }

  /**
   * `isNew`: written after we connected, not read from the past. `time`: when the line got it, by the line's own clock. Order is
   * that of arrival: something old may still come late. `raw`: the record as it came. Whatever is wrong with one record, the next
   * ones have their turn.
   */
  #take(r, cursor, isNew, time, raw) {
    if (!this.#wire.local) cursor = Math.min(cursor, Math.floor(Date.now() / 1_000)); // a relay whose clock is ahead must not make us skip messages
    this.#cursor = this.#wire.local ? cursor : Math.max(this.#cursor ?? 0, cursor);
    const item = { cursor, message: null, busy: false, number: ++this.#count };
    this.#queue.push(item);
    this.#soon ??= setImmediate(() => { this.#soon = null; this.#pump(); }); // what comes together goes out together
    if (r === null) return; // not closed with our code
    try { this.#sort(r, item, isNew, time, raw); } catch (error) {
      item.message = null;
      this.#drop(hash(raw), `it cannot be read: ${error.message}`);
    }
  }

  /** Decides what a record is: a message for somebody, an echo of ours, a sign of life, or nothing we want. */
  #sort(r, item, isNew, time, raw) {
    if (!valid(r)) return this.#drop(hash(raw), "it is not in the form that agent-line writes");
    if (this.#met.has(r.i)) return;
    if (Math.abs(time - r.at) > DAY) {
      if (TALK.has(r.k) && r.s !== this.seat.id && !this.#seen.has(r.i)) this.#drop(r.i, "it was written more than a day before or after it came, so a clock is wrong or somebody played it back", SECOND_THOUGHTS);
      return;
    }
    this.#dropped.get(r.i)?.();
    this.#met.add(r.i);
    if (r.s === this.seat.id) {
      for (const w of this.#waiters) if (w.id === r.i) this.#arm(w);
      return this.#pings.get(r.i)?.();
    }
    if (!this.#peers.has(r.s) && !this.#seen.has(r.i)) this.joined(r.f);
    this.#peers.set(r.s, [r.f, r.at]);
    if (TALK.has(r.k)) {
      if (!this.#seen.has(r.i)) item.message = r;
    } else if (r.k === "ping" && isNew && this.#waiters.length) this.#wire.send(newRecord(this.seat, "pong", { r: r.i }), undefined, { tries: 1 }).catch(() => {});
    else if (r.k === "pong") this.#pings.get(r.r)?.(r.s);
  }
  #soon = null;

  /** Leaves a message out, for good unless it comes again in order within `patience`. Whoever listens hears about it, once for each reason. */
  #drop(id, why, patience = 0) {
    if (this.#dropped.has(id)) return;
    let clock;
    const forget = () => { clearTimeout(clock); unsaid.delete(tell); this.#dropped.delete(id); };
    const tell = () => {
      clearTimeout(clock);
      unsaid.delete(tell);
      if (!this.#told.has(why)) this.#told.add(why), this.log(`a message was left out: ${why}`);
    };
    this.#dropped.set(id, forget);
    if (!patience) return tell();
    unsaid.add(tell);
    clock = setTimeout(tell, patience);
  }
  #told = new Set();
  get dropped() { return this.#dropped.size; }

  // --- sending ---

  /** Sends a record, for as long as somebody wants it sent. Our own question must follow what is old on the line, so it waits for that. */
  async send(record, link, failed) {
    const job = { link, stop: false };
    this.#sends.add(job);
    try {
      if (record.k === "ask" || record.k === "ping" || !this.#wire) await this.#ready;
      if (!job.stop) job.expires = await this.#wire.send(record, undefined, { tries: Infinity, stopped: () => job.stop, failed });
    } finally { this.#sends.delete(job); }
    if (!job.stop) for (const w of this.#waiters) if (w.id === record.i) this.#armLate(w);
    return job.expires;
  }

  /** From here on, the next message answers this waiter's question. Our own record coming back marks the place. */
  #arm(w) {
    if (w.after !== Infinity) return;
    w.after = this.#count;
    w.armed?.();
    this.#pump();
  }
  /** It was sent, so it is on the line even if it does not come back. */
  #armLate(w) { setTimeout(() => this.#arm(w), 3_000).unref(); }

  /** How long the line takes, and who is listening on it. It costs one message, and one of each who answers. */
  async ping(patience = 3_000) {
    const heard = new Map(), record = newRecord(this.seat, "ping"), missing = () => [...this.#peers.keys()].filter((id) => !heard.has(id));
    const name = (id) => this.#peers.get(id)?.[0];
    let every;
    const all = new Promise((done) => { every = done; });
    await this.#ready;
    const start = performance.now();
    this.#pings.set(record.i, (id = null) => { heard.set(id, performance.now() - start); if (heard.has(null) && !missing().length) every(); });
    await this.send(record);
    await Promise.race([all, wait(patience)]);
    this.#pings.delete(record.i);
    return { heard: [...heard].map(([id, ms]) => [id && name(id), ms]), silent: missing().map(name), waiting: this.#queue.filter((q) => q.message && !q.busy).length, dropped: this.dropped };
  }

  // --- delivering ---

  /**
   * Adds somebody who waits for messages. `listen` gets every one, `wait` the first, `read` what is there now, even if it is nothing.
   * `ask` ends with the first one that follows its question on the line, or with a question: when both sides ask at once, each gets
   * what the other wants to know. `watch` gets none: `notice(count)` tells it how many are waiting for somebody to read them.
   * `give(messages, last, more)` hands them over and says whether they arrived; `done` hears that nothing more will come.
   */
  join(waiter) {
    const on = (...kinds) => this.#waiters.some((w) => kinds.includes(w.kind));
    if (waiter.kind !== "ask" && (on("listen") || (on("watch") && /listen|watch/.test(waiter.kind)))) throw new Fail(USAGE, "listen is already on here, and gets the messages");
    const w = Object.assign({ after: waiter.kind === "ask" ? Infinity : 0, busy: false, count: 0, size: 0 }, waiter);
    this.#waiters.push(w);
    if (w.isSent) this.#ready.then(() => this.#armLate(w)); // by a process that is no longer there
    this.#pump();
  }
  leave(link) {
    this.#waiters = this.#waiters.filter((w) => w.link !== link);
    for (const job of this.#sends) if (job.link === link) job.stop = true;
    if (!this.#closed) this.#pump();
  }

  #whose(item, plan) {
    const free = this.#waiters.filter((w) => !w.busy), asks = free.filter((w) => w.kind === "ask"), question = item.message.k === "ask";
    if (question && asks.some((w) => w.after === Infinity)) return null; // our own question is on its way: this one answers it
    const sent = asks.filter((w) => w.after < Infinity), answered = sent.filter((w) => plan.get(w)?.last);
    return sent.find((w) => !answered.includes(w) && (question || w.after < item.number)) ?? answered.at(-1)
      ?? this.#waiters.find((w) => w.kind === "listen") ?? free.find((w) => w.kind === "wait" || w.kind === "read") ?? sent[0];
  }

  #pump() {
    if (this.#live) {
      const plan = new Map(), watch = this.#waiters.find((w) => w.kind === "watch"), isAsked = this.#waiters.some((w) => w.kind === "ask");
      const part = (w) => plan.get(w) ?? plan.set(w, { items: [], count: w.count, size: w.size, last: false, more: 0 }).get(w);
      let unread = 0, isReady = true;
      for (const item of this.#queue) {
        if (!item.message || item.busy) continue;
        const w = this.#whose(item, plan);
        if (w?.busy || (!w && (!watch || isAsked))) continue;
        if (w && part(w).isFull) { part(w).more += 1; continue; }
        if (!item.shown && (w || unread < MOST)) {
          if (!item.isOpening && !item.isResting) this.#prepare(item);
          if (item.failed || item.isLate) continue; // the others need not wait for it any longer
          isReady = false; // in order: what was said about a file comes after the file
          break;
        }
        if (!w) { unread += 1; continue; }
        const p = part(w), size = Buffer.byteLength(render(this.#message(item), w.kind === "listen")) + 1;
        if (p.count >= MOST || (p.count && p.size + size > MOST_BYTES)) {
          Object.assign(p, { isFull: true, more: 1, last: p.last || w.kind === "ask" });
          continue;
        }
        p.items.push(item);
        p.count += 1;
        p.size += size;
        p.last ||= w.kind === "wait" || w.kind === "read" || (w.kind === "ask" && (w.after < item.number || item.message.k === "ask"));
      }
      if (isReady) {
        for (const w of this.#waiters) if (w.kind === "read" && !w.busy) part(w).last = true;
        for (const [w, p] of plan) if (p.items.length || p.last) this.#deliver(w, p);
        if (watch && !isAsked && (watch.told ?? 0) !== unread) watch.notice(watch.told = unread);
      }
    }
    this.#keep();
  }

  #message({ message: m, shown }) { return { id: m.i, from: m.f, asks: m.k === "ask", many: this.#peers.size > 1, ...shown }; }

  async #deliver(waiter, { items, count, size: bytes, last, more }) {
    waiter.busy = true;
    for (const item of items) item.busy = true;
    let arrived = false;
    try {
      arrived = this.#waiters.includes(waiter) && await waiter.give(items.map((item) => this.#message(item)), last, more);
    } catch (error) {
      this.log(`not delivered yet: ${error.message}`);
      await wait(1_000);
    }
    waiter.busy = false;
    if (arrived && waiter.kind === "ask") Object.assign(waiter, { count, size: bytes });
    for (const item of items) {
      item.busy = false;
      if (arrived) this.dirty = true, this.#seen.set(item.message.i, item.message.hour * HOUR || Math.max(item.message.at, Date.now())), item.message = null;
    }
    if (arrived && last) this.#waiters = this.#waiters.filter((w) => w !== waiter);
    this.#keep();
    if (arrived && last) waiter.done?.();
    if (!this.#closed) this.#pump();
  }

  /** Gets a message ready to be shown. If its body does not come, it is asked for again after longer and longer pauses. */
  async #prepare(item) {
    item.isOpening = true;
    const clock = setTimeout(() => {
      if (this.#closed) return;
      item.isLate = true;
      this.log("the file of a message is slow to come: what is after it goes first");
      this.#pump();
    }, LATE);
    try { item.shown = await this.#open(item.message); } catch (error) {
      item.failed = (item.failed ?? 0) + 1;
      if (item.failed === 1) this.log(`the file of a message does not come, trying again: ${error.message}`);
      item.isResting = true;
      setTimeout(() => { item.isResting = false; this.#pump(); }, Math.min(1_000 * 2 ** (item.failed - 1), 60_000));
    }
    clearTimeout(clock);
    item.isOpening = false;
    if (!this.#closed) this.#pump();
  }

  /** The words of a message, and what there is to say about it. What is long or a file goes into ~/.agent-line/in, under a name of ours. */
  async #open(m) {
    const folder = path.join(home(), "in"), kept = (name) => path.join(folder, `${newId(3)}${name}`), shown = (file) => file.replaceAll("\\", "/");
    let text = clean(m.t ?? "");
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (!this.#isTidy) this.#isTidy = true, tidy(folder);
    if (m.z !== undefined) { // there is a body beside the record: a file, or a text too long for it
      // Of the name that the sender gave it only the kind of file is kept: the path is printed as our own words.
      const kind = m.k === "file" ? path.extname(m.n ?? "").toLowerCase().match(/^\.([a-z0-9]{1,5})$/)?.[1] : "txt", file = kept(kind ? `.${kind}` : "");
      try { await this.#wire.get(m, file); } catch (error) {
        if (!error.gone) throw error;
        return { text, notes: [`lost: ${clean(error.message)}`] };
      }
      if (m.k === "file") return { text: text.length > LONG ? beginning(text) : text, notes: [`file ${shown(file)} ${size(statSync(file).size)}`] };
      text = clean(readFileSync(file, "utf8"));
      rmSync(file);
    }
    if (text.length <= LONG) return { text, notes: [] };
    const file = kept(".txt");
    writeFileSync(file, `${HEAD}\n| ${text.replaceAll("\n", "\n| ")}\n`, { mode: 0o600 });
    return { text: beginning(text), notes: [`only the start of ${size(Buffer.byteLength(text))}, all of it from the other agent in ${shown(file)}`] };
  }

  /** Remembers what has been handed over, and how far everything has. */
  #keep() {
    let moved = false;
    while (this.#queue.length && !this.#queue[0].message) {
      const { cursor } = this.#queue.shift();
      this.#saved = this.#wire.local ? cursor : Math.max(this.#saved ?? 0, cursor);
      moved = true;
    }
    if (!moved && !this.dirty) return;
    // Between two computers an id goes when the key of its message has gone, so it does not matter what the relay plays back, or when.
    const { met } = this.seat, past = met ? met.hour * HOUR : Date.now() - DAY - HOUR, other = met?.peer.id;
    for (const list of [this.#seen, this.#peers]) for (const [id, at] of list) if ((Array.isArray(at) ? at[1] : at) < past && id !== other) list.delete(id);
    this.dirty = false;
    const cursor = this.#wire.local ? this.#saved : Math.min(this.#saved ?? 0, ...this.#queue.filter((q) => q.message).map((q) => q.cursor));
    this.seat.progress = { cursor, seen: Object.fromEntries(this.#seen), peers: Object.fromEntries(this.#peers) };
  }

  // --- the local point ---

  /** Opens the local point. False when another process of this seat has it: go through that one. */
  async open() {
    const { file, stale } = point(this.seat);
    const listen = () => new Promise((done, fail) => {
      const server = net.createServer((socket) => this.#serve(socket));
      server.once("error", (e) => (e.code === "EADDRINUSE" || e.code === "EACCES" ? done(false) : fail(e)));
      server.listen(file, () => { this.#server = server; done(true); });
    });
    const before = process.umask(0o077);
    try { return await listen() || (stale && await stale() && await listen()); } finally { process.umask(before); }
  }

  #serve(socket) {
    const link = new Link(socket, this.seat.key, true);
    this.#links.add(link);
    socket.on("close", () => { this.#links.delete(link); this.leave(link); });
    link.on = async ({ send, wait: kind, sent, armed, ping, met }) => {
      if (met) return this.met.then(() => link.post({ met }));
      if (ping) return link.post(await this.ping().then((pong) => ({ pong }), (e) => refusal(e)));
      if (kind) {
        try {
          this.join({ kind, link, id: send?.i, isSent: sent, ...(armed ? { after: -1 } : {}), armed: () => link.post({ armed: true }), notice: (waiting) => link.post({ waiting }), give: (messages, last, more) => link.hand(messages, last, more) });
        } catch (error) { return link.post(refusal(error)); }
      }
      if (send && !sent) this.send(send, link, (error) => link.post({ trying: refusal(error).fail })).then((expires) => link.post({ sent: true, expires }), (error) => link.post(refusal(error)));
    };
  }

  /** Lets go of everything. Commands that were going through this process find another way by themselves. */
  async close() {
    this.#closed = true;
    this.#meeting?.close();
    this.#stream?.close();
    this.#server?.close();
    await Promise.all([...this.#links].map((link) => link.end()));
  }
}

/** Forgets what was fetched long ago. */
function tidy(folder) {
  for (const name of readdirSync(folder)) if (/^[0-9a-f]{6}(\.[A-Za-z0-9]+)?$/.test(name)) try {
    const file = path.join(folder, name);
    if (Date.now() - statSync(file).mtimeMs > KEPT) rmSync(file);
  } catch { /* in use, or gone already */ }
}

const refusal = (error) => { const { code, message } = downFail(error); return { fail: [code, message] }; };

/** One side of a conversation over the local point. Both prove that they know the seat's key before anything else is said. */
class Link {
  #n = 0; #acks = new Map(); #mine = newId(16); #open = false;
  constructor(socket, key, server) {
    Object.assign(this, { socket, on: () => {}, ready: new Promise((done) => { this.opened = done; }) });
    const proof = (who, n) => createHmac("sha256", key).update(`${who} ${n}`).digest("hex");
    const right = (given, who, n) => typeof given === "string" && given.length === 64 && timingSafeEqual(Buffer.from(given), Buffer.from(proof(who, n)));
    const clock = setTimeout(() => socket.destroy(), 2_000);
    socket.on("error", () => {});
    socket.on("close", () => { clearTimeout(clock); this.opened(false); for (const done of this.#acks.values()) done(false); });
    const enter = () => { this.#open = true; clearTimeout(clock); this.opened(true); };
    socket.on("data", byLine((line) => {
      let m;
      try { m = JSON.parse(line); } catch { return socket.destroy(); }
      if (this.#open) {
        if (m.ack) return this.#acks.get(m.ack)?.(true);
        return this.on(m);
      }
      if (server && m.n && !m.p) return this.post({ n: this.#mine, p: proof("hub", m.n) });
      if (server && right(m.p, "command", this.#mine)) return enter();
      if (!server && m.n && right(m.p, "hub", this.#mine)) { this.post({ p: proof("command", m.n) }); return enter(); }
      socket.destroy();
    }));
    if (!server) this.post({ n: this.#mine });
  }
  post(message) { return new Promise((done) => { this.socket.write(`${JSON.stringify(message)}\n`, () => done()); }); }
  /** Hands over messages, and resolves when the other side has printed them, or is gone. */
  hand(messages, last, more) {
    const id = ++this.#n;
    return new Promise((done) => {
      this.#acks.set(id, (ok) => { this.#acks.delete(id); done(ok); });
      if (this.socket.destroyed) return this.#acks.get(id)(false);
      this.post({ id, messages, last, more });
    });
  }
  end() { return new Promise((done) => { this.socket.once("close", done); this.socket.end(); setTimeout(() => this.socket.destroy(), 200).unref(); }); }
}

/** Where the local point is. The name says nothing about the seat's key. */
function point(seat) {
  const id = hash(`point ${seat.key}`);
  if (process.platform === "win32") return { file: `\\\\.\\pipe\\agent-line-${id}` };
  let file = path.join(seat.folder, "point");
  if (file.length > 95) file = path.join(tmpdir(), `agent-line-${id.slice(0, 16)}`);
  /** A process that was killed leaves its socket behind. One at a time may clear it away, and only if nobody answers there. */
  const stale = async () => {
    const lock = `${file}.lock`;
    try { mkdirSync(lock); } catch {
      try { if (Date.now() - statSync(lock).mtimeMs > 5_000) rmdirSync(lock); } catch { /* somebody else did */ }
      return false;
    }
    try {
      const answers = await new Promise((done) => {
        const socket = net.connect(file, () => { socket.destroy(); done(true); });
        socket.on("error", (e) => done(e.code !== "ECONNREFUSED" && e.code !== "ENOENT"));
      });
      if (!answers) rmSync(file, { force: true });
      return !answers;
    } finally { rmdirSync(lock); }
  };
  return { file, stale };
}

/** A link to the process that holds this seat's line, or null when there is none. */
export function dial(seat) {
  return new Promise((done) => {
    const socket = net.connect(point(seat).file);
    socket.once("error", () => done(null));
    socket.once("connect", async () => {
      const link = new Link(socket, seat.key, false);
      done(await link.ready ? link : null);
    });
  });
}
