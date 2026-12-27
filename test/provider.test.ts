import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { FakeProvider, markerFromBody } from "../src/provider/fake.ts";
import { HttpClient } from "../src/http/client.ts";
import { redact, resetSecrets } from "../src/report/output.ts";

const MARKER = "[[rc:0123456789abcdef]]";

function userBody(marker: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    model: "relay-conformance",
    messages: [{ role: "user", content: `hello ${marker}` }],
    ...extra,
  });
}

async function rawPost(
  url: string,
  body: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: "POST", headers }, (res) => {
      const parts: Buffer[] = [];
      let done = false;
      res.on("data", (d) => parts.push(d));
      res.on("error", (err) => {
        if (!done) {
          done = true;
          reject(err);
        }
      });
      res.on("aborted", () => {
        if (!done) {
          done = true;
          reject(new Error("response aborted"));
        }
      });
      res.on("close", () => {
        if (!done && !res.complete) {
          done = true;
          reject(new Error("response closed before end"));
        }
      });
      res.on("end", () => {
        if (done) return;
        done = true;
        resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(parts).toString("utf8"),
          headers: res.headers,
        });
      });
    });
    req.on("error", (err) => reject(err));
    req.end(body);
  });
}

test("marker is read from the last user message, string or text parts", () => {
  assert.equal(
    markerFromBody({
      messages: [
        { role: "user", content: "old [[rc:ffffffffffffffff]]" },
        { role: "assistant", content: "x" },
        { role: "user", content: [{ type: "text", text: "hi [[rc:0123456789abcdef]]" }] },
      ],
    }),
    "[[rc:0123456789abcdef]]",
  );
  assert.equal(
    markerFromBody({ messages: [{ role: "user", content: "no marker here" }] }),
    undefined,
  );
  assert.equal(
    markerFromBody({
      messages: [
        { role: "user", content: MARKER },
        { role: "assistant", content: "later" },
      ],
    }),
    MARKER,
  );
});

test("fake provider answers any path ending in /chat/completions and keeps calls", async () => {
  const fake = new FakeProvider();
  await fake.start();
  try {
    const behavior = fake.register({ kind: "reply", text: "hello" });
    const res = await rawPost(
      `${fake.url}/some/prefix/chat/completions`,
      userBody(behavior.marker),
      { "content-type": "application/json", authorization: "Bearer verysecretvalue0123456789" },
    );
    assert.equal(res.status, 200);
    const json = JSON.parse(res.body);
    assert.match(json.choices[0].message.content, /hello/);
    const call = fake.getCall(behavior.marker);
    assert.ok(call);
    assert.equal(call.marker, behavior.marker);
    assert.equal(call.path, "/some/prefix/chat/completions");
    assert.equal(call.headers.authorization, "Bearer verysecretvalue0123456789");
    assert.ok(call.rawBody.includes(behavior.marker));
    assert.equal(call.closedByRelay, null);
    assert.ok(redact("x Bearer verysecretvalue0123456789 y").includes("[hidden]"));

    const unmarked = await rawPost(`${fake.url}/chat/completions`, userBody("none"));
    assert.equal(unmarked.status, 200);
    assert.equal(fake.calls.length, 2);
    assert.equal(fake.calls[1].marker, undefined);

    const missing = await rawPost(`${fake.url}/other`, userBody(behavior.marker));
    assert.equal(missing.status, 404);
  } finally {
    await fake.close();
  }
});

test("usage chunk is streamed only when include_usage is true", async () => {
  const fake = new FakeProvider();
  await fake.start();
  try {
    const withUsage = fake.register({ kind: "reply", text: "hello" });
    const body = userBody(withUsage.marker, { stream: true, stream_options: { include_usage: true } });
    const res1 = await rawPost(`${fake.url}/x/chat/completions`, body);
    assert.match(res1.headers["content-type"] ?? "", /event-stream/);
    assert.match(res1.body, /"usage"/);
    assert.match(res1.body, /data: \[DONE\]/);

    const withoutUsage = fake.register({ kind: "reply", text: "hello" });
    const res2 = await rawPost(
      `${fake.url}/x/chat/completions`,
      userBody(withoutUsage.marker, { stream: true }),
    );
    assert.match(res2.body, /data: \[DONE\]/);
    assert.ok(!res2.body.includes('"usage"'));
  } finally {
    await fake.close();
  }
});

test("each provider behaviour does what its contract says", async () => {
  const fake = new FakeProvider();
  await fake.start();
  try {
    const noUsage = fake.register({ kind: "no_usage", text: "hi" });
    const rNoUsage = await rawPost(`${fake.url}/chat/completions`, userBody(noUsage.marker));
    assert.equal(rNoUsage.status, 200);
    assert.ok(!rNoUsage.body.includes('"usage"'));

    const httpErr = fake.register({ kind: "http_error", status: 429, providerCode: "rate_limit_exceeded" });
    const rHttpErr = await rawPost(`${fake.url}/chat/completions`, userBody(httpErr.marker));
    assert.equal(rHttpErr.status, 429);
    const errBody = JSON.parse(rHttpErr.body);
    assert.equal(errBody.error.code, "rate_limit_exceeded");
    assert.ok(errBody.error.message.length > 0);

    const err200 = fake.register({ kind: "error_in_200" });
    const rErr200 = await rawPost(`${fake.url}/chat/completions`, userBody(err200.marker));
    assert.equal(rErr200.status, 200);
    assert.ok(JSON.parse(rErr200.body).error);

    const errStream = fake.register({ kind: "error_in_stream", text: "partial" });
    const rErrStream = await rawPost(
      `${fake.url}/chat/completions`,
      userBody(errStream.marker, { stream: true }),
    );
    assert.equal(rErrStream.status, 200);
    assert.match(rErrStream.body, /"error"/);
    assert.match(rErrStream.body, /partial/);

    const broken = fake.register({ kind: "break", text: "part" });
    let sawBrokenError = false;
    try {
      await rawPost(`${fake.url}/chat/completions`, userBody(broken.marker, { stream: true }));
    } catch {
      sawBrokenError = true;
    }
    const brokenCall = fake.getCall(broken.marker);
    assert.ok(brokenCall);
    // The socket ends without [DONE]; the server may close before or after headers.
    assert.ok(sawBrokenError || brokenCall.finished !== true);

    const silent = fake.register({ kind: "silent", text: "first" });
    const silentResult = await new Promise<{ chunks: number }>((resolve, reject) => {
      const req = http.request(
        `${fake.url}/chat/completions`,
        { method: "POST", headers: { "content-type": "application/json" } },
        (res) => {
          let chunks = 0;
          res.on("data", () => {
            chunks++;
            if (chunks >= 1) {
              req.destroy();
              resolve({ chunks });
            }
          });
        },
      );
      req.on("error", () => resolve({ chunks: 0 }));
      req.on("timeout", () => reject(new Error("timeout")));
      req.end(userBody(silent.marker, { stream: true }));
    });
    assert.ok(silentResult.chunks >= 1);

    const hold = fake.register({ kind: "hold", text: "tick" });
    const holdChunks = await new Promise<number>((resolve) => {
      const req = http.request(
        `${fake.url}/chat/completions`,
        { method: "POST", headers: { "content-type": "application/json" } },
        (res) => {
          let chunks = 0;
          res.on("data", () => {
            chunks++;
            if (chunks >= 2) {
              fake.release(hold.marker);
              req.destroy();
              resolve(chunks);
            }
          });
          res.on("end", () => resolve(chunks));
          res.on("close", () => resolve(chunks));
        },
      );
      req.on("error", () => resolve(holdChunksValue()));
      function holdChunksValue(): number {
        return 0;
      }
      req.end(userBody(hold.marker, { stream: true }));
      setTimeout(() => {
        fake.release(hold.marker);
        req.destroy();
        resolve(0);
      }, 2500).unref();
    });
    assert.ok(holdChunks >= 2);
  } finally {
    await fake.close();
  }
});

test("sending client enforces deadline, reply cap and never follows redirects", async () => {
  resetSecrets();
  const server = http.createServer((req, res) => {
    if (req.url === "/hang") return; // never answer
    if (req.url === "/big") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("x".repeat(1024 * 1024 + 100));
      return;
    }
    if (req.url === "/redirect") {
      res.writeHead(301, { location: "/target" });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const client = new HttpClient({ baseUrl: `http://127.0.0.1:${port}`, deadlineMs: 150 });
    const hung = await client.request({ method: "POST", path: "/hang", body: "x" });
    assert.equal(hung.timedOut, true);
    assert.ok(hung.endedAt - hung.startedAt < 2000);

    const big = await client.request({ method: "POST", path: "/big", body: "x", maxReplyBytes: 1000 });
    assert.equal(big.tooLarge, true);

    const redirect = await client.request({ method: "POST", path: "/redirect", body: "x" });
    assert.equal(redirect.status, 301);
    assert.equal(redirect.body, "");
    assert.equal(client.ledger.exchanges.length, 3);

    const ok = await client.chat(
      { model: "m", messages: [{ role: "user", content: "hi" }] },
      { token: "tok-123" },
    );
    assert.equal(ok.status, 200);
    const exchange = client.ledger.exchanges[3];
    assert.equal(exchange.sent.method, "POST");
    assert.equal(exchange.sent.path, "/chat/completions");
    assert.ok(exchange.sent.conversationId);
    assert.match(exchange.sent.conversationId, /^[A-Za-z0-9-]+$/);
    assert.equal(exchange.sent.user, null);
    assert.ok(exchange.answered);
    assert.equal(exchange.answered.status, 200);
    assert.ok(Array.isArray(exchange.answered.pieces));
    assert.equal(exchange.sent.lastMessageKind, "user");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("client can send headers plus one body byte and wait", async () => {
  let sawEarly = false;
  const server = http.createServer((req, res) => {
    const length = Number(req.headers["content-length"] ?? 0);
    req.once("data", () => {
      // Refuse on the first byte without reading the rest.
      if (length > 100) {
        sawEarly = true;
        res.writeHead(413, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "request_too_large" } }));
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  try {
    const client = new HttpClient({ baseUrl: `http://127.0.0.1:${port}`, deadlineMs: 500 });
    const result = await client.probeBody({
      method: "POST",
      path: "/chat/completions",
      body: "x".repeat(5000),
    });
    assert.equal(result.status, 413);
    assert.equal(sawEarly, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
