import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { executeTool, toolDefinitions } from "../src/tools";

let cwd: string;

before(async () => {
  cwd = await mkdtemp(path.join(os.tmpdir(), "simple-agent-test-"));
});

after(async () => {
  await rm(cwd, { recursive: true, force: true });
});

const run = (name: string, args: unknown) =>
  executeTool(name, typeof args === "string" ? args : JSON.stringify(args), { cwd });

describe("tool definitions", () => {
  it("exposes read, write, edit, bash with object schemas", () => {
    const names = toolDefinitions.map((t) => t.function.name);
    assert.deepEqual(names, ["read", "write", "edit", "bash"]);
    for (const tool of toolDefinitions) {
      assert.equal(tool.function.parameters.type, "object");
    }
  });
});

describe("write and read", () => {
  it("writes files, creating parent directories", async () => {
    const res = await run("write", { path: "nested/dir/a.txt", content: "one\ntwo\nthree\n" });
    assert.equal(res.isError, false);
    assert.match(res.content, /Wrote 14 bytes to nested\/dir\/a\.txt/);
  });

  it("reads a whole file without counting the trailing newline as a line", async () => {
    const res = await run("read", { path: "nested/dir/a.txt" });
    assert.equal(res.isError, false);
    assert.equal(res.content, "1| one\n2| two\n3| three");
  });

  it("reads an offset/limit slice and reports truncation", async () => {
    const res = await run("read", { path: "nested/dir/a.txt", offset: 2, limit: 1 });
    assert.equal(res.content, "2| two\n\n[truncated: showing lines 2-2 of 3. Use offset to read further.]");
  });

  it("handles empty files, missing files, directories, and binary files", async () => {
    await run("write", { path: "empty.txt", content: "" });
    assert.equal((await run("read", { path: "empty.txt" })).content, "[empty file]");

    const missing = await run("read", { path: "missing.txt" });
    assert.equal(missing.isError, true);
    assert.match(missing.content, /file not found: missing\.txt/);

    const dir = await run("read", { path: "nested" });
    assert.equal(dir.isError, true);
    assert.match(dir.content, /nested is a directory/);

    await run("write", { path: "bin.dat", content: "abc\0def" });
    const binary = await run("read", { path: "bin.dat" });
    assert.equal(binary.isError, true);
    assert.match(binary.content, /binary file/);
  });

  it("rejects paths outside the working directory", async () => {
    const res = await run("read", { path: "../outside.txt" });
    assert.equal(res.isError, true);
    assert.match(res.content, /outside the working directory/);
  });
});

describe("edit", () => {
  it("replaces a unique snippet", async () => {
    await run("write", { path: "edit.txt", content: "alpha\nbeta\ngamma\n" });
    const res = await run("edit", { path: "edit.txt", oldText: "beta", newText: "BETA" });
    assert.equal(res.isError, false);
    assert.equal((await run("read", { path: "edit.txt" })).content, "1| alpha\n2| BETA\n3| gamma");
  });

  it("fails when oldText is missing or ambiguous", async () => {
    const missing = await run("edit", { path: "edit.txt", oldText: "nope", newText: "x" });
    assert.equal(missing.isError, true);
    assert.match(missing.content, /oldText was not found/);

    await run("write", { path: "dup.txt", content: "aa aa\n" });
    const dup = await run("edit", { path: "dup.txt", oldText: "aa", newText: "bb" });
    assert.equal(dup.isError, true);
    assert.match(dup.content, /oldText occurs 2 times/);
  });

  it("treats identical oldText/newText as a no-op", async () => {
    const res = await run("edit", { path: "edit.txt", oldText: "alpha", newText: "alpha" });
    assert.equal(res.isError, false);
    assert.match(res.content, /No change/);
  });
});

describe("bash", () => {
  it("runs in the working directory and returns stdout", async () => {
    const res = await run("bash", { command: "pwd; echo hello" });
    assert.equal(res.isError, false);
    // bash's pwd resolves symlinks (e.g. /var -> /private/var on macOS).
    assert.equal(res.content, `${await realpath(cwd)}\nhello`);
  });

  it("reports stderr and non-zero exit codes as errors", async () => {
    const res = await run("bash", { command: "echo out; echo err >&2; exit 3" });
    assert.equal(res.isError, true);
    assert.match(res.content, /^out/);
    assert.match(res.content, /\[stderr\]\nerr/);
    assert.match(res.content, /\[exit code: 3\]/);
  });

  it("kills commands that exceed their timeout", async () => {
    const res = await run("bash", { command: "sleep 2", timeout: 200 });
    assert.equal(res.isError, true);
    assert.match(res.content, /timed out after 200ms/);
  });
});

describe("argument validation", () => {
  it("returns errors (not throws) for bad arguments and unknown tools", async () => {
    const badJson = await run("bash", "{not json");
    assert.equal(badJson.isError, true);
    assert.match(badJson.content, /invalid JSON arguments/);

    const missing = await run("read", {});
    assert.equal(missing.isError, true);
    assert.match(missing.content, /"path" must be a string/);

    const unknown = await run("nope", {});
    assert.equal(unknown.isError, true);
    assert.match(unknown.content, /unknown tool "nope"/);
  });
});
