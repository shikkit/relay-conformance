import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { HttpClient } from "../src/http/client.ts";
import { FileRecordSource, RecordStore } from "../src/setup/records.ts";

const TEXT = "é مرحبا 🎉";

// Splits inside the first multi-byte character.
function halves(line: string): [Buffer, Buffer] {
  const bytes = Buffer.from(line, "utf8");
  const at = bytes.indexOf(0xc3) + 1;
  return [bytes.subarray(0, at), bytes.subarray(at)];
}

test("a stream frame split inside a character is read whole", async (t) => {
  const [first, second] = halves(`data: ${TEXT}\n\n`);
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(first);
    setTimeout(() => res.end(second), 50);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => server.close());
  const { port } = server.address() as { port: number };
  const client = new HttpClient({ baseUrl: `http://127.0.0.1:${port}`, deadlineMs: 2000 });
  const result = await client.request({ method: "GET" });
  assert.deepEqual(result.frames.map((frame) => frame.data), [TEXT]);
  assert.equal(result.pieces.map((piece) => piece.data).join(""), `data: ${TEXT}\n\n`);
});

test("a record line on stdout split inside a character is read whole", async () => {
  const [first, second] = halves(`${JSON.stringify({ status: 200, model: TEXT })}\n`);
  const store = new RecordStore();
  const stream = new PassThrough();
  store.attachStream("main", stream);
  stream.write(first);
  stream.write(second);
  assert.equal(await store.waitFor(1, 1000), true);
  assert.equal(store.records[0].data.model, TEXT);
});

test("a record line in a file split inside a character is read whole", (t) => {
  const [first, second] = halves(`${JSON.stringify({ status: 200, model: TEXT })}\n`);
  const dir = mkdtempSync(join(tmpdir(), "rc-utf8-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "records.jsonl");
  writeFileSync(path, "");
  const store = new RecordStore();
  const source = new FileRecordSource(store, "file", path, 60_000);
  source.start();
  appendFileSync(path, first);
  source.poll();
  appendFileSync(path, second);
  source.close();
  assert.equal(store.records[0].data.model, TEXT);
});
