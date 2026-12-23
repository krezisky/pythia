import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export interface StubBinaryOutput {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
}

export interface StubRun {
  args: string[];
  cwd: string;
}

/** Run a test with a stub executable named `name` prepended to PATH. */
export async function withStubBinary(
  root: string,
  name: string,
  output: StubBinaryOutput,
  body: (getRun: () => Promise<StubRun>) => Promise<void>,
): Promise<void> {
  const originalPath = process.env.PATH ?? "";
  const dir = await mkdtemp(path.join(root, "bin-"));
  const argsFile = path.join(dir, "args.txt");
  const pwdFile = path.join(dir, "pwd.txt");
  const stdoutFile = path.join(dir, "stdout.txt");
  const stderrFile = path.join(dir, "stderr.txt");
  await writeFile(argsFile, "");
  await writeFile(pwdFile, "");
  await writeFile(stdoutFile, output.stdout ?? "");
  await writeFile(stderrFile, output.stderr ?? "");
  const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
  const script =
    [
      "#!/bin/sh",
      `printf '%s\\n' "$@" > ${quote(argsFile)}`,
      `pwd > ${quote(pwdFile)}`,
      `/bin/cat ${quote(stdoutFile)}`,
      `/bin/cat ${quote(stderrFile)} >&2`,
      `exit ${output.exitCode ?? 0}`,
    ].join("\n") + "\n";
  const binary = path.join(dir, name);
  await writeFile(binary, script, { mode: 0o755 });
  await chmod(binary, 0o755);
  process.env.PATH = `${dir}${path.delimiter}${originalPath}`;
  try {
    await body(async () => {
      const rawArgs = await readFile(argsFile, "utf8");
      const args = rawArgs.split("\n");
      if (args[args.length - 1] === "") args.pop();
      const cwd = (await readFile(pwdFile, "utf8")).trim();
      return { args, cwd };
    });
  } finally {
    process.env.PATH = originalPath;
    await rm(dir, { recursive: true, force: true });
  }
}

/** Run a test with an empty PATH so no external binary is found. */
export async function withEmptyPath(root: string, body: () => Promise<void>): Promise<void> {
  const originalPath = process.env.PATH ?? "";
  const dir = await mkdtemp(path.join(root, "empty-bin-"));
  process.env.PATH = dir;
  try {
    await body();
  } finally {
    process.env.PATH = originalPath;
  }
}
