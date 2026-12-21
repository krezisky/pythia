import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { ChatMessage } from "../src/llm";
import { SessionFile } from "../src/session-file";

let dir: string;
let fixtureId = 0;

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "pythia-session-test-"));
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

const turn = (n: string): ChatMessage[] => [
  { role: "user", content: `q${n}` },
  {
    role: "assistant",
    content: null,
    tool_calls: [
      {
        id: `call_${n}`,
        type: "function",
        function: { name: "read", arguments: JSON.stringify({ path: "a.txt" }) },
      },
    ],
  },
  { role: "tool", tool_call_id: `call_${n}`, content: "file body" },
  { role: "assistant", content: `a${n}` },
];

const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const header = (cwd = "/work", version = 1) =>
  line({ type: "session", version, cwd, createdAt: "2025-01-02T03:04:05.000Z" });
const messages = (entries: readonly ChatMessage[]) =>
  entries.map((message) => line({ type: "message", ...message })).join("");

/** Writes a fixture file and opens it through SessionFile. */
async function openFixture(content: string, cwd = "/work") {
  const filePath = path.join(dir, `fixture-${fixtureId++}.jsonl`);
  await writeFile(filePath, content, "utf8");
  return SessionFile.open(filePath, { cwd });
}

describe("session file format", () => {
  it("round-trips the header and complete turns", async () => {
    const { cwd, turns } = await openFixture(header("/work/project") + messages(turn("1")));
    assert.equal(cwd, "/work/project");
    assert.deepEqual(turns, turn("1"));

    // Saving through the class writes the same format, without a system message.
    const outPath = path.join(dir, "saved.jsonl");
    const { file: writer } = await SessionFile.open(outPath, { cwd: "/work/project" });
    await writer.save(turn("1"));
    const text = await readFile(outPath, "utf8");
    const lines = text.trimEnd().split("\n");
    assert.equal(lines.length, 1 + turn("1").length);
    const savedHeader = JSON.parse(lines[0] ?? "") as Record<string, unknown>;
    assert.equal(savedHeader.type, "session");
    assert.equal(savedHeader.version, 1);
    assert.equal(savedHeader.cwd, "/work/project");
    assert.equal(typeof savedHeader.createdAt, "string");
    assert.deepEqual(
      lines.slice(1).map((l) => JSON.parse(l)),
      turn("1").map((message) => ({ type: "message", ...message })),
    );
  });

  it("never persists a system message and leaves the file untouched", async () => {
    const filePath = path.join(dir, "system.jsonl");
    const { file } = await SessionFile.open(filePath, { cwd: "/work" });
    await assert.rejects(file.save([{ role: "system", content: "prompt" }]), /system message/);
    await assert.rejects(readFile(filePath, "utf8"), { code: "ENOENT" });
  });

  it("ignores unknown entry types", async () => {
    const content =
      header() +
      messages(turn("1").slice(0, 2)) +
      line({ type: "usage", kind: "turn", totalTokens: 42 }) +
      messages(turn("1").slice(2));
    const { turns } = await openFixture(content);
    assert.deepEqual(turns, turn("1"));
  });

  it("ignores a truncated final line from an interrupted append", async () => {
    const content =
      header() + messages(turn("1")) + '{"type":"message","role":"user","content":"half-writ';
    const { turns } = await openFixture(content);
    assert.deepEqual(turns, turn("1"));
  });

  it("drops a trailing partial turn with no final answer", async () => {
    const partial: ChatMessage[] = [
      { role: "user", content: "q2" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_2",
            type: "function",
            function: { name: "read", arguments: JSON.stringify({ path: "a.txt" }) },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_2", content: "output" },
    ];

    const withPrior = await openFixture(header() + messages(turn("1")) + messages(partial));
    assert.deepEqual(withPrior.turns, turn("1"));

    const onlyPartial = await openFixture(header() + messages(partial));
    assert.deepEqual(onlyPartial.turns, []);
  });

  it("rejects a system message recorded in the file", async () => {
    const content = header() + line({ type: "message", role: "system", content: "prompt" });
    await assert.rejects(openFixture(content), /system message/);
  });

  it("rejects missing headers, bad versions, and malformed entries", async () => {
    await assert.rejects(openFixture(`{"type":"message"}\n`), /missing session header/);
    await assert.rejects(openFixture(header("/work", 2)), /Unsupported session file version/);
    await assert.rejects(
      openFixture(header() + line({ type: "message", role: "user", content: 42 })),
      /Invalid user message/,
    );
    await assert.rejects(
      openFixture(
        header() +
          line({
            type: "message",
            role: "assistant",
            content: null,
            tool_calls: [{ id: "x", type: "function", function: { name: "read" } }],
          }),
      ),
      /Invalid tool call/,
    );
  });
});

describe("SessionFile", () => {
  it("treats a missing or empty file as a new session", async () => {
    const missing = path.join(dir, "missing.jsonl");
    const opened = await SessionFile.open(missing, { cwd: "/work" });
    assert.equal(opened.cwd, "/work");
    assert.deepEqual(opened.turns, []);
    await assert.rejects(readFile(missing, "utf8"), { code: "ENOENT" });

    const empty = path.join(dir, "empty.jsonl");
    await writeFile(empty, "", "utf8");
    const reopened = await SessionFile.open(empty, { cwd: "/work" });
    assert.deepEqual(reopened.turns, []);
  });

  it("creates the file only on the first save and appends only new turns", async () => {
    const filePath = path.join(dir, "nested", "log.jsonl");
    const { file, cwd, turns } = await SessionFile.open(filePath, { cwd: "/work" });
    assert.equal(cwd, "/work");
    assert.deepEqual(turns, []);
    await assert.rejects(readFile(filePath, "utf8"), { code: "ENOENT" });

    await file.save([]);
    await assert.rejects(readFile(filePath, "utf8"), { code: "ENOENT" });

    const first = turn("1");
    await file.save(first);
    await file.save(first);
    const both = [...first, ...turn("2")];
    await file.save(both);

    const lines = (await readFile(filePath, "utf8")).trimEnd().split("\n");
    assert.equal(lines.length, 1 + both.length, "only the new turn is appended on the second save");

    const loaded = await SessionFile.open(filePath, { cwd: "/work" });
    assert.equal(loaded.cwd, "/work");
    assert.deepEqual(loaded.turns, both);
  });

  it("restores the persisted turn count so saving appends only the new delta", async () => {
    const filePath = path.join(dir, "resume.jsonl");
    const { file: writer } = await SessionFile.open(filePath, { cwd: "/work" });
    await writer.save(turn("1"));

    const { file, cwd, turns } = await SessionFile.open(filePath, { cwd: "/work" });
    assert.equal(cwd, "/work");
    assert.deepEqual(turns, turn("1"));

    await file.save(turn("1"));
    await file.save([...turn("1"), ...turn("2")]);

    const loaded = await SessionFile.open(filePath, { cwd: "/work" });
    assert.deepEqual(loaded.turns, [...turn("1"), ...turn("2")]);
  });

  it("uses the stored cwd and rejects a conflicting explicit cwd", async () => {
    const filePath = path.join(dir, "cwd.jsonl");
    const { file } = await SessionFile.open(filePath, { cwd: "/stored" });
    await file.save(turn("1"));

    const reopened = await SessionFile.open(filePath, { cwd: "/elsewhere" });
    assert.equal(reopened.cwd, "/stored");

    await assert.rejects(
      SessionFile.open(filePath, { cwd: "/elsewhere", cwdExplicit: true }),
      /created in \/stored/,
    );
  });
});
