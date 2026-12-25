// A seat is one agent's place on one line: its name, the code of the line, how far it has read. Everything lives in ~/.agent-line.

import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

const load = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };

export class Seat {
  constructor(data) { Object.assign(this, data); }
  get folder() { return path.join(home(), "seats", `${this.line}.${this.name}`); }
  drop() { rmSync(this.folder, { recursive: true, force: true, maxRetries: 5 }); }
  store() { save(path.join(this.folder, "seat.json"), JSON.stringify(this)); }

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
