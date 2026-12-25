#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { address, defaultState, Memory, newMessages, plain, searchFor } from "../src/doorbell.mjs";
import { call } from "../src/session.mjs";

const HELP = `mail-doorbell: wakes you when an email arrives, without calling the model

  mail-doorbell watch --from alice@example.com [options]   ring once, then exit
  mail-doorbell read <message id>                          print one message in full
  mail-doorbell check                                      is everything in place?

watch
  --from <address>     ring for this sender; repeat it for more senders
  --query <search>     ring for a Gmail search instead, e.g. "label:clients is:unread"
  --every <seconds>    how often to look (default 15, at least 10)
  --follow             keep running and print a line per message, instead of exiting
  --existing           ring for messages that are already there at the first start
  --save <folder>      also write each new message, in full, to <folder>/<id>.json
  --run <command>      run a command per message, with MAIL_ID, MAIL_THREAD, MAIL_FROM, MAIL_DATE set
  --webhook <url>      POST {"id","thread","from","date"} to this address per message
  --json               print JSON lines
  --state <file>       where to remember what has rung (default ~/.mail-doorbell/)

everywhere
  --config-dir <dir>   use another Claude Code profile (CLAUDE_CONFIG_DIR); "default" is ~/.claude
  --server <name>      the MCP server (default "claude.ai Gmail")
  --claude <file>      where the claude executable is
`;

const { values: o, positionals: [command, ...rest] } = readArguments();
const common = { server: o.server, configDir: o["config-dir"], claude: o.claude };
const say = (text) => process.stderr.write(`${new Date().toISOString()} ${text}\n`);

function readArguments() {
  const text = { type: "string" }, yes = { type: "boolean", default: false };
  try {
    return parseArgs({ allowPositionals: true, options: {
      from: { type: "string", multiple: true, default: [] }, query: text, every: { type: "string", default: "15" },
      follow: yes, existing: yes, json: yes, save: text, run: text, webhook: text, state: text,
      "config-dir": text, server: { type: "string", default: "claude.ai Gmail" }, claude: text, help: { type: "boolean", short: "h", default: false },
    } });
  } catch (error) { return usage(error.message); }
}

function usage(problem) {
  process.stderr.write(`${problem ? `${problem}\n\n` : ""}${HELP}`);
  process.exit(problem ? 2 : 0);
}

/** Runs the user's command. The details travel as environment variables, never inside the command line. */
const run = (line, m) => new Promise((done) => {
  spawn(line, { shell: true, stdio: ["ignore", process.stderr, process.stderr], env: { ...process.env, MAIL_ID: m.id, MAIL_THREAD: m.thread, MAIL_FROM: m.from, MAIL_DATE: m.date } })
    .on("error", (e) => { say(`--run: ${e.message}`); done(); })
    .on("exit", (code) => { if (code) say(`--run ended with ${code}`); done(); });
});

async function ring(m) {
  const { id, thread, date } = m, from = plain(m.from);
  if (o.save) {
    mkdirSync(o.save, { recursive: true });
    writeFileSync(path.join(o.save, `${id.replace(/\W/g, "")}.json`), await message(id));
  }
  console.log(o.json ? JSON.stringify({ id, thread, from, date }) : `NEW_MAIL id=${id} thread=${thread} from=${from} date=${date}`);
  if (o.webhook) {
    const answer = await fetch(o.webhook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, thread, from, date }), signal: AbortSignal.timeout(20_000) });
    if (!answer.ok) throw new Error(`the webhook answered ${answer.status}`);
  }
  if (o.run) await run(o.run, { id, thread, from, date });
}

async function watch() {
  const senders = o.from.map(address), every = Number(o.every);
  if (!senders.length === !o.query) usage("watch needs either --from or --query");
  if (senders.some((s) => !/^[^\s"(){}]+@[^\s"(){}]+$/.test(s))) usage("--from takes an email address");
  if (!(every >= 10)) usage("--every must be at least 10 seconds");
  const query = o.query ?? searchFor(senders);
  const memory = new Memory(o.state ?? defaultState(query));
  for await (const group of newMessages({ ...common, senders, query, every: every * 1000, memory, existing: o.existing, log: say })) {
    for (const m of group) await ring(m);
    if (!o.follow) return memory.add(group);
  }
}

const message = (id) => call({ ...common, tool: "get_message", input: { messageId: id, messageFormat: "PLAIN_TEXT" } });

async function read() {
  if (!/^\w+$/.test(rest[0] ?? "")) usage("read needs the id of a message");
  console.log(await message(rest[0]));
}

async function check() {
  const start = Date.now();
  const { labels = [] } = JSON.parse(await call({ ...common, tool: "list_labels" }) || "{}");
  console.log(`OK: ${o.server} answered in ${((Date.now() - start) / 1000).toFixed(1)} s (${labels.length} labels), and the model was not called.`);
}

if (o.help || !command) usage(o.help ? "" : "say what to do");
const commands = { watch, read, check };
if (!commands[command]) usage(`unknown command: ${command}`);
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(130));
try {
  await commands[command]();
  process.exit(0);
} catch (error) {
  console.log(`DOORBELL_STOPPED ${error.message}`); // on stdout too: whoever waits for a ring must hear this
  process.exit(1);
}
