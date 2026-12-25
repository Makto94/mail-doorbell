// Watches a mailbox and says which messages are new. It reads only ids, senders, dates and labels: never subjects or bodies.

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { ModelReached, Session } from "./session.mjs";

const REMEMBER = 2_000;

/** The real address of a sender. A display name can hold any text, another address included: only the part in <> counts. */
export function address(sender) {
  const text = String(sender ?? "").trim();
  const angle = text.match(/<([^<>]*)>\s*$/);
  return (angle ? angle[1] : text).trim().toLowerCase();
}

/** An address safe to print and to hand to a shell: a stranger chooses it, and it may legally hold spaces, quotes or `&`. */
export const plain = (from) => from.replace(/[^\p{L}\p{N}@.+_'-]/gu, "_").slice(0, 120);

/** The Gmail search for these senders: one search for all of them. */
export function searchFor(senders) {
  const from = senders.map((s) => `from:${s}`).join(" ");
  return `${senders.length > 1 ? `{${from}}` : from} newer_than:3d`;
}

/** The messages in an answer of `search_threads` that ring: not drafts, not yours, and from the right people if you named any. */
export function messagesIn(text, senders = []) {
  const { threads = [] } = JSON.parse(text || "{}");
  return threads
    .flatMap((t) => (t.messages ?? []).map((m) => ({ id: m.id, thread: t.id, from: address(m.sender), date: m.date, labels: m.labelIds ?? [] })))
    .filter((m) => !m.labels.includes("DRAFT") && (senders.length ? senders.includes(m.from) : !m.labels.includes("SENT")))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
}

/** Which messages have already rung. It survives restarts: what arrives while the doorbell is off rings at the next start. */
export class Memory {
  constructor(file) {
    this.file = file;
    this.seen = new Set();
    this.fresh = true;
    try { this.seen = new Set(JSON.parse(readFileSync(file, "utf8")).seen); this.fresh = false; } catch { /* first run */ }
  }
  add(messages) {
    for (const m of messages) this.seen.add(m.id);
    this.seen = new Set([...this.seen].slice(-REMEMBER));
    this.fresh = false;
    mkdirSync(path.dirname(this.file), { recursive: true });
    writeFileSync(`${this.file}.new`, JSON.stringify({ seen: [...this.seen] }));
    renameSync(`${this.file}.new`, this.file);
  }
}

export const defaultState = (query) =>
  path.join(homedir(), ".mail-doorbell", `${createHash("sha256").update(query).digest("hex").slice(0, 16)}.json`);

const wait = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * Yields the new messages, a group at a time. A message counts as seen only when the caller asks for the next group,
 * so one that could not be handled rings again at the next start.
 */
export async function* newMessages({ senders = [], query = searchFor(senders), every = 15_000, memory, existing = false, giveUp = 3_600_000, log = () => {}, ...session }) {
  let open = null, failures = 0, last = Date.now();
  try {
    for (;;) {
      try {
        open ??= new Session({ ...session, tool: "search_threads", input: { query, pageSize: 25, view: "THREAD_VIEW_METADATA_ONLY" } });
        const found = messagesIn(await open.ask(), senders).filter((m) => !memory.seen.has(m.id));
        if (failures) log("listening again");
        failures = 0;
        last = Date.now();
        if (memory.fresh && !existing) {
          memory.add(found); // the first run starts from here: what is already in the mailbox is not news
          log(`listening, ${found.length} earlier messages left alone`);
        } else if (found.length) {
          yield found;
          memory.add(found);
          last = Date.now();
        }
      } catch (error) {
        if (error instanceof ModelReached) throw error;
        failures += 1;
        log(error.message);
        if (error.closed || failures > 2) open?.close(), (open = null);
        if (Date.now() - last > giveUp) throw new Error(`no answer from the mailbox for ${Math.round(giveUp / 60_000)} minutes: ${error.message}`);
      }
      await wait(Math.min(every * 2 ** Math.min(failures, 5), Math.max(every, 300_000)));
    }
  } finally {
    open?.close();
  }
}
