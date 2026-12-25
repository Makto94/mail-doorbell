// Stands in for a public ntfy relay, with its habits: a stream that starts with `open`, `since`, `poll`, files for what is over 4,096
// bytes, daily quota. What was just accepted reaches who is connected at once, and can be read again only after `delay`.
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";

export async function fakeRelay(t, { delay = 200, keepalive = 200, ahead = 0 } = {}) {
  const relay = { posts: 0, gets: [], messages: [], files: new Map(), refuse: [], always: null, loseAnswers: 0, loseFiles: 0, stall: 0, slow: 0, double: false, silent: false, closed: false, streams: new Set() };
  Object.assign(relay, { ahead, eventsAhead: 0, change: (e) => e }); // how far its clock is off, how much more in what it streams, and what it does with a message if it is hostile: another one, or null
  const said = (event, more = {}) => ({ id: randomBytes(6).toString("hex"), time: Math.floor((Date.now() + relay.ahead + relay.eventsAhead) / 1_000), event, ...more });
  const write = (stream, e) => { if (!relay.silent) stream.response.write(`${JSON.stringify(e)}\n`); };
  relay.publish = (channel, message, attachment, time) => {
    const e = relay.change({
      ...said("message", { topic: channel, message, ...(attachment ? { attachment } : {}) }), ...(time ? { time } : {}), born: Date.now(),
    });
    if (!e) return said("message");
    relay.messages.push(e);
    for (const stream of relay.streams) if (stream.channel === channel) for (let n = 0; n < (relay.double ? 2 : 1); n += 1) write(stream, e);
    return e;
  };
  relay.cut = () => { for (const { response } of relay.streams) response.destroy(); };

  const server = createServer(async (request, response) => {
    const url = new URL(request.url, relay.url), [, channel, what] = url.pathname.split("/"), answer = (status, body) => { response.writeHead(status, { "content-type": "application/json" }); response.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body)); };
    if (relay.closed) return request.socket.destroy();
    response.setHeader("date", new Date(Date.now() + relay.ahead).toUTCString());
    if (channel === "v1") return answer(200, { stats: { reset_at: 1_800_000_000 } });
    if (channel === "file" && relay.loseFiles > 0) { relay.loseFiles -= 1; return answer(503, {}); }
    if (channel === "file" && relay.stall > 0) { relay.stall -= 1; response.writeHead(200); return response.write("half"); }
    if (channel === "file") return relay.files.has(what) ? answer(200, relay.files.get(what)) : answer(404, {});
    if (request.method === "POST") {
      const parts = [];
      for await (const part of request) parts.push(part);
      relay.posts += 1;
      if (relay.slow) await new Promise((done) => setTimeout(done, relay.slow));
      if (relay.always || relay.refuse.length) { const [status, code] = relay.always ?? relay.refuse.shift(); return answer(status, { code, http: status, error: "limit reached" }); }
      const body = Buffer.concat(parts), isFile = request.headers.filename || body.length > 4_096;
      if (body.length > 2_097_152) return answer(413, { code: 41301, http: 413, error: "attachment too large" });
      let attachment;
      if (isFile) { const name = randomBytes(6).toString("hex"); relay.files.set(name, body); attachment = { name: "f", size: body.length, url: `${relay.url}/file/${name}`, expires: 1_800_000_000 }; }
      const e = relay.publish(channel, isFile ? request.headers.message ?? "You received a file" : body.toString("utf8"), attachment);
      if (relay.loseAnswers > 0) { relay.loseAnswers -= 1; return request.socket.destroy(); }
      return answer(200, e);
    }
    relay.gets.push(request.url);
    const since = url.searchParams.get("since"), known = relay.messages.findIndex((m) => m.id === since);
    const old = relay.messages.filter((m, i) => m.topic === channel && Date.now() - m.born >= delay && (/^\d+$/.test(since) ? m.time >= Number(since) : i > known));
    response.writeHead(200, { "content-type": "application/x-ndjson" });
    if (url.searchParams.has("poll")) return response.end(old.map((m) => `${JSON.stringify(m)}\n`).join(""));
    const stream = { channel, response };
    relay.streams.add(stream);
    response.on("close", () => relay.streams.delete(stream));
    write(stream, said("open"));
    for (const m of old) write(stream, m);
  });
  const clock = setInterval(() => { for (const stream of relay.streams) write(stream, said("keepalive")); }, keepalive);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  relay.url = `http://127.0.0.1:${server.address().port}`;
  t.after(() => { clearInterval(clock); relay.cut(); server.close(); server.closeAllConnections(); });
  return relay;
}
