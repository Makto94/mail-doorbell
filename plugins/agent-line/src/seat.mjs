// A seat is one agent's place on one line: its name, what opens the line, how far it has read. Everything lives in ~/.agent-line.
//
// On one computer that is a `code`. Between two the seat also has a `role`, "open" or "join", and the code is good for one meeting. The
// write that ends it puts `met` in the code's place: relay, channel, key and its hour, number, `peer`. Before that, who joins keeps in
// `pending` the lines that may come of it; after it, who opened keeps in `welcome` what the other one has not been told yet.

import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/** Exit codes. */
export const USAGE = 2, NO_ANSWER = 3, LIMIT = 4, DOWN = 5;

/** An end with an exit code and a line for stderr. */
export class Fail extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** Names that would make a message look like it came from somebody else than an agent. */
const TAKEN = new Set(["user", "system", "assistant", "human", "claude"]);
export const isName = (name) => typeof name === "string" && NAME.test(name) && !TAKEN.has(name);
export const HOUR = 3_600_000;
export const home = () => path.resolve(process.env.AGENT_LINE_HOME || path.join(homedir(), ".agent-line"));
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
export const newId = (bytes = 6) => randomBytes(bytes).toString("hex");
export const hash = (data) => createHash("sha256").update(data).digest("hex").slice(0, 24);

export function checkName(what, name) {
  if (!isName(name)) throw new Fail(USAGE, TAKEN.has(name) ? `${what} cannot be ${name}` : `${what} takes 1 to 32 characters among a-z, 0-9 and -`);
  return name;
}

/** Written aside and renamed, so nobody reads half a file. Windows may refuse the rename for a moment, while a scanner looks. */
export function save(file, data) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const aside = `${file}.${process.pid}.new`;
  writeFileSync(aside, data, { mode: 0o600 });
  for (let tries = 0; ; tries += 1) {
    try { return renameSync(aside, file); } catch (error) {
      if (tries > 20 || !/EPERM|EACCES|EBUSY/.test(error.code)) throw error;
      pause(10);
    }
  }
}

const load = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };

export class Seat {
  constructor(data) { Object.assign(this, data); }
  get folder() { return path.join(home(), "seats", `${this.line}.${this.name}`); }
  /** Leaves this place. Under the lock: who was about to write finds nothing left to write to. */
  drop() {
    const all = { recursive: true, force: true, maxRetries: 5 };
    this.#alone(() => { for (const name of readdirSync(this.folder)) if (name !== "lock") rmSync(path.join(this.folder, name), all); });
    for (let tries = 0; tries < 20; tries += 1) try { return rmdirSync(this.folder); } catch { pause(10); } // unless somebody looks in, or joins again
  }
  /** Between two computers, and the other agent has not been met. */
  get isAlone() { return this.role !== undefined && !this.met; }

  /** Takes what is on the disk now, which another process may have written. False when this place has been left. */
  refresh() {
    const now = load(path.join(this.folder, "seat.json"));
    if (!now) return false;
    for (const field of Object.keys(this)) delete this[field];
    Object.assign(this, now);
    return true;
  }
  /**
   * The only way to write a seat. `change` gets it as it is on the disk now, and returns the fields that become others. Nobody else
   * writes meanwhile, so what has been thrown away, such as a code, never comes back. False when this place has been left, unless
   * `isNew` makes it.
   */
  update(change, isNew = false) {
    return this.#alone(() => {
      if (!this.refresh() && !isNew) return false;
      Object.assign(this, change(this));
      save(path.join(this.folder, "seat.json"), JSON.stringify(this));
      return true;
    }, isNew);
  }
  #alone(work, isNew) {
    const lock = path.join(this.folder, "lock");
    for (let tries = 0; ; tries += 1) {
      if (isNew) mkdirSync(this.folder, { recursive: true, mode: 0o700 });
      try { mkdirSync(lock); break; } catch (error) {
        if (error.code === "ENOENT" && !isNew) return false;
        if (tries > 2_000) throw error;
        if (tries === 1_000) try { rmdirSync(lock); } catch { /* left behind ten seconds ago, by a process that was killed; or gone by now */ }
        pause(10);
      }
    }
    try { return work(); } finally { try { rmdirSync(lock); } catch { /* gone with the place */ } }
  }

  /** How far this seat has read (`cursor`), when each message of the last day was written (by id), and who else is there (by id: name, last heard). */
  get progress() { return { cursor: null, seen: {}, peers: {}, ...load(path.join(this.folder, "read.json")) }; }
  set progress(value) { save(path.join(this.folder, "read.json"), JSON.stringify(value)); }

  #sent() {
    let text = "";
    try { text = readFileSync(path.join(this.folder, "sent"), "utf8"); } catch { /* nothing yet */ }
    const rows = text.split("\n").filter(Boolean).map((row) => row.split(" ")), back = new Set(rows.filter(([at]) => at === "back").map(([, id]) => id));
    const recent = rows.filter(([at, id]) => +at > Date.now() - HOUR && !back.has(id));
    if (text.length > 100_000) save(path.join(this.folder, "sent"), recent.map((row) => `${row.join(" ")}\n`).join(""));
    return recent.map(([, id]) => id);
  }

  /** The brake: two agents that answer each other could go on for ever. Counts the message, or refuses it. */
  spend(id) {
    if (!this.limit) return;
    const full = new Fail(LIMIT, `limit reached: ${this.limit} messages in an hour. Stop, and ask your user whether to go on.`);
    if (this.#sent().length >= this.limit) throw full;
    appendFileSync(path.join(this.folder, "sent"), `${Date.now()} ${id}\n`, { mode: 0o600 });
    if (this.#sent().indexOf(id) >= this.limit) throw full; // others were sending at the same moment
  }
  /** A message that never left does not count. */
  refund(id) { if (this.limit) appendFileSync(path.join(this.folder, "sent"), `back ${id}\n`); }
}

export function seats() {
  let names = [];
  try { names = readdirSync(path.join(home(), "seats")); } catch { /* none yet */ }
  return names.map((n) => load(path.join(home(), "seats", n, "seat.json"))).filter(Boolean).map((data) => new Seat(data));
}

/** The seat a command means: the one prepared for this folder, or for the nearest one above. Another folder's line has to be named. */
export function findSeat({ line, as }, cwd = process.cwd()) {
  if (line !== undefined) checkName("--line", line);
  if (as !== undefined) checkName("--as", as);
  const fit = seats().filter((s) => (!line || s.line === line) && (!as || s.name === as));
  if (!fit.length) throw new Fail(USAGE, "not on a line yet: agent-line open, or agent-line join <code>");
  let choice = line ? fit : [];
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const here = fit.filter((s) => s.dirs.includes(dir));
    if (here.length) { choice = here; break; }
    if (dir === path.dirname(dir)) break;
  }
  if (choice.length === 1) return choice[0];
  if (!choice.length) throw new Fail(USAGE, `no line in this folder: open or join one here, or add --line ${[...new Set(fit.map((s) => s.line))].join("|")}`);
  const names = new Set(choice.map((s) => s.name)), lines = new Set(choice.map((s) => s.line));
  const add = [names.size > 1 && `--as ${[...names].join("|")}`, lines.size > 1 && `--line ${[...lines].join("|")}`].filter(Boolean).join(" and ");
  throw new Fail(USAGE, `more than one place fits, add ${add}`);
}
