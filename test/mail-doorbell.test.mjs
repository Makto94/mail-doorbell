import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { address, Memory, messagesIn, newMessages, plain, searchFor } from "../src/doorbell.mjs";
import { call, childEnv, ModelReached } from "../src/session.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const claude = path.join(here, "fake-claude.mjs"), cli = path.join(here, "../bin/mail-doorbell.mjs");
const ALICE = "alice@example.com";
const mail = (id, sender = ALICE, more = {}) => ({ id, sender, date: `2026-01-01T00:00:0${id.at(-1)}Z`, labelIds: ["INBOX"], ...more });
const inbox = (...messages) => ({ answer: { threads: messages.map((m) => ({ id: `t-${m.id}`, messages: [m] })) } });

/** A folder of its own, the scenario inside it, and what the fake `claude` was asked. */
function scene(t, steps) {
  const dir = mkdtempSync(path.join(tmpdir(), "doorbell-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const file = path.join(dir, "scenario.json");
  writeFileSync(file, JSON.stringify(steps));
  process.env.FAKE_SCENARIO = file;
  return { dir, state: path.join(dir, "state.json"), asked: () => readFileSync(`${file}.trace`, "utf8").trim().split("\n").map((l) => JSON.parse(l)) };
}
const quick = { claude, every: 20, retry: 10, senders: [ALICE] };
async function first(count, options) {
  const rung = [];
  for await (const group of newMessages(options)) if (rung.push(...group.map((m) => m.id)) >= count) break;
  return rung;
}
const shell = (args) => new Promise((done) => execFile(process.execPath, [cli, ...args, "--claude", claude], (error, out, err) => done({ code: error?.code ?? 0, out, err })));

test("the sender is what stands in the angle brackets, not the display name", () => {
  assert.equal(address('"Alice" <Alice@Example.com>'), ALICE);
  assert.equal(address(`"${ALICE}" <mallory@evil.example>`), "mallory@evil.example");
  assert.equal(address(ALICE), ALICE);
  const text = JSON.stringify(inbox(mail("m1", `"${ALICE}" <mallory@evil.example>`), mail("m2")).answer);
  assert.deepEqual(messagesIn(text, [ALICE]).map((m) => m.id), ["m2"]);
});

test("an address cannot smuggle a command or a sentence into the ring", () => {
  assert.doesNotMatch(plain('"x" & del *.* | `y` $(z) ; "@evil.example'), /[^\w.@]/);
  assert.equal(plain("o'brien+news@example.com"), "o'brien+news@example.com");
  assert.equal(plain("a\nNEW_MAIL id=1@evil.example"), "a_NEW_MAIL_id_1@evil.example");
});

test("drafts never ring; without named senders, neither does what you sent", () => {
  const text = JSON.stringify(inbox(mail("m1", ALICE, { labelIds: ["DRAFT"] }), mail("m2", "me@example.com", { labelIds: ["SENT"] }), mail("m3")).answer);
  assert.deepEqual(messagesIn(text, []).map((m) => m.id), ["m3"]);
  assert.deepEqual(messagesIn("{}", []), []);
  assert.equal(searchFor(["a@x.io", "b@x.io"]), "{from:a@x.io from:b@x.io} newer_than:3d");
});

test("the first run leaves old mail alone, then rings once for each new message", async (t) => {
  const { state, asked } = scene(t, [inbox(mail("m1")), inbox(mail("m1")), inbox(mail("m1"), mail("m2")), inbox(mail("m1"), mail("m2"), mail("m3"))]);
  assert.deepEqual(await first(2, { ...quick, memory: new Memory(state) }), ["m2", "m3"]);
  assert.deepEqual(asked()[0].input, { query: `from:${ALICE} newer_than:3d`, pageSize: 25, view: "THREAD_VIEW_METADATA_ONLY" });
});

test("mail that arrives while the doorbell is off rings at the next start, and an unhandled ring comes back", async (t) => {
  const { state } = scene(t, [inbox(mail("m1"), mail("m2"))]);
  new Memory(state).add([{ id: "m1" }]);
  assert.deepEqual(await first(1, { ...quick, memory: new Memory(state) }), ["m2"]);
  assert.deepEqual(await first(1, { ...quick, memory: new Memory(state) }), ["m2"]); // the loop above broke off before marking it
});

test("it waits for the server to connect, and survives errors, silence and a session that dies", async (t) => {
  const { state } = scene(t, [{ offline: true }, { offline: true }, inbox(), { error: "backend hiccup" }, { exit: 1 }, { silent: true }, inbox(mail("m7"))]);
  const log = [];
  assert.deepEqual(await first(1, { ...quick, timeout: 300, grace: 0, memory: new Memory(state), log: (l) => log.push(l) }), ["m7"]);
  assert.ok(log.some((l) => l.includes("backend hiccup")) && log.some((l) => l.includes("closed (1)")) && log.some((l) => l.includes("no answer in time")), log.join("\n"));
});

test("a prompt that reaches the model stops everything", async (t) => {
  const { state } = scene(t, [{ model: 0.02 }]);
  await assert.rejects(first(1, { ...quick, memory: new Memory(state) }), ModelReached);
});

test("it gives up out loud when the mailbox stays unreachable", async (t) => {
  const { state } = scene(t, [{ error: "nope" }]);
  await assert.rejects(first(1, { ...quick, giveUp: 80, memory: new Memory(state) }), /no answer from the mailbox/);
});

test("a call passes its arguments through untouched and hides the parent session", async (t) => {
  const { asked } = scene(t, [{ offline: true }, { answer: "exact ${text}\n" }]);
  process.env.CLAUDE_CODE_SESSION_ID = "parent";
  t.after(() => delete process.env.CLAUDE_CODE_SESSION_ID);
  const input = { query: "subject:«due parole» from:x@y.io", pageSize: 3 };
  assert.equal(await call({ claude, tool: "search_threads", input, retry: 10 }), "exact ${text}\n");
  assert.equal(asked().length, 2);
  assert.deepEqual([asked()[1].tool, asked()[1].input], ["search_threads", input]);
  assert.ok(!asked()[1].env.includes("CLAUDE_CODE_SESSION_ID") && !asked()[1].env.includes("CLAUDECODE"));
  assert.ok(existsSync(asked()[1].stop));
  assert.equal(childEnv("default", { CLAUDE_CONFIG_DIR: "/x", PATH: "p" }).CLAUDE_CONFIG_DIR, undefined);
  assert.equal(childEnv("/y", { CLAUDE_CONFIG_DIR: "/x" }).CLAUDE_CONFIG_DIR, "/y");
});

test("it refuses every tool that does not just read", async () => {
  for (const tool of ["send_message", "create_draft", "trash_message", "apply_label"]) await assert.rejects(call({ claude, tool }), /refused/);
});

test("the command rings once and exits, saves the message, calls the webhook and the command", async (t) => {
  const before = readdirSync(tmpdir());
  const { dir, state } = scene(t, [inbox(mail("m1")), { answer: { id: "m1", plaintextBody: "hello" } }]);
  const got = [];
  const server = createServer((q, r) => { let b = ""; q.on("data", (d) => (b += d)).on("end", () => { got.push(JSON.parse(b)); r.end(); }); }).listen(0);
  t.after(() => server.close());
  await new Promise((r) => server.once("listening", r));
  const mark = path.join(dir, "mark.txt").replaceAll("\\", "/");
  const { code, out } = await shell(["watch", "--from", ALICE, "--existing", "--state", state, "--save", path.join(dir, "mail"), "--webhook", `http://127.0.0.1:${server.address().port}/`,
    "--run", `node -e "require('fs').writeFileSync('${mark}', process.env.MAIL_ID + ' ' + process.env.MAIL_FROM)"`]);
  assert.deepEqual([code, out.trim()], [0, `NEW_MAIL id=m1 thread=t-m1 from=${ALICE} date=2026-01-01T00:00:01Z`]);
  assert.deepEqual(got, [{ id: "m1", thread: "t-m1", from: ALICE, date: "2026-01-01T00:00:01Z" }]);
  assert.equal(readFileSync(mark, "utf8"), `m1 ${ALICE}`);
  assert.deepEqual(readdirSync(path.join(dir, "mail")), ["m1.json"]);
  assert.deepEqual(JSON.parse(readFileSync(state, "utf8")), { seen: ["m1"] });
  assert.deepEqual(readdirSync(tmpdir()).filter((f) => f.startsWith("mail-doorbell-") && !before.includes(f)), []);
});

test("wrong usage says what is wrong", async () => {
  for (const [args, problem] of [[["watch"], "either --from or --query"], [["watch", "--from", "nobody"], "email address"], [["watch", "--from", ALICE, "--every", "1"], "at least 10"], [["ring"], "unknown command"]]) {
    const { code, err } = await shell(args);
    assert.equal(code, 2);
    assert.match(err, new RegExp(problem));
  }
});
