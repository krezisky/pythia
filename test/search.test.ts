import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  createFindCollector,
  createGrepCollector,
  searchFind,
  searchGrep,
} from "../src/search";
import { withEmptyPath, withStubBinary } from "./stub-bin";

let root: string;

before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "pythia-search-test-"));
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

const rgMatch = (file: string, lineNumber: number, text: string) =>
  JSON.stringify({
    type: "match",
    data: { path: { text: file }, line_number: lineNumber, lines: { text: `${text}\n` } },
  });

const rgContext = (file: string, lineNumber: number, text: string) =>
  JSON.stringify({
    type: "context",
    data: { path: { text: file }, line_number: lineNumber, lines: { text: `${text}\n` } },
  });

describe("collectors", () => {
  it("grep collector stops after the trailing context window of the last allowed match", () => {
    const event = (type: string, line: number, text: string) =>
      JSON.stringify({
        type,
        data: { path: { text: "/repo/a.ts" }, line_number: line, lines: { text: `${text}\n` } },
      });

    const collector = createGrepCollector({ cwd: "/repo", runCwd: "/repo", limit: 1, context: 1 });
    assert.equal(collector.accept(event("match", 1, "one")), undefined);
    assert.equal(collector.accept(event("context", 2, "after")), undefined);
    assert.equal(collector.accept(event("match", 3, "two")), "stop");

    const result = collector.result();
    assert.equal(result.text, "a.ts:1: one\na.ts-2- after");
    assert.deepEqual(result.notices, [
      "1 matches limit reached. Use limit=2 for more, or refine pattern",
    ]);
  });

  it("collectors ignore malformed or irrelevant lines and report empty results", () => {
    const grep = createGrepCollector({ cwd: "/repo", runCwd: "/repo", limit: 10, context: 0 });
    assert.equal(grep.accept("not json"), undefined);
    assert.equal(grep.accept(JSON.stringify({ type: "begin" })), undefined);
    assert.equal(grep.result().text, "No matches found");

    const find = createFindCollector({ cwd: "/repo", directory: "/repo", limit: 10 });
    assert.equal(find.accept("  "), undefined);
    assert.equal(find.result().text, "No files found matching pattern");
  });

  it("find collector sorts stored results and stops past the limit", () => {
    const collector = createFindCollector({
      cwd: "/repo",
      directory: "/repo/sub",
      limit: 2,
    });
    assert.equal(collector.accept("/repo/sub/c.ts"), undefined);
    assert.equal(collector.accept("/repo/sub/a.ts"), undefined);
    assert.equal(collector.accept("/repo/sub/b.ts"), "stop");

    const result = collector.result();
    assert.equal(result.text, "sub/a.ts\nsub/c.ts");
    assert.deepEqual(result.notices, [
      "2 results limit reached. Use limit=4 for more, or refine pattern",
    ]);
  });
});

describe("searchGrep", () => {
  it("runs rg with the expected flags and formats matches and context", async () => {
    const project = await mkdtemp(path.join(root, "grep-"));
    const target = path.join(project, "src");
    await mkdir(target);
    const base64Line = Buffer.from("needle bytes\n").toString("base64");
    const stdout =
      [
        rgMatch("./a.ts", 2, "needle here"),
        rgContext("./a.ts", 3, "after"),
        JSON.stringify({
          type: "match",
          data: {
            path: { text: "./b.ts" },
            line_number: 5,
            lines: { bytes: base64Line },
          },
        }),
      ].join("\n") + "\n";

    await withStubBinary(project, "rg", { stdout }, async (getRun) => {
      const result = await searchGrep({
        cwd: project,
        target,
        targetIsDirectory: true,
        pattern: "needle",
        glob: "./**/*.ts",
        ignoreCase: true,
        literal: true,
        context: 1,
        limit: 10,
      });
      const run = await getRun();
      assert.deepEqual(run.args, [
        "--no-config",
        "--json",
        "--line-number",
        "--color=never",
        "--hidden",
        "--ignore-case",
        "--fixed-strings",
        "--glob",
        "**/*.ts",
        "--context",
        "1",
        "--",
        "needle",
        ".",
      ]);
      assert.equal(await realpath(run.cwd), await realpath(target));
      assert.equal(
        result.text,
        "src/a.ts:2: needle here\nsrc/a.ts-3- after\nsrc/b.ts:5: needle bytes",
      );
      assert.deepEqual(result.notices, []);
    });
  });

  it("searches a single file target from the working directory", async () => {
    const project = await mkdtemp(path.join(root, "grep-file-"));
    const target = path.join(project, "a.txt");
    await withStubBinary(
      project,
      "rg",
      { stdout: `${rgMatch(target, 1, "hit")}\n` },
      async (getRun) => {
        const result = await searchGrep({
          cwd: project,
          target,
          targetIsDirectory: false,
          pattern: "hit",
        });
        const run = await getRun();
        assert.deepEqual(run.args.slice(-3), ["--", "hit", target]);
        assert.equal(await realpath(run.cwd), await realpath(project));
        assert.equal(result.text, "a.txt:1: hit");
      },
    );
  });

  it("stops at the match limit but keeps trailing context for the last match", async () => {
    const project = await mkdtemp(path.join(root, "grep-limit-"));
    const target = path.join(project, "src");
    await mkdir(target);
    const stdout =
      [
        rgMatch("./a.ts", 1, "one"),
        rgContext("./a.ts", 2, "after one"),
        rgMatch("./a.ts", 3, "two"),
        rgContext("./a.ts", 4, "after two"),
      ].join("\n") + "\n";

    await withStubBinary(project, "rg", { stdout }, async () => {
      const result = await searchGrep({
        cwd: project,
        target,
        targetIsDirectory: true,
        pattern: "o",
        context: 1,
        limit: 1,
      });
      assert.equal(result.text, "src/a.ts:1: one\nsrc/a.ts-2- after one");
      assert.deepEqual(result.notices, [
        "1 matches limit reached. Use limit=2 for more, or refine pattern",
      ]);
    });
  });

  it("returns 'No matches found' for exit code 1 and errors for other failures", async () => {
    const project = await mkdtemp(path.join(root, "grep-exit-"));
    const target = path.join(project, "src");
    await mkdir(target);

    await withStubBinary(project, "rg", { exitCode: 1 }, async () => {
      const result = await searchGrep({
        cwd: project,
        target,
        targetIsDirectory: true,
        pattern: "nope",
      });
      assert.equal(result.text, "No matches found");
      assert.deepEqual(result.notices, []);
    });

    await withStubBinary(
      project,
      "rg",
      { stderr: "regex parse error: unclosed group\n", exitCode: 2 },
      async () => {
        await assert.rejects(
          () =>
            searchGrep({
              cwd: project,
              target,
              targetIsDirectory: true,
              pattern: "(",
            }),
          /regex parse error/,
        );
      },
    );
  });

  it("truncates long matching lines with a notice", async () => {
    const project = await mkdtemp(path.join(root, "grep-long-"));
    const target = path.join(project, "src");
    await mkdir(target);
    const longLine = "x".repeat(600);
    const stdout = `${rgMatch("./a.ts", 1, longLine)}\n`;

    await withStubBinary(project, "rg", { stdout }, async () => {
      const result = await searchGrep({
        cwd: project,
        target,
        targetIsDirectory: true,
        pattern: "x",
      });
      assert.equal(result.text, `src/a.ts:1: ${"x".repeat(500)}... [truncated]`);
      assert.deepEqual(result.notices, [
        "Some lines truncated to 500 chars. Use read tool to see full lines",
      ]);
    });
  });

  it("reports a clear error when ripgrep is missing", async () => {
    const project = await mkdtemp(path.join(root, "grep-missing-"));
    const target = path.join(project, "src");
    await mkdir(target);
    await withEmptyPath(project, async () => {
      await assert.rejects(
        () =>
          searchGrep({
            cwd: project,
            target,
            targetIsDirectory: true,
            pattern: "x",
          }),
        /ripgrep \(rg\) is not installed or not on PATH/,
      );
    });
  });
});

describe("searchFind", () => {
  it("builds fd path-pattern arguments and relativizes/sorts results", async () => {
    const project = await mkdtemp(path.join(root, "find-"));
    const searchDir = path.join(project, "sub");
    await mkdir(searchDir);
    const stdout = `${path.join(searchDir, "b.ts")}\n${path.join(searchDir, "a.ts")}\n`;

    await withStubBinary(project, "fd", { stdout }, async (getRun) => {
      const result = await searchFind({
        cwd: project,
        directory: searchDir,
        pattern: "./src/*.ts",
        limit: 5,
      });
      const run = await getRun();
      assert.deepEqual(run.args, [
        "--color=never",
        "--hidden",
        "--no-require-git",
        "--glob",
        "--max-results",
        "6",
        "--full-path",
        "--ignore-case",
        "--",
        `${searchDir}/src/*.ts`,
        searchDir,
      ]);
      assert.equal(result.text, "sub/a.ts\nsub/b.ts");
      assert.deepEqual(result.notices, []);
    });
  });

  it("leaves basename patterns unanchored", async () => {
    const project = await mkdtemp(path.join(root, "find-basename-"));
    const searchDir = path.join(project, "sub");
    await mkdir(searchDir);

    await withStubBinary(project, "fd", { stdout: "" }, async (getRun) => {
      const result = await searchFind({
        cwd: project,
        directory: searchDir,
        pattern: "*.TS",
      });
      const run = await getRun();
      assert.ok(!run.args.includes("--full-path"));
      assert.ok(!run.args.includes("--ignore-case"));
      assert.deepEqual(run.args.slice(-3), ["--", "*.TS", searchDir]);
      assert.equal(result.text, "No files found matching pattern");
    });
  });

  it("reports the result limit and caps oversized output", async () => {
    const project = await mkdtemp(path.join(root, "find-limit-"));
    const searchDir = path.join(project, "sub");
    await mkdir(searchDir);

    const three = ["c.ts", "a.ts", "b.ts"]
      .map((name) => path.join(searchDir, name))
      .join("\n") + "\n";
    await withStubBinary(project, "fd", { stdout: three }, async () => {
      const result = await searchFind({
        cwd: project,
        directory: searchDir,
        pattern: "*.ts",
        limit: 2,
      });
      assert.equal(result.text, "sub/a.ts\nsub/c.ts");
      assert.deepEqual(result.notices, [
        "2 results limit reached. Use limit=4 for more, or refine pattern",
      ]);
    });

    const many = Array.from({ length: 1000 }, (_, i) =>
      path.join(searchDir, `${"a".repeat(50)}${String(i).padStart(4, "0")}.ts`),
    ).join("\n") + "\n";
    await withStubBinary(project, "fd", { stdout: many }, async () => {
      const result = await searchFind({
        cwd: project,
        directory: searchDir,
        pattern: "*.ts",
        limit: 1000,
      });
      assert.ok(result.text.split("\n").length < 1000);
      assert.ok(result.notices.includes("50KB output limit reached"));
    });
  });

  it("reports fd failures and a missing binary", async () => {
    const project = await mkdtemp(path.join(root, "find-error-"));
    const searchDir = path.join(project, "sub");
    await mkdir(searchDir);

    await withStubBinary(project, "fd", { stderr: "boom\n", exitCode: 1 }, async () => {
      await assert.rejects(
        () => searchFind({ cwd: project, directory: searchDir, pattern: "*.ts" }),
        /boom/,
      );
    });

    await withEmptyPath(project, async () => {
      await assert.rejects(
        () => searchFind({ cwd: project, directory: searchDir, pattern: "*.ts" }),
        /fd is not installed or not on PATH/,
      );
    });
  });
});
