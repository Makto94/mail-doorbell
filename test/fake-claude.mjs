// Stands in for `claude`: for each prompt it prints the hook events that the next step of a scenario asks for.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const scenario = JSON.parse(readFileSync(process.env.FAKE_SCENARIO, "utf8"));
const trace = `${process.env.FAKE_SCENARIO}.trace`;
const settings = JSON.parse(readFileSync(process.argv[process.argv.indexOf("--settings") + 1], "utf8"));
const [tool, stop] = settings.hooks.UserPromptSubmit[0].hooks;
const say = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);
const hook = (event) => say({ type: "system", subtype: "hook_response", hook_event: "UserPromptSubmit", stderr: "", ...event });

createInterface({ input: process.stdin }).on("line", () => {
  const done = existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n").length : 0;
  const step = scenario[Math.min(done, scenario.length - 1)];
  appendFileSync(trace, `${JSON.stringify({ tool: tool.tool, server: tool.server, input: tool.input, stop: stop.args[0], env: Object.keys(process.env).filter((k) => k.startsWith("CLAUDE")) })}\n`);
  hook({ outcome: "success", output: '{"decision":"block","reason":"mail-doorbell: handled without the model"}' });
  if ("exit" in step) process.exit(step.exit);
  if (step.silent) return;
  if (step.offline) hook({ outcome: "error", output: "", stderr: `MCP server '${tool.server}' not connected` });
  else if (step.error) hook({ outcome: "error", output: "", stderr: step.error });
  else if (step.model) say({ type: "result", total_cost_usd: step.model });
  else hook({ outcome: "success", output: typeof step.answer === "string" ? step.answer : JSON.stringify(step.answer) });
}).on("close", () => process.exit(0));
