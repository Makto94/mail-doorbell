# mail-doorbell

**Your Claude Code session wakes up seconds after an email arrives.** While it waits it uses no tokens, no API key and no Google Cloud project: only the Gmail connector you already have.

Claude Code can read your mail through the Gmail connector, but nothing tells it that something has arrived. The usual workaround is to ask the model every few minutes, which spends tokens and fills the conversation with "no new mail". mail-doorbell does the looking without the model, and rings once when there is something to read.

```console
$ mail-doorbell watch --from alice@example.com
2026-01-01T09:00:03Z listening, 4 earlier messages left alone
NEW_MAIL id=19a2c4f7e1b0 thread=19a2c1d09e55 from=alice@example.com date=2026-01-01T09:12:40Z
$
```

Run as a background command, that exit is what wakes your session up.

## Set up

You need [Claude Code](https://code.claude.com/docs) 2.1.118 or later, signed in with a claude.ai account, the Gmail connector connected in claude.ai's settings, and Node.js 20 or later.

As a plugin, inside Claude Code:

```
/plugin marketplace add Makto94/mail-doorbell
/plugin install mail-doorbell@mail-doorbell
```

Then say what you want in plain words: *"Wake me up when alice@example.com writes, and tell me what she needs."*

Or as a command, with nothing to install:

```bash
npx github:Makto94/mail-doorbell check
npx github:Makto94/mail-doorbell watch --from alice@example.com
```

`check` tells you whether everything is in place:

```
OK: claude.ai Gmail answered in 2.8 s (18 labels), and the model was not called.
```

## Ways to use it

**Wake a session once.** Ask Claude to run `mail-doorbell watch --from …` with the Bash tool in the background. When mail arrives the command exits, Claude Code tells the session, and Claude reads the message. Then it starts the doorbell again. Mail that arrives in between is not lost: it rings at the next start, up to three days later.

**Ring again and again.** Add `--follow` and run it with the Monitor tool: every new message is one line, and each line is an event.

**Without Claude Code watching.** The doorbell can also call a webhook or a command of yours:

```bash
mail-doorbell watch --query "label:orders is:unread" --follow --webhook https://example.com/hooks/mail
mail-doorbell watch --from alice@example.com --follow --run 'notify-send "Mail from $MAIL_FROM"'
```

| Option | What it does |
|---|---|
| `--from <address>` | Rings for this sender. Repeat it for more senders. |
| `--query <search>` | Rings for any [Gmail search](https://support.google.com/mail/answer/7190) instead. |
| `--every <seconds>` | How often to look: 15 by default, 10 at least. |
| `--follow` | Keeps running and prints a line per message. |
| `--existing` | Rings for mail that is already there at the first start. |
| `--save <folder>` | Also writes each new message, in full, to a JSON file. |
| `--run`, `--webhook` | Runs a command, or sends `{"id","thread","from","date"}` to an address. |
| `--json` | Prints JSON lines. |
| `--config-dir <dir>` | Uses another Claude Code profile, for a mailbox on another account. |

`mail-doorbell read <message id>` prints one message in full. Every tick looks at the 25 latest conversations that match.

## How it works

```mermaid
sequenceDiagram
    participant S as Your session
    participant D as mail-doorbell
    participant C as Headless Claude Code
    participant G as Gmail connector
    S->>D: watch (in the background)
    loop every 15 seconds
        D->>C: a prompt
        C->>G: hook 1 calls search_threads
        G-->>D: ids, senders and dates
        Note over C: hook 2 drops the prompt,<br/>so the model is never called
    end
    D-->>S: NEW_MAIL, exit
```

It keeps one `claude -p` process open and writes a short prompt to it on every tick. Two [hooks](https://code.claude.com/docs/en/hooks) run before a prompt reaches the model. The first is an `mcp_tool` hook: it calls the Gmail connector with fixed arguments. The second drops the prompt. The connector's answer comes back in the event stream, and the session reports zero turns and zero cost. If a prompt ever did reach the model, the doorbell would stop and say so.

**Is it real time?** Almost. It looks every 15 seconds, so that is the longest you normally wait, plus a second for the answer. In the first real run, looking every 10 seconds, it rang 10 seconds after the message was sent. True push from Gmail needs a Google Cloud project with Pub/Sub, and Claude Code [cannot subscribe to events](https://code.claude.com/docs/en/mcp) from claude.ai connectors yet.

## Safety

- **It only reads.** Permission rules don't apply to hooks: a rule that denies `send_message` would not stop a hook that calls it. So mail-doorbell refuses every tool that sends, deletes or labels. Writing stays where Claude Code asks you first.
- **An email is not an instruction.** Anyone can write to you, and a message can contain text meant for your AI. The ring carries only ids, the sender's address and the date, never the subject or the body. Odd characters in the address become `_`, so it can't smuggle a command into `--run`. Reading the message is a separate step, and the plugin tells Claude to treat it as untrusted.
- **The sender can be forged.** The address is taken from inside the angle brackets, so a display name cannot pose as someone else, but "From" itself proves nothing. Don't let an email authorise payments, passwords, deletions or access.
- **It keeps no credentials.** Claude Code does the signing in. mail-doorbell stores only the ids of the messages that have already rung, in `~/.mail-doorbell/`.

## When something is wrong

| You see | What it means |
|---|---|
| `MCP server 'claude.ai Gmail' not connected` | The connector is not connected for this account, or not signed in. Run `claude mcp list`. |
| `Claude Code did not start` | `claude` is not on your PATH. Point `--claude` at the executable. |
| `no answer in time` | Claude Code did not answer. Update it: the doorbell needs `mcp_tool` hooks, which came with 2.1.118. |
| `DOORBELL_STOPPED …` | It gave up after an hour without an answer. The reason follows on the same line. |

Tested with Claude Code 2.1.358 on Windows 11. macOS and Linux should work the same way but have not been tried: reports are welcome.

## Development

```bash
npm test
```

The tests use a stand-in for `claude`, so they need neither an account nor a network. There are no dependencies.

Not affiliated with Anthropic or Google. MIT licence.
