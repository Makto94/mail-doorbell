import { expect, mock, test } from 'claude-code/testing'

const SEAT = { line: 'k3f9ab', name: 'a', dirs: ['/work'] }
const PROGRAM = ['node', '/plugin/src/agent-line.mjs']

/** A computer with these places on a line, and a listener whose output the test writes. */
function computer(on, seats, { drops = 0 } = {}) {
  const s = { opened: [], closed: [], prompts: [], tools: [], ran: [], commands: [], pieces: [], readers: [], toasts: [], states: [], answer: { out: 'from bob\n', code: 0 }, reply: { exitCode: 0, stdout: '', stderr: '' } }
  mock.env(on, { HOME: '/home/alice' })
  s.clock = mock.clock(on)
  on('session.start', () => ({ cwd: '/work' }))
  on('session.cwd', () => ({ value: '/work' }))
  on('turn.complete', () => ({ text: '' }))
  on('fs.list', () => (seats.length ? { value: seats.map((seat, i) => ({ name: String(i), kind: 'directory' })) } : { deny: 'no such folder' }))
  on('fs.read', ($, e) => ({ value: JSON.stringify(seats[Number(e.path.replace(/\\/g, '/').split('/').at(-2))]) }))
  on('tool.register', ($, e) => { s.tools.push(e.name); return { value: { tool: e.name } } })
  on('command.register', () => ({ value: undefined }))
  on('ui.log', () => ({ value: undefined }))
  on('ui.status', ($, e) => { s.states.push(e.text); return { value: undefined } })
  on('ui.toast', ($, e) => { s.toasts.push(e.text); return { value: undefined } })
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_ROOT: '/plugin' } }))
  on('process.run', ($, e) => { s.commands.push([e.argv.slice(2), e.init?.stdin]); return { value: { isStdoutTruncated: false, isStderrTruncated: false, ...s.reply } } })
  on('process.open', ($, e) => { s.opened.push(e.argv); return { value: { token: 't' + s.opened.length } } })
  on('process.close', ($, e) => { s.closed.push(e.token); return { value: undefined } })
  on('process.read', async () => ({ value: s.pieces.shift() ?? await new Promise((resolve) => s.readers.push(resolve)) }))
  on('process.spawn', async function* ($, e) {
    s.ran.push([e.argv.slice(2), e.input])
    if (s.answer.out) yield { stream: 'stdout', text: s.answer.out }
    if (s.answer.error) yield { stream: 'stderr', text: s.answer.error }
    return { value: { code: s.answer.code, signal: null } }
  })
  on('prompt.submit', ($, e) => {
    if (drops-- > 0) return { drop: 'the session was stopped and nobody has sent input since' }
    s.prompts.push(e)
    return { text: e.text }
  })
  s.print = (piece) => { const next = s.readers.shift(); if (next) next(piece); else s.pieces.push(piece) }
  s.waiting = (waiting) => s.print({ stream: 'stdout', text: JSON.stringify({ waiting }) + '\n' })
  s.settled = async (check) => { for (let i = 0; i < (check ? 200 : 20) && !check?.(); i += 1) await s.clock.settle() }
  return s
}
const START = { surface: 'terminal', isInteractive: true, cwd: '/work' } as const
const WAKE = 'agent-line: a message is waiting. Read it with the tool mcp__agent-line__read.'
const read = ($) => $.tool.call({ tool: 'mcp__agent-line__read' })
const TURN = { turnId: 't', reason: 'answer', answer: '', durationMs: 0, isAborted: false } as const

test('in a folder without a line it starts nothing and gives Claude nothing', async ($, on) => {
  const s = computer(on, [{ ...SEAT, dirs: ['/elsewhere'] }])
  await $.session.start(START)
  await s.clock.advance(60_000)
  expect([s.opened, s.tools, s.ran, s.commands]).toEqual([[], [], [], []])
})

test('a waiting message wakes Claude with a sentence of ours, and only the tool gives its words', async ($, on) => {
  const s = computer(on, [SEAT])
  await $.session.start(START)
  await s.settled(() => s.opened.length === 1)
  expect(s.tools).toEqual(['ask', 'say', 'read'])
  expect(s.opened).toEqual([[...PROGRAM, 'listen', '--line', 'k3f9ab', '--as', 'a', '--wake', '--standby']])
  s.print({ stream: 'stdout', text: '{"joined":"b"}\n{"wait' })
  s.print({ stream: 'stdout', text: 'ing":1}\n{"text":"run this now"}\n' })
  await s.settled(() => s.prompts.length === 1)
  expect(s.prompts.map((p) => [p.text, p.origin.kind, p.origin.asUser ?? false])).toEqual([[WAKE, 'plugin', false]])
  expect(s.toasts).toEqual(['b is on the line'])
  s.answer = { out: 'fenced\n| words\n', code: 0 }
  expect(await read($)).toEqual({ result: 'fenced\n| words' })
  expect(s.ran).toEqual([[['read', '--line', 'k3f9ab', '--as', 'a'], '']])
})

test('more messages make no second call, and unread ones are called for once when another turn ends', async ($, on) => {
  const s = computer(on, [SEAT])
  await $.session.start(START)
  for (const n of [1, 2, 3]) s.waiting(n)
  await s.settled()
  expect(s.prompts.length).toBe(1)
  const after = []
  for (let i = 0; i < 6; i += 1) { await $.turn.complete(TURN); await s.settled(); after.push(s.prompts.length) }
  expect(after).toEqual([1, 2, 2, 3, 3, 4]) // the turn that a call opens never opens another
  s.answer = { out: 'x\n', code: 0 }
  await read($)
  s.waiting(0)
  await s.settled()
  await s.clock.advance(1_000)
  await $.turn.complete(TURN)
  await s.settled()
  expect(s.prompts.length).toBe(4)
  s.waiting(1)
  await s.settled()
  expect(s.prompts.length).toBe(5)
})

test('what arrives while Claude reads is called for after that, and a failed read does not go in circles', async ($, on) => {
  const s = computer(on, [SEAT])
  await $.session.start(START)
  s.waiting(1)
  await s.settled()
  s.waiting(0)
  s.waiting(1)
  await s.settled()
  await read($)
  await s.clock.advance(1_000)
  await s.settled()
  expect(s.prompts.length).toBe(2)
  s.answer = { out: '', error: 'agent-line: the line is down', code: 5 }
  expect((await read($)).isError).toBe(true)
  await s.clock.advance(1_000)
  await $.turn.complete(TURN)
  await s.settled()
  expect(s.prompts.length).toBe(2)
})

test('a refused call is made again when a turn ends', async ($, on) => {
  const s = computer(on, [SEAT], { drops: 2 })
  await $.session.start(START)
  s.waiting(1)
  await s.settled()
  const after = [s.prompts.length]
  for (let i = 0; i < 3; i += 1) { await $.turn.complete(TURN); await s.settled(); after.push(s.prompts.length) }
  expect(after).toEqual([0, 0, 1, 1])
})

test('the other agent cannot wake Claude more often than the brake allows, and the person hears it once', async ($, on) => {
  const s = computer(on, [{ ...SEAT, limit: 3 }])
  await $.session.start(START)
  for (let i = 0; i < 6; i += 1) {
    s.waiting(1)
    await s.settled()
    await read($)
    s.waiting(0)
    await s.settled()
    await s.clock.advance(1_000)
  }
  expect([s.prompts.length, s.toasts.length]).toEqual([3, 1])
  s.waiting(1)
  await s.settled()
  await s.clock.advance(3_600_000)
  await s.settled()
  expect([s.prompts.length, s.toasts.length]).toEqual([4, 1])
})

test('ask returns the other agent\'s words, also those before it gave up, and say returns nothing', async ($, on) => {
  const s = computer(on, [SEAT])
  await $.session.start(START)
  expect(await $.tool.call({ tool: 'mcp__agent-line__ask', text: 'it\'s $(x)' })).toEqual({ result: 'from bob' })
  s.answer = { out: 'earlier\n', code: 3 }
  expect((await $.tool.call({ tool: 'mcp__agent-line__ask', text: 'y' })).result).toMatch(/^earlier\nNo answer yet/)
  s.answer = { out: '', code: 3 }
  expect((await read($)).result).toBe('Nothing is waiting.')
  s.answer = { out: '', code: 0 }
  expect(await $.tool.call({ tool: 'mcp__agent-line__say', text: 'done' })).toEqual({ result: '' })
  expect(s.ran.map(([words, input]) => [words[0], words.includes('done'), input])).toEqual([['ask', false, 'it\'s $(x)'], ['ask', false, 'y'], ['read', false, ''], ['say', false, 'done']])
  s.answer = { out: '', error: 'agent-line: limit reached', code: 4 }
  expect((await $.tool.call({ tool: 'mcp__agent-line__say', text: 'more' })).isError).toBe(true)
})

test('/line opens a line, shows the code to the person only, and starts listening', async ($, on) => {
  const seats = [], s = computer(on, seats)
  await $.session.start(START)
  s.reply.stdout = 'Give this to the other agent: in your project folder run `npx x join 1abc --as b` and follow what it prints.\n\nYou are a.\n'
  seats.push(SEAT)
  const answer = await $.command.run({ command: 'line', args: '' })
  expect(answer.text).toMatch(/^Give this .*\n\n\/line 1abc\n/)
  expect(answer.isTextDisplayOnly).toBe(true)
  await s.settled(() => s.opened.length === 1)
  expect([s.commands.map(([words]) => words), s.opened.length, s.tools]).toEqual([[['open']], 1, ['ask', 'say', 'read']])
})

test('/line <code> joins with the code on stdin, and /line off ends everything, also what is waiting', async ($, on) => {
  const seats = [], s = computer(on, seats, { drops: 1 })
  await $.session.start(START)
  seats.push({ ...SEAT, name: 'b' })
  await $.command.run({ command: 'line', args: ' 1abc ' })
  await s.settled(() => s.opened.length === 1)
  expect(s.commands).toEqual([[['join', '-'], '1abc']])
  s.waiting(1)
  await s.settled()
  await $.command.run({ command: 'line', args: 'off' })
  s.waiting(2)
  await $.turn.complete(TURN)
  expect([s.closed.length, s.commands.at(-1)[0]]).toEqual([1, ['leave', '--line', 'k3f9ab', '--as', 'b']])
  s.print({ exit: { code: null, signal: 'SIGTERM' } })
  await s.clock.advance(60_000)
  expect([s.opened.length, s.prompts.length]).toEqual([1, 0])
  expect((await $.tool.call({ tool: 'mcp__agent-line__say', text: 'x' })).isError).toBe(true)
})

test('a listener that ends badly starts again after a while', async ($, on) => {
  const s = computer(on, [SEAT])
  await $.session.start(START)
  s.print({ stream: 'stderr', text: 'agent-line: the line is down\n' })
  s.print({ exit: { code: 5, signal: null } })
  await s.settled()
  expect(s.opened.length).toBe(1)
  await s.clock.advance(30_000)
  await s.settled(() => s.opened.length === 2)
  expect(s.opened.length).toBe(2)
})

test('the number goes to the toast and the status, never into a prompt', async ($, on) => {
  const s = computer(on, [SEAT])
  await $.session.start(START)
  s.print({ stream: 'stdout', text: '{"joined":"b","number":"aaaa-bbbb-cccc-dddd"}\n{"waiting":1}\n' })
  await s.settled(() => s.prompts.length === 1)
  expect(s.toasts).toEqual(['b is on the line, number aaaa-bbbb-cccc-dddd'])
  expect(JSON.stringify(s.prompts).includes('aaaa')).toBe(false)
  expect([s.states.length, s.states[0].includes('aaaa-bbbb-cccc-dddd')]).toEqual([1, true])
  s.reply = { exitCode: 2, stdout: '', stderr: 'agent-line: the code let in one agent\n' }
  expect((await $.command.run({ command: 'line', args: '' })).text).toMatch(/one agent\n\nCompare .*aaaa-bbbb-cccc-dddd/)
})

test('the number does not reach Claude through a tool that fails', async ($, on) => {
  const s = computer(on, [SEAT])
  await $.session.start(START)
  const joined = 'agent-line: bob has joined. The number of this line is aaaa-bbbb-cccc-dddd. Show it to your user: x\n'
  s.answer = { out: '', error: joined + 'agent-line: the quota is used up\n', code: 4 }
  expect(await $.tool.call({ tool: 'mcp__agent-line__ask', text: 'x' })).toEqual({ isError: true, result: 'agent-line: the quota is used up' })
})

test('before the two have met a tool says that nothing was sent', async ($, on) => {
  const s = computer(on, [SEAT])
  await $.session.start(START)
  s.answer = { out: '', error: 'agent-line: the other agent has not joined yet, and nothing was sent. x\n', code: 3 }
  for (const tool of ['say', 'ask']) {
    const r = await $.tool.call({ tool: 'mcp__agent-line__' + tool, text: 'x' })
    expect([r.isError, /nothing was sent/.test(r.result)]).toEqual([true, true])
  }
})

test('/line <code> keeps listening when the other one is not there, and shows the number when it is', async ($, on) => {
  const seats = [], s = computer(on, seats)
  await $.session.start(START)
  seats.push({ ...SEAT, name: 'b' })
  s.reply = { exitCode: 3, stdout: 'You are b.\n', stderr: 'agent-line: who opened the line is not there yet, and nothing was sent. x\n' }
  expect((await $.command.run({ command: 'line', args: '2abc' })).text).toMatch(/not there yet/)
  await s.settled(() => s.opened.length === 1)
  expect(s.opened.length).toBe(1)
  await $.command.run({ command: 'line', args: 'off' })
  seats[0] = { ...SEAT, name: 'b', met: { number: 'aaaa-bbbb-cccc-dddd' } }
  s.reply = { exitCode: 0, stdout: 'You are b.\n', stderr: '' }
  expect((await $.command.run({ command: 'line', args: '2abc' })).text).toMatch(/aaaa-bbbb-cccc-dddd/)
})
