import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { executeTool, toolDefinitions } from "../src/tools";
import { withEmptyPath, withStubBinary } from "./stub-bin";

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
  it("exposes read, write, edit, bash, grep, find, ls with object schemas", () => {
    const names = toolDefinitions.map((t) => t.function.name);
    assert.deepEqual(names, ["read", "write", "edit", "bash", "grep", "find", "ls"]);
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

describe("grep and find tools", () => {
  it("runs grep and formats results relative to the working directory", async () => {
    await mkdir(path.join(cwd, "search-project", "src"), { recursive: true });
    const match = JSON.stringify({
      type: "match",
      data: { path: { text: "./a.ts" }, line_number: 1, lines: { text: "hello world\n" } },
    });
    await withStubBinary(cwd, "rg", { stdout: `${match}\n` }, async (getRun) => {
      const res = await run("grep", {
        pattern: "hello",
        path: "search-project/src",
        glob: "*.ts",
        ignoreCase: true,
        literal: false,
        context: 0,
        limit: 10,
      });
      assert.equal(res.isError, false);
      assert.equal(res.content, "search-project/src/a.ts:1: hello world");
      const { args } = await getRun();
      assert.deepEqual(args.slice(0, 5), [
        "--no-config",
        "--json",
        "--line-number",
        "--color=never",
        "--hidden",
      ]);
      assert.ok(args.includes("--ignore-case"));
      assert.ok(!args.includes("--fixed-strings"));
      assert.deepEqual(args.slice(-3), ["--", "hello", "."]);
    });
  });

  it("validates grep arguments and reports missing binaries", async () => {
    const outside = await run("grep", { pattern: "x", path: "../outside" });
    assert.equal(outside.isError, true);
    assert.match(outside.content, /outside the working directory/);

    const badGlob = await run("grep", { pattern: "x", glob: 3 });
    assert.equal(badGlob.isError, true);
    assert.match(badGlob.content, /"glob" must be a string/);

    const badContext = await run("grep", { pattern: "x", context: -1 });
    assert.equal(badContext.isError, true);
    assert.match(badContext.content, /"context" must be a non-negative integer/);

    const badLimit = await run("grep", { pattern: "x", limit: 0 });
    assert.equal(badLimit.isError, true);
    assert.match(badLimit.content, /"limit" must be a positive integer/);

    await withEmptyPath(cwd, async () => {
      const missing = await run("grep", { pattern: "x" });
      assert.equal(missing.isError, true);
      assert.match(missing.content, /ripgrep \(rg\) is not installed or not on PATH/);
    });
  });

  it("runs find and validates its path", async () => {
    const dir = path.join(cwd, "find-project");
    await mkdir(dir, { recursive: true });
    await withStubBinary(cwd, "fd", { stdout: `${path.join(dir, "b.ts")}\n${path.join(dir, "a.ts")}\n` }, async (getRun) => {
      const res = await run("find", { pattern: "*.ts", path: "find-project" });
      assert.equal(res.isError, false);
      assert.equal(res.content, "find-project/a.ts\nfind-project/b.ts");
      const { args } = await getRun();
      assert.deepEqual(args.slice(-3), ["--", "*.ts", dir]);
    });

    await run("write", { path: "find-file.txt", content: "x" });
    const notDir = await run("find", { pattern: "*.ts", path: "find-file.txt" });
    assert.equal(notDir.isError, true);
    assert.match(notDir.content, /not a directory: find-file\.txt/);

    const missing = await run("find", { pattern: "*.ts", path: "no-such-dir" });
    assert.equal(missing.isError, true);
    assert.match(missing.content, /path not found: no-such-dir/);

    const outside = await run("find", { pattern: "*.ts", path: "../outside" });
    assert.equal(outside.isError, true);
    assert.match(outside.content, /outside the working directory/);

    await withEmptyPath(cwd, async () => {
      const res = await run("find", { pattern: "*.ts", path: "find-project" });
      assert.equal(res.isError, true);
      assert.match(res.content, /fd is not installed or not on PATH/);
    });
  });
});

describe("ls", () => {
  it("lists directories alphabetically with a slash suffix and dotfiles", async () => {
    const dir = path.join(cwd, "ls-project");
    await run("write", { path: "ls-project/a.txt", content: "a" });
    await run("write", { path: "ls-project/b.txt", content: "b" });
    await run("write", { path: "ls-project/Zeta", content: "z" });
    await run("write", { path: "ls-project/.hidden", content: "h" });
    await mkdir(path.join(dir, "sub"));

    const res = await run("ls", { path: "ls-project" });
    assert.equal(res.isError, false);
    assert.equal(res.content, ".hidden\na.txt\nb.txt\nsub/\nZeta");
  });

  it("reports entry limits, empty directories, and bad paths", async () => {
    await run("write", { path: "ls-limit/a.txt", content: "a" });
    await run("write", { path: "ls-limit/b.txt", content: "b" });
    await run("write", { path: "ls-limit/c.txt", content: "c" });
    const limited = await run("ls", { path: "ls-limit", limit: 2 });
    assert.equal(limited.isError, false);
    assert.equal(
      limited.content,
      "a.txt\nb.txt\n\n[2 entries limit reached. Use limit=4 for more]",
    );

    await mkdir(path.join(cwd, "ls-empty"), { recursive: true });
    assert.equal((await run("ls", { path: "ls-empty" })).content, "(empty directory)");

    const missing = await run("ls", { path: "no-such-dir" });
    assert.equal(missing.isError, true);
    assert.match(missing.content, /path not found: no-such-dir/);

    const notDir = await run("ls", { path: "ls-limit/a.txt" });
    assert.equal(notDir.isError, true);
    assert.match(notDir.content, /not a directory: ls-limit\/a\.txt/);

    const outside = await run("ls", { path: "../outside" });
    assert.equal(outside.isError, true);
    assert.match(outside.content, /outside the working directory/);
  });

  it("defaults to the working directory", async () => {
    const res = await run("ls", {});
    assert.equal(res.isError, false);
    assert.ok(res.content.split("\n").includes("ls-project/"));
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
