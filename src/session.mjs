// One headless Claude Code session that calls one tool that reads the mailbox, and never reaches the model.
//
// Each prompt we write fires two UserPromptSubmit hooks: an `mcp_tool` hook that calls the tool on a server Claude Code is
// already signed in to, and a command hook that drops the prompt. The tool's answer comes back in the event stream.

import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const STOP = fileURLToPath(new URL("./stop.mjs", import.meta.url));
const STOP_MARK = "mail-doorbell: handled without the model";

/**
 * Tools that only read. Hooks are not subject to permission rules: a rule that denies `send_message` does not stop a hook
 * from calling it. So this file refuses everything else, and sending stays where Claude Code asks you first.
 */
export const READ_ONLY = new Set(["search_threads", "get_message", "get_thread", "list_labels"]);

const KEEP = new Set(["CLAUDE_CONFIG_DIR", "CLAUDE_CODE_GIT_BASH_PATH"]);

/** The tool answered with an error, or nothing usable came back. `closed` means the session is gone too. */
export class ToolError extends Error {
  constructor(message, { closed = false } = {}) {
    super(message);
    this.closed = closed;
  }
}
/** A prompt got past the hook and cost something. It must not happen twice, so callers stop here. */
export class ModelReached extends Error {}

const wait = (ms) => new Promise((done) => setTimeout(done, ms));

/** The environment without the marks of a parent Claude Code session. `configDir` picks another profile; "default" is ~/.claude. */
export function childEnv(configDir, env = process.env) {
  const clean = Object.fromEntries(Object.entries(env).filter(([k]) => k !== "CLAUDECODE" && (!k.startsWith("CLAUDE_") || KEEP.has(k))));
  if (configDir === "default") delete clean.CLAUDE_CONFIG_DIR;
  else if (configDir) clean.CLAUDE_CONFIG_DIR = configDir;
  return clean;
}

/** Where `claude` is. On Windows `spawn` needs the real file, not the bare name. */
export function findClaude(given = process.env.MAIL_DOORBELL_CLAUDE) {
  if (given) return given;
  if (process.platform !== "win32") return "claude";
  for (const name of ["claude.exe", "claude.cmd"])
    for (const dir of (process.env.PATH ?? "").split(path.delimiter))
      if (dir && existsSync(path.join(dir, name))) return path.join(dir, name);
  return "claude.exe";
}

function start(claude, args, options) {
  if (/\.[cm]?js$/.test(claude)) return spawn(process.execPath, [claude, ...args], options);
  if (/\.(cmd|bat)$/i.test(claude)) return spawn(`"${claude}"`, args.map((a) => `"${a}"`), { ...options, shell: true });
  return spawn(claude, args, options);
}

export class Session {
  #child; #tidy; #pending = null; #stderr = ""; #opened = Date.now(); #answered = false; #over = false;

  /** In ms: `timeout` is how long the tool may take, `grace` how much longer we wait to hear so, `connect` how long the server may take to come up. */
  constructor({ tool, input = {}, server = "claude.ai Gmail", claude, configDir, timeout = 45_000, grace = 5_000, connect = 60_000, retry = 2_000 }) {
    if (!READ_ONLY.has(tool)) throw new Error(`${tool} is not a tool that only reads: refused`);
    Object.assign(this, { tool, patience: timeout + grace, connect, retry });
    // Claude Code reads the settings once, at the start: the file goes away with the first answer, or when we end.
    const folder = mkdtempSync(path.join(tmpdir(), "mail-doorbell-")), settings = path.join(folder, "settings.json");
    this.#tidy = () => {
      process.off("exit", this.#tidy);
      this.#tidy = () => {};
      rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
    };
    process.once("exit", this.#tidy);
    writeFileSync(settings, JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [
      { type: "mcp_tool", server, tool, input, timeout: Math.ceil(timeout / 1000) },
      { type: "command", command: process.execPath, args: [STOP] },
    ] }] } }), { mode: 0o600 });
    this.#child = start(findClaude(claude), [
      "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-hook-events",
      "--settings", settings, "--setting-sources", "", "--tools", "", "--max-turns", "1", "--model", "haiku",
      "--permission-mode", "default", "--no-session-persistence",
    ], { cwd: tmpdir(), env: childEnv(configDir), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.#child.stdin.on("error", () => {});
    this.#child.stderr.on("data", (d) => { this.#stderr = (this.#stderr + d).slice(-500); });
    this.#child.on("error", (e) => this.#gone(`Claude Code did not start: ${e.message}`));
    this.#child.on("exit", (code) => this.#gone(`Claude Code closed (${code}) ${this.#stderr}`.trim()));
    createInterface({ input: this.#child.stdout }).on("line", (line) => this.#read(line));
  }

  #settle(how, value) {
    const pending = this.#pending;
    this.#pending = null;
    if (pending) clearTimeout(pending.clock), pending[how](value);
  }

  #gone(why) {
    this.#over = true;
    this.#tidy();
    this.#settle("fail", new ToolError(why, { closed: true }));
  }

  #read(line) {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event.type === "result" && event.total_cost_usd > 0) {
      const error = new ModelReached(`a prompt reached the model (${event.total_cost_usd} USD): stopped`);
      this.#settle("fail", error);
      return this.close();
    }
    if (event.subtype !== "hook_response" || event.hook_event !== "UserPromptSubmit") return;
    this.#tidy();
    const output = String(event.output ?? "");
    if (output.includes(STOP_MARK)) return;
    if (!event.outcome || event.outcome === "success") return this.#settle("done", output);
    const said = String(event.stderr || output || event.outcome);
    this.#settle("fail", Object.assign(new ToolError(`${this.tool}: ${said.slice(0, 500)}`), { offline: /not connected|still connecting/i.test(said) }));
  }

  #once() {
    return new Promise((done, fail) => {
      if (this.#over) return fail(new ToolError("the session is closed", { closed: true }));
      const clock = setTimeout(() => this.#settle("fail", new ToolError(`${this.tool}: no answer in time`, { closed: true })), this.patience);
      this.#pending = { done, fail, clock };
      this.#child.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content: "ring" }, parent_tool_use_id: null })}\n`);
    });
  }

  /** Calls the tool once and gives back its text. While the server is still connecting nothing is sent, so asking again is safe. */
  async ask() {
    for (;;) {
      try {
        const text = await this.#once();
        this.#answered = true;
        return text;
      } catch (error) {
        if (!error.offline || this.#answered || Date.now() - this.#opened > this.connect) throw error;
        await wait(this.retry);
      }
    }
  }

  /** Closing stdin ends Claude Code; the kill is only for a session that hangs. */
  close() {
    if (this.#over) return;
    this.#child.stdin.end();
    setTimeout(() => { if (!this.#over) this.#child.kill(); }, 5_000).unref();
  }
}

/** Calls one tool once. The text is exactly what the server answered. */
export async function call(options) {
  const session = new Session({ timeout: 90_000, ...options });
  try { return await session.ask(); } finally { session.close(); }
}
