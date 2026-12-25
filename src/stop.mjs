// A UserPromptSubmit hook that drops the prompt, so the model is never called.
const reason = "mail-doorbell: handled without the model";
process.stdout.write(JSON.stringify({
  decision: "block",
  reason,
  hookSpecificOutput: { hookEventName: "UserPromptSubmit", suppressOriginalPrompt: true },
}));
