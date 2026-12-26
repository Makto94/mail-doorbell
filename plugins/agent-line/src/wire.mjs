// The line itself. Between two computers it is a channel of a public relay (ntfy), which carries bytes it cannot read. Between two
// shells of one computer it is a file that only grows.
//
// Both do the same: `follow` the line from a point on, `send` a record, with a file or a long text beside it, `get` that body back.

import { appendFileSync, chmodSync, closeSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, watch, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { hourOf } from "./key.mjs";
import { DOWN, Fail, hash, home, HOUR, newId, save } from "./seat.mjs";

/**
 * The line cannot be reached. `fatal`: trying again will not help. `gone`: that body will never come. `limit`: the relay has had
 * enough, for today or (`fatal` is false) for a moment.
 */
export class WireError extends Error {
  constructor(message, { fatal = false, gone = false, limit = false } = {}) {
    super(message);
    Object.assign(this, { fatal, gone, limit });
  }
}
const wait = (ms) => new Promise((done) => setTimeout(done, ms));

/** Reads a stream line by line, as bytes. `line` gets the text without its end, and the length with it. */
export function byLine(line) {
  let rest = Buffer.alloc(0);
  const feed = (d) => {
    rest = rest.length ? Buffer.concat([rest, d]) : d;
    for (let end; (end = rest.indexOf(10)) >= 0;) {
      const whole = rest.subarray(0, end + 1);
      rest = rest.subarray(end + 1);
      line(whole.subarray(0, end).toString("utf8"), whole.length);
    }
  };
  feed.drop = () => { rest = Buffer.alloc(0); };
  return feed;
}

export const openWire = (code) => (code.relay ? new RelayWire(code) : new LocalWire(code));

// --- between two computers ---

/** The relay makes longer messages into files, which live for less time. */
const MESSAGE = 4_096;
/** A record may not unfold into more than this. Longer texts go beside it, however well they fold. */
const RECORD_UNFOLDED = 1_000_000;
/** What this program writes in a record. Nothing else is kept: whoever has the code can add a million things that weigh little on the way and a lot in memory. */
const FIELDS = ["i", "s", "f", "k", "at", "t", "n", "z", "b", "r"];
const known = (r) => (r && typeof r === "object" ? Object.fromEntries(FIELDS.filter((f) => r[f] !== undefined).map((f) => [f, typeof r[f] === "object" ? null : r[f]])) : undefined);
/** A clock that is off by less than this does no harm. */
const OFF = 600_000;
/** The relay speaks every 45 s even when there is nothing to say. Longer silence means that the connection is dead. */
const SILENCE = Number(process.env.AGENT_LINE_SILENCE) || 100_000;
/**
 * A message can be read again only a second or two after the relay has accepted it. Who connects in that moment gets it neither
 * live nor from the past, so the past is read again after a while, and always from a little before the last thing we know.
 */
const AGAIN = [3_000, 15_000], MARGIN = 120;

/** How far this computer's clock is from the relay's. The age of a message is told by one clock for everybody: the relay's. */
let skew = null;
const clockFile = () => path.join(home(), "clock");
function offset() {
  if (skew === null) try { skew = Number(readFileSync(clockFile(), "utf8")) || 0; } catch { skew = 0; }
  return skew;
}
/** Looks at the clock of whoever answered. */
function learn(response) {
  const found = Date.parse(response.headers.date) - Date.now();
  if (!(Math.abs(found - offset()) > OFF)) return;
  skew = Math.round(found);
  save(clockFile(), String(skew));
}

/** About when this was written. A clock that says less is wrong, such as that of a small computer that has just been switched on. */
const WRITTEN = Date.UTC(2026, 11, 1);
/** The time by which messages are closed and lines start: this computer's, or the relay's if that is behind. No relay can move it ahead. */
export const clock = () => Math.max(WRITTEN, Date.now() + (Date.now() < WRITTEN ? offset() : Math.min(offset(), 0)));
/** How many hours this computer's clock is behind the relay's. One that is wrong by years counts for nothing, so it does no harm. */
export const behind = () => (Date.now() < WRITTEN ? 0 : offset() / HOUR);
const STALE = 6, EARLY = 2; // a message leaves only while its hour is this close: from so many hours ago, to so many from now

class RelayWire {
  #agent;
  now() { return Date.now() + offset(); }
  constructor(code) {
    Object.assign(this, { code, address: `${code.relay}/${code.channel}` });
    this.#agent = new (code.relay.startsWith("https:") ? https : http).Agent({ keepAlive: true });
  }

  #request(address, { method = "GET", headers = {}, body, agent = this.#agent, patience = 20_000 } = {}) {
    return new Promise((done, fail) => {
      const request = (address.startsWith("https:") ? https : http).request(address, { method, agent, headers: { ...headers, ...(body ? { "content-length": body.length } : {}) } });
      const clock = setTimeout(() => request.destroy(new Error("the relay does not answer")), patience);
      request.on("error", (e) => { clearTimeout(clock); fail(new WireError(e.message || e.code || "no connection")); });
      request.on("response", (response) => { clearTimeout(clock); learn(response); done(response); });
      request.end(body);
    });
  }

  async #read(response, most) {
    const parts = [];
    let length = 0;
    const clock = setTimeout(() => response.destroy(new Error("the relay stopped half way")), 120_000);
    try {
      for await (const part of response) {
        if ((length += part.length) > most) throw new WireError("bigger than it should be", { gone: true });
        parts.push(part);
      }
      return Buffer.concat(parts);
    } catch (error) { throw error instanceof WireError ? error : new WireError(error.message); } finally { clearTimeout(clock); }
  }

  /** What a refusal means, and after how long it is worth trying again. */
  async #refusal(response) {
    let said = {};
    try { said = JSON.parse(await this.#read(response, 100_000)); } catch { /* no reason given */ }
    const { statusCode: status } = response, reason = `the relay says: ${String(said.error ?? status).slice(0, 150).replace(/\s+/g, " ")}`;
    if (status === 429 && [42905, 42908].includes(said.code)) {
      let when = "within a day";
      try {
        const { stats } = JSON.parse(await this.#read(await this.#request(`${this.code.relay}/v1/account`), 100_000));
        if (stats.reset_at) when = `on ${new Date(stats.reset_at * 1_000).toISOString().slice(0, 16).replace("T", " at ")} UTC`;
      } catch { /* not every relay tells */ }
      return new WireError(`the relay's daily quota for this internet address is used up; it opens again ${when}. A relay of your own has no such limit: agent-line open --relay https://…`, { limit: true, fatal: true });
    }
    if (status === 413) return new WireError("too big for the relay", { fatal: true });
    const slow = status === 429 || status >= 500;
    return Object.assign(new WireError(reason, { fatal: !slow, limit: status === 429 }), { after: slow ? Math.min(Number(response.headers["retry-after"]) || 0, 30) * 1_000 : 0 });
  }

  /** Asks the time, and gives a record the hour of its key (`h`), once: an id is forgotten with that key, so a copy with a later one would be read again. */
  async #date(record, isTried, dated) {
    await this.#read(await this.#request(`${this.code.relay}/v1/account`), 100_000);
    const now = hourOf(clock()), { first } = this.code;
    if (record.h === undefined) await dated(record.h = Math.max(now, first));
    // If the relay is right, the other computer opens nothing older than 24 hours. One less here: the hour can turn on the way.
    const isStale = record.h < Math.max(now - STALE, first), isShut = !isStale && record.h < hourOf(this.now()) - 23;
    const isEarly = record.h > now + EARLY, utc = (hour) => `${new Date(hour * HOUR).toISOString().slice(0, 16).replace("T", " ")} UTC`;
    if (isStale || isShut || isEarly) {
      const what = isTried ? "no confirmation from the relay, and not sent again" : "nothing was sent", next = isEarly
        ? "Set the clock if it is wrong; if it is right, wait until then, or both leave and open a new line" : "Ask the other agent whether it came";
      if (isShut) throw new Fail(DOWN, `${what}: it is ${utc(Date.now() / HOUR)} by this computer's clock and ${utc(this.now() / HOUR)} by the relay's. If the relay is right, the other agent could not open this message: set the clock. If this computer is right, wait until the relay is too, or both leave and open a new line on another relay`);
      throw new Fail(DOWN, `${what}: the key of this message is for ${utc(record.h)}, and by this computer's clock or the relay's it is ${utc(now)}. ${next}`);
    }
  }

  /**
   * Sends one record as one message. Its id never changes, so a second try that turns out to be one too many is recognised.
   * Resolves to when the relay forgets the body, in seconds, if there is one. `failed` hears of each try that did not work,
   * `dated` of the hour of the record before it leaves: should we be gone, who sends it again has to use the same one.
   */
  async send(record, body, { tries = 4, stopped = () => false, failed = () => {}, dated = () => {} } = {}) {
    const write = () => JSON.stringify({ ...record, at: Math.round(this.now()) });
    const close = () => this.code.seal(write(), "message", record.h * HOUR).toString("base64url");
    for (let n = 1, isTried = record.h !== undefined, text, file; ; n += 1) {
      let error;
      try {
        if (this.code.forget) await this.#date(record, isTried, dated); // a line, not a meeting: its key grows old
        if (!text) { // closed once: every try sends the same bytes
          if (!body && (Buffer.byteLength(write()) > RECORD_UNFOLDED || close().length > MESSAGE)) { // too long, even compressed: it goes as a file
            const { t, ...rest } = record;
            [record, body] = [{ ...rest, z: Buffer.byteLength(t) }, Buffer.from(t)];
          }
          text = close();
          file = body && this.code.seal(body, record.i, record.h * HOUR);
        }
        const sealed = file ?? Buffer.from(text), headers = { Firebase: "no", ...(file ? { Filename: "f", Message: text } : {}) };
        isTried = true;
        const response = await this.#request(this.address, { method: "POST", headers, body: sealed, patience: 20_000 + sealed.length / 20 });
        if (response.statusCode === 200) {
          let answer = {};
          try { answer = JSON.parse(await this.#read(response, 100_000)); } catch { /* it has the message all the same */ }
          return answer.attachment?.expires;
        }
        error = await this.#refusal(response);
      } catch (e) { error = e; }
      if (!(error instanceof WireError) || error.fatal || n >= tries || stopped()) throw error;
      failed(error);
      await wait(error.after || Math.min(500 * 2 ** (n - 1), 30_000));
      if (stopped()) throw error;
    }
  }

  /**
   * Gives each event of an answer to `each`: the record, its time in seconds by the relay's clock, and the bytes it came in. The
   * record is null if it was not closed with our code, and undefined if it was but is not one.
   */
  #events(each, other = () => {}) {
    return byLine((line) => {
      let e;
      try { e = JSON.parse(line); } catch { return; }
      if (e?.event !== "message") return other(e);
      const raw = typeof e.message === "string" ? e.message : "";
      const sealed = Buffer.from(raw, "base64url"), plain = this.code.unseal(sealed, "message", [this.now(), Date.now(), e.time * 1_000], RECORD_UNFOLDED);
      let record = plain === null ? null : undefined;
      if (plain) try { record = known(JSON.parse(plain)); } catch { /* not a record */ }
      if (record) Object.assign(record, { url: typeof e.attachment?.url === "string" ? e.attachment.url : "", hour: sealed.readUInt32BE(0) });
      each(record, Number.isFinite(e.time) ? e.time : 0, raw);
    });
  }

  async #past(since, each) {
    const response = await this.#request(`${this.address}/json?poll=1&since=${since}`);
    if (response.statusCode !== 200) throw await this.#refusal(response);
    this.#events(each)(await this.#read(response, 50_000_000));
  }

  /** Every record that the relay still has. */
  async history() {
    const all = [];
    await this.#past("all", (record) => { if (record) all.push(record); });
    return all;
  }

  /** `clock` hears what time it is, each time that the relay says so. */
  follow(cursor, { record, settled, down, clock: told = () => {} }) {
    const since = cursor ? Math.max(cursor - MARGIN, 0) : "all", clocks = new Set();
    let over = false, request = null, silence, quiet, opened = 0;
    const later = (ms, what) => { const clock = setTimeout(() => { clocks.delete(clock); if (!over) what(); }, ms); clocks.add(clock); return clock; };
    const close = () => { over = true; request?.destroy(); clearTimeout(silence); for (const clock of clocks) clearTimeout(clock); };
    const end = (error) => { if (!over) { close(); down(error); } };
    const heard = () => { clearTimeout(silence); silence = setTimeout(() => end(new WireError("the relay went silent")), SILENCE); };
    // Nothing marks the end of what is old: a short pause does.
    const pause = () => { if (quiet !== null) { clearTimeout(quiet); quiet = later(60, () => { quiet = null; settled(); }); } };
    const each = (r, time, raw) => record(r, time, time >= opened - 2, time * 1_000, raw);
    const feed = this.#events((r, time, raw) => { each(r, time, raw); pause(); }, (e) => {
      if (Number.isFinite(e?.time)) told(e.time * 1_000);
      if (e?.event !== "open") return;
      opened = Number.isFinite(e.time) ? e.time : 0;
      pause();
      for (const ms of AGAIN) later(ms, () => this.#past(since, (r, time, raw) => { if (!over) each(r, time, raw); }).catch(() => {}));
    });
    this.#request(`${this.address}/json?since=${since}`, { agent: false }).then(async (response) => {
      if (over) return response.destroy();
      if (response.statusCode !== 200) return end(await this.#refusal(response));
      request = response;
      heard();
      response.on("data", (d) => { if (!over) heard(), feed(d); }).on("error", (e) => end(new WireError(e.message))).on("close", () => end(new WireError("the connection to the relay closed")));
    }).catch(end);
    return { close };
  }

  async get(record, target) {
    // Only what the relay keeps as a file: another address of it, like the stream of a channel, may never end.
    const files = `${new URL(this.code.relay).origin}/file/`;
    if (!record.url.startsWith(files) || !/^[A-Za-z0-9]+(\.[A-Za-z0-9]+)*$/.test(record.url.slice(files.length))) throw new WireError("no file came with it", { gone: true });
    const response = await this.#request(record.url);
    if ([404, 410].includes(response.statusCode)) throw new WireError("the relay keeps files for a few hours only", { gone: true });
    if (response.statusCode !== 200) throw await this.#refusal(response);
    const body = this.code.unseal(await this.#read(response, 50_000_000), record.i, [this.now(), Date.now(), record.at]);
    if (!body) throw new WireError("the file does not belong to this message", { gone: true });
    writeFileSync(target, body, { mode: 0o600 });
  }
}

// --- between two shells of one computer ---

/** A record must fit in one write, or two agents that write together could mix. */
const RECORD = 3_900;

class LocalWire {
  local = true;
  now() { return Date.now(); }
  constructor({ channel }) {
    this.dir = path.join(home(), "lines", channel);
    Object.assign(this, { log: path.join(this.dir, "log"), files: path.join(this.dir, "files") });
  }

  #prepare() {
    try {
      mkdirSync(this.files, { recursive: true, mode: 0o700 });
      closeSync(openSync(this.log, "a", 0o600));
    } catch (error) { throw new WireError(error.message, { fatal: true }); }
  }

  async send(record, body) {
    this.#prepare();
    let text = JSON.stringify(record);
    if (!body && Buffer.byteLength(text) > RECORD) {
      const { t, ...rest } = record;
      return this.send({ ...rest, z: Buffer.byteLength(t) }, Buffer.from(t));
    }
    if (body) { // written whole under a name of its own, and only then announced
      const b = newId(16), file = path.join(this.files, b);
      writeFileSync(`${file}.part`, body, { mode: 0o600 });
      renameSync(`${file}.part`, file);
      text = JSON.stringify({ ...record, b });
    }
    // Starts with a newline too: if a writer died half way through its line, ours still begins on its own.
    appendFileSync(this.log, `\n${text}\n`);
  }

  async history() {
    const all = [];
    this.#prepare();
    byLine((line) => { try { all.push(JSON.parse(line)); } catch { /* half a line */ } })(readFileSync(this.log));
    return all;
  }

  /** The cursor is the end of the last line that was read, with its length and a hash: read again, that line tells whether this is still the same file. */
  follow(cursor, { record, settled, restarted, down }) {
    let at = 0, read = 0, over = false, watcher = null, clock = null, proof = null, isSettled = false;
    const chunk = Buffer.alloc(65_536);
    const from = (point) => { proof = point ?? null; at = read = point ? point.end - point.n : 0; feed.drop(); };
    const close = () => { over = true; clearInterval(clock); watcher?.close(); };
    const feed = byLine((line, n) => {
      if (over) return;
      at += n;
      if (proof) {
        const same = proof.n === n && proof.h === hash(line);
        proof = null;
        if (same) return;
        from(null); // another file has taken its place: read it all, the ids tell what is old
        return restarted();
      }
      if (!line) return;
      let r = null;
      try { r = JSON.parse(line); } catch { /* not a record */ }
      record(r, { end: at, n, h: hash(line) }, isSettled, Date.now(), line);
    });
    const look = () => {
      if (over) return;
      try {
        const { size } = statSync(this.log, { throwIfNoEntry: false }) ?? { size: 0 };
        if (size < read) from(null), restarted();
        for (let more = true; more && !over;) {
          const file = openSync(this.log, "r"), start = read;
          let n;
          try { n = readSync(file, chunk, 0, chunk.length, read); } finally { closeSync(file); }
          read += n;
          if (n) feed(Buffer.from(chunk.subarray(0, n)));
          more = n > 0 || read < start;
        }
        if (!isSettled && !over) isSettled = true, settled();
      } catch (error) { close(); down(new WireError(error.message)); }
    };
    setImmediate(() => {
      if (over) return;
      try {
        this.#prepare();
        from(cursor);
        // Being told is quick, looking is certain: some folders never tell.
        try { watcher = watch(this.log, look); watcher.on("error", () => {}); } catch { /* looking is enough */ }
        clock = setInterval(look, 100);
        look();
      } catch (error) { close(); down(error); }
    });
    return { close };
  }

  async get(record, target) {
    if (!/^[0-9a-f]{32}$/.test(record.b)) throw new WireError("no file came with it", { gone: true });
    try { writeFileSync(target, readFileSync(path.join(this.files, record.b)), { mode: 0o600 }); } catch (error) { throw new WireError("the file is no longer there", { gone: error.code === "ENOENT" }); }
    chmodSync(target, 0o600);
  }
}
