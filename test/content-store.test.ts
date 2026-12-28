import test from "node:test";
import assert from "node:assert/strict";
import { RecordStore, present } from "../src/setup/records.ts";

test("a message record goes to messages and not records", () => {
  const store = new RecordStore();
  store.ingestLine(
    "main",
    JSON.stringify({ record: "messages", requestId: "req-1", userText: "hello" }),
  );
  store.ingestLine("main", JSON.stringify({ record: "messages", userText: "only" }));
  assert.equal(store.messages.length, 2);
  assert.equal(store.messages[0].data.requestId, "req-1");
  assert.equal(store.messages[1].data.userText, "only");
  assert.equal(store.records.length, 0);
  assert.equal(store.lines.length, 2);
});

test("a request record stays in records and not in messages", () => {
  const store = new RecordStore();
  const line = JSON.stringify({
    status: 200,
    outcome: "completed",
    request: "message",
    userId: "u-1",
  });
  store.ingestLine("main", line);
  assert.equal(store.records.length, 1);
  assert.equal(store.messages.length, 0);
  assert.equal(store.lines.length, 1);
  assert.equal(store.lines[0].raw, line);
  assert.equal(store.lines[0].arrangement, "main");
  assert.equal(typeof store.lines[0].at, "number");
});

test("every non-empty line is kept in lines, parsed or not", () => {
  const store = new RecordStore();
  store.ingestLine("noise", "not json at all");
  store.ingestLine(
    "noise",
    JSON.stringify({ hello: "world", nested: { list: ["x", 2, true] } }),
  );
  store.ingestLine(
    "main",
    JSON.stringify({ status: 200, outcome: "completed" }),
  );
  store.ingestLine("main", "   ");
  assert.equal(store.lines.length, 3);
  assert.equal(store.lines[0].raw, "not json at all");
  assert.equal(store.lines[0].arrangement, "noise");
  assert.equal(typeof store.lines[0].at, "number");
  assert.deepEqual(store.lines[0].decoded, []);
  assert.ok(store.lines[1].decoded.includes("hello"));
  assert.ok(store.lines[1].decoded.includes("world"));
  assert.ok(store.lines[1].decoded.includes("nested"));
  assert.ok(store.lines[1].decoded.includes("list"));
  assert.ok(store.lines[1].decoded.includes("x"));
  assert.equal(store.records.length, 1);
});

test("present finds raw text and decoded values and keys", () => {
  const store = new RecordStore();
  store.ingestLine("main", "plain line alpha");
  assert.equal(present("alpha", store.lines), true);
  assert.equal(present("missing", store.lines), false);

  const escaped = new RecordStore();
  escaped.ingestLine("main", '{"nested":{"caf\\u00e9":"one\\ntwo"}}');
  assert.equal(present("café", escaped.lines), true);
  assert.equal(present("one\ntwo", escaped.lines), true);

  const key = new RecordStore();
  key.ingestLine("main", '{"caf\\u00e9":"value"}');
  assert.equal(present("café", key.lines), true);
});

test("a line over maxLineBytes is dropped and sets truncated", () => {
  const store = new RecordStore({ maxLineBytes: 20 });
  store.ingestLine(
    "main",
    JSON.stringify({ status: 200, outcome: "completed-with-long" }),
  );
  assert.equal(store.lines.length, 0);
  assert.equal(store.records.length, 0);
  assert.equal(store.truncated, true);
});

test("a record line past the total limit is dropped and sets truncated", () => {
  const first = JSON.stringify({ status: 200, outcome: "ok" });
  const store = new RecordStore({ maxTotalBytes: first.length });
  store.ingestLine("main", first);
  assert.equal(store.records.length, 1);
  store.ingestLine("main", JSON.stringify({ status: 201, outcome: "no" }));
  assert.equal(store.records.length, 1);
  assert.equal(store.truncated, true);
});

test("an over-long partial in ingestChunk sets truncated", () => {
  const store = new RecordStore({ maxLineBytes: 10 });
  store.ingestChunk("main", "x".repeat(11));
  assert.equal(store.truncated, true);
  assert.equal(store.lines.length, 0);
  store.ingestChunk("main", "more\n");
  assert.equal(store.lines.length, 0);
});

test("non-record lines count against their own total and leave the record total", () => {
  const record = JSON.stringify({ status: 200, outcome: "ok" });
  const store = new RecordStore({ maxTotalBytes: record.length });
  for (let i = 0; i < 10; i++) store.ingestLine("main", `noise line ${i}`);
  assert.equal(store.truncated, true);
  const keptNoise = store.lines.length;
  assert.ok(keptNoise > 0);
  store.ingestLine("main", record);
  assert.equal(store.records.length, 1);
  assert.equal(store.messages.length, 0);
  assert.equal(store.lines.length, keptNoise + 1);
});
