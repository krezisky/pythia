import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Session, type AgentEvent, type ConfirmRequest } from "../src/agent";
import type { ChatMessage } from "../src/llm";

let cwd: string;

before(async () => {
  cwd = await mkdtemp(path.join(os.tmpdir(), "pythia-agent-test-"));
});

const cleanups: Array<() => Promise<void>> = [];
after(async () => {
  await rm(cwd, { recursive: true, force: true });
  await Promise.all(cleanups.map((cleanup) => cleanup()));
});

interface ScriptedServer {
  baseUrl: string;
  requests: Array<ChatMessage[]>;
}

type Reply = { status?: number; body: unknown };

/** Serves the scripted replies in order, one per request. */
async function startServer(replies: Reply[]): Promise<ScriptedServer> {
  const requests: Array<ChatMessage[]> = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (raw += chunk));
    req.on("end", () => {
      const body = JSON.parse(raw) as { messages: ChatMessage[] };
      requests.push(body.messages);
      const reply = replies[requests.length - 1] ?? { body: textReply("(unscripted)") };
      res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  return { baseUrl: `http://127.0.0.1:${port}/v1`, requests };
}

const textReply = (content: string) => ({
  choices: [{ finish_reason: "stop", message: { content } }],
});

const toolCallReply = (name: string, args: Record<string, unknown>) => ({
  choices: [
    {
      finish_reason: "tool_calls",
      message: {
        content: null,
        tool_calls: [
          { id: "call_1", type: "function", function: { name, arguments: JSON.stringify(args) } },
        ],
      },
    },
  ],
});

const session = (server: ScriptedServer, maxSteps?: number) =>
  new Session({ cwd, model: "test-model", baseUrl: server.baseUrl, apiKey: "test-key", maxSteps });

const roles = (messages: readonly ChatMessage[]) => messages.map((m) => m.role);

describe("Session transcripts", () => {
  it("starts with a single system prompt and appends each turn to it", async () => {
    const server = await startServer([{ body: textReply("first answer") }, { body: textReply("second answer") }]);
    const s = session(server);

    const first = await s.send("first question");
    assert.equal(first.text, "first answer");
    assert.deepEqual(roles(s.messages), ["system", "user", "assistant"]);

    const second = await s.send("second question");
    assert.equal(second.text, "second answer");
    assert.deepEqual(roles(s.messages), ["system", "user", "assistant", "user", "assistant"]);

    // Each request carries the whole transcript, with one system prompt at index 0.
    assert.deepEqual(roles(server.requests[1] ?? []), ["system", "user", "assistant", "user"]);
    assert.deepEqual(server.requests[1]?.[1], { role: "user", content: "first question" });
    assert.deepEqual(server.requests[1]?.[2], { role: "assistant", content: "first answer" });
    assert.deepEqual(server.requests[1]?.[3], { role: "user", content: "second question" });
    assert.equal(
      (server.requests[1] ?? []).filter((m) => m.role === "system").length,
      1,
      "system prompt must appear exactly once",
    );
  });

  it("keeps tool calls and their results in the transcript", async () => {
    const server = await startServer([
      { body: toolCallReply("write", { path: "a.txt", content: "hi" }) },
      { body: textReply("wrote it") },
      { body: textReply("ok") },
    ]);
    const s = session(server);

    await s.send("write a.txt");
    assert.deepEqual(roles(s.messages), ["system", "user", "assistant", "tool", "assistant"]);

    await s.send("thanks");
    assert.deepEqual(roles(server.requests[2] ?? []), [
      "system",
      "user",
      "assistant",
      "tool",
      "assistant",
      "user",
    ]);
  });

  it("restores turns with Session.from and rebuilds the system prompt", async () => {
    const server = await startServer([{ body: textReply("next answer") }]);
    const turns: ChatMessage[] = [
      { role: "user", content: "earlier question" },
      { role: "assistant", content: "earlier answer" },
    ];
    const s = Session.from(turns, {
      cwd,
      model: "test-model",
      baseUrl: server.baseUrl,
      apiKey: "test-key",
    });

    assert.deepEqual(roles(s.messages), ["system", "user", "assistant"]);
    assert.ok((s.messages[0]?.content ?? "").includes(cwd));

    const result = await s.send("next question");
    assert.equal(result.text, "next answer");
    assert.deepEqual(roles(server.requests[0] ?? []), ["system", "user", "assistant", "user"]);
    assert.equal(
      (server.requests[0] ?? []).filter((m) => m.role === "system").length,
      1,
      "restored session must contain exactly one system prompt",
    );
  });

  it("rejects system messages passed to Session.from", () => {
    const server = { baseUrl: "http://127.0.0.1:1/v1", requests: [] };
    assert.throws(
      () =>
        Session.from([{ role: "system", content: "prompt" }], {
          cwd,
          model: "test-model",
          baseUrl: server.baseUrl,
          apiKey: "test-key",
        }),
      /system message/,
    );
  });

  it("keeps separate sessions independent", async () => {
    const server = await startServer([{ body: textReply("answer one") }, { body: textReply("answer two") }]);
    const a = session(server);
    const b = session(server);

    await a.send("question for a");
    await b.send("question for b");

    assert.deepEqual(roles(a.messages), ["system", "user", "assistant"]);
    assert.deepEqual(roles(b.messages), ["system", "user", "assistant"]);
    assert.ok(!JSON.stringify(b.messages).includes("question for a"));
    assert.equal(roles(server.requests[1] ?? []).join(","), "system,user");
  });
});

describe("System prompt", () => {
  it("lists all seven tools and points at the search tools", () => {
    const s = new Session({ cwd, model: "test-model", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k" });
    const prompt = s.messages[0]?.content ?? "";
    assert.ok(prompt.includes("You have seven tools:"));
    for (const tool of ["read", "write", "edit", "bash", "grep", "find", "ls"]) {
      assert.ok(prompt.includes(`- ${tool}:`), `prompt should describe ${tool}`);
    }
    assert.ok(prompt.includes("Prefer find, grep, and ls over bash"));
  });
});

describe("Project instructions", () => {
  const tempDirs: string[] = [];
  const makeCwd = async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "pythia-instructions-test-"));
    tempDirs.push(dir);
    return dir;
  };
  after(async () => {
    await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });

  const promptFor = (dir: string) =>
    new Session({ cwd: dir, model: "test-model", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k" })
      .messages[0]?.content ?? "";

  it("includes AGENTS.md in the system prompt", async () => {
    const dir = await makeCwd();
    await writeFile(path.join(dir, "AGENTS.md"), "Use tabs, not spaces.\nRun npm test.\n", "utf8");

    const prompt = promptFor(dir);
    assert.ok(prompt.includes("Project instructions (from AGENTS.md):"));
    assert.ok(prompt.includes("Use tabs, not spaces.\nRun npm test."));
  });

  it("falls back to CLAUDE.md and prefers AGENTS.md when both exist", async () => {
    const dir = await makeCwd();
    await writeFile(path.join(dir, "CLAUDE.md"), "claude guidance", "utf8");
    assert.ok(promptFor(dir).includes("claude guidance"));

    await writeFile(path.join(dir, "AGENTS.md"), "agents guidance", "utf8");
    const prompt = promptFor(dir);
    assert.ok(prompt.includes("agents guidance"));
    assert.ok(!prompt.includes("claude guidance"));
  });

  it("ignores missing or empty instruction files", async () => {
    const dir = await makeCwd();
    assert.ok(!promptFor(dir).includes("Project instructions"));

    await writeFile(path.join(dir, "AGENTS.md"), "  \n", "utf8");
    assert.ok(!promptFor(dir).includes("Project instructions"));
  });

  it("truncates oversized instruction files", async () => {
    const dir = await makeCwd();
    await writeFile(path.join(dir, "AGENTS.md"), "x".repeat(25_000), "utf8");

    const prompt = promptFor(dir);
    assert.ok(prompt.includes("[5000 chars truncated]"));
  });

  it("rebuilds instructions into restored sessions", async () => {
    const server = await startServer([{ body: textReply("ok") }]);
    const dir = await makeCwd();
    await writeFile(path.join(dir, "AGENTS.md"), "restored guidance", "utf8");

    const s = Session.from([{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }], {
      cwd: dir,
      model: "test-model",
      baseUrl: server.baseUrl,
      apiKey: "k",
    });
    assert.ok((s.messages[0]?.content ?? "").includes("restored guidance"));
  });
});

describe("Session failure boundaries", () => {
  it("rolls back a turn that fails with an API error", async () => {
    const server = await startServer([
      { body: textReply("good answer") },
      { status: 400, body: { error: { message: "bad request" } } },
      { body: textReply("recovered") },
    ]);
    const s = session(server);

    await s.send("first");
    const before = structuredClone(s.messages);

    await assert.rejects(s.send("boom"), /bad request/);
    assert.deepEqual(s.messages, before, "a failed turn must not touch the transcript");

    await s.send("try again");
    const retry = server.requests[2] ?? [];
    assert.deepEqual(
      retry.map((m) => m.content ?? null),
      [retry[0]?.content, "first", "good answer", "try again"],
      "the failed prompt must not leak into the next request",
    );
  });

  it("rolls back a turn that hits the model's output limit", async () => {
    const server = await startServer([
      { body: { choices: [{ finish_reason: "length", message: { content: null } }] } },
    ]);
    const s = session(server);

    await assert.rejects(s.send("write an essay"), /output limit/);
    assert.deepEqual(roles(s.messages), ["system"]);
  });

  it("resets the max-steps budget on every turn", async () => {
    const server = await startServer([
      { body: toolCallReply("write", { path: "b.txt", content: "x" }) },
      { body: textReply("done") },
      { body: textReply("no tools this time") },
    ]);
    const s = session(server, 2);

    const first = await s.send("write b.txt");
    assert.equal(first.steps, 2);

    const second = await s.send("just answer");
    assert.equal(second.steps, 1);
    assert.equal(second.text, "no tools this time");
  });

  it("rolls back a turn that exhausts max steps, and the session stays usable", async () => {
    const server = await startServer([
      { body: toolCallReply("write", { path: "c.txt", content: "x" }) },
      { body: toolCallReply("write", { path: "d.txt", content: "y" }) },
      { body: textReply("recovered") },
    ]);
    const s = session(server, 2);

    await assert.rejects(s.send("loop forever"), /maximum of 2 steps/);
    assert.deepEqual(roles(s.messages), ["system"]);

    const next = await s.send("hello");
    assert.equal(next.text, "recovered");
  });

  it("emits events per turn through the callback passed to send()", async () => {
    const server = await startServer([{ body: textReply("hi there") }, { body: textReply("again") }]);
    const s = session(server);

    const first: string[] = [];
    await s.send("hello", { onEvent: (event) => first.push(event.type) });
    assert.ok(first.includes("step"));
    assert.ok(first.includes("text_end"));

    const second: string[] = [];
    await s.send("hello again", { onEvent: (event) => second.push(event.type) });
    assert.ok(first.includes("step"), "previous turn's collector must not be reused");
    assert.equal(first.filter((type) => type === "step").length, 1);
    assert.equal(second.filter((type) => type === "step").length, 1);
  });
});

interface GuardServer {
  baseUrl: string;
  chatRequests: Array<ChatMessage[]>;
  classifierRequests: Array<Record<string, unknown>>;
}

/** Serves scripted chat completions on /v1/chat/completions and decisions on /v1/systemone. */
async function startGuardServer(
  chatReplies: Reply[],
  classifierReply: (request: Record<string, unknown>, n: number) => Reply,
): Promise<GuardServer> {
  const chatRequests: Array<ChatMessage[]> = [];
  const classifierRequests: Array<Record<string, unknown>> = [];
  let chatCount = 0;
  let classifierCount = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (raw += chunk));
    req.on("end", () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      let reply: Reply;
      if (req.url === "/v1/systemone") {
        classifierRequests.push(body);
        classifierCount++;
        reply = classifierReply(body, classifierCount);
      } else {
        chatRequests.push(body.messages as ChatMessage[]);
        chatCount++;
        reply = chatReplies[chatCount - 1] ?? { body: textReply("(unscripted)") };
      }
      res.writeHead(reply.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  );
  return { baseUrl: `http://127.0.0.1:${port}/v1`, chatRequests, classifierRequests };
}

const riskReply = (safe: number, choice = "safe"): Reply => {
  const rest = (1 - safe) / 2;
  return {
    body: {
      answers: {
        risk: {
          type: "choice",
          choice,
          probabilities: { safe, risky: rest, destructive: rest },
          confidence: 0.9,
        },
      },
    },
  };
};

const classifierEventOf = (events: readonly AgentEvent[]) => {
  const event = events.find(
    (e): e is Extract<AgentEvent, { type: "classifier" }> => e.type === "classifier",
  );
  assert.ok(event, "expected a classifier event");
  return event;
};

describe("Session bash guard", () => {
  const guardedSession = (server: GuardServer) =>
    new Session({
      cwd,
      model: "test-model",
      baseUrl: server.baseUrl,
      apiKey: "test-key",
      classifier: {
        baseUrl: server.baseUrl,
        apiKey: "classifier-key",
        model: "typesafe/jev-1.14",
      },
    });

  it("runs a bash command the classifier allows", async () => {
    const server = await startGuardServer(
      [
        { body: toolCallReply("bash", { command: "echo guarded" }) },
        { body: textReply("ran it") },
      ],
      () => riskReply(0.99),
    );
    const events: AgentEvent[] = [];
    let confirmCalls = 0;
    const s = guardedSession(server);

    const result = await s.send("run echo guarded", {
      onEvent: (event) => events.push(event),
      confirm: async () => {
        confirmCalls++;
        return true;
      },
    });

    assert.equal(result.text, "ran it");
    assert.equal(confirmCalls, 0, "an allowed command must not ask for confirmation");
    assert.deepEqual(server.classifierRequests[0]?.state, { command: "echo guarded" });
    assert.equal(server.classifierRequests[0]?.model, "typesafe/jev-1.14");
    const toolMessage = s.turns.find((m) => m.role === "tool");
    assert.match(toolMessage?.content ?? "", /guarded/);
    const event = classifierEventOf(events);
    assert.equal(event.verdict, "allow");
    assert.equal(event.model, "typesafe/jev-1.14");
  });

  it("blocks a sub-threshold command when there is no one to confirm it", async () => {
    const server = await startGuardServer(
      [
        { body: toolCallReply("bash", { command: "touch guarded-blocked.txt" }) },
        { body: textReply("understood, not running it") },
      ],
      () => riskReply(0.03, "risky"),
    );
    const events: AgentEvent[] = [];
    const s = guardedSession(server);

    const result = await s.send("create the file", { onEvent: (event) => events.push(event) });

    assert.equal(result.text, "understood, not running it");
    assert.equal(existsSync(path.join(cwd, "guarded-blocked.txt")), false);
    assert.deepEqual(roles(s.turns), ["user", "assistant", "tool", "assistant"]);
    const secondRequest = server.chatRequests[1] ?? [];
    const toolMessage = secondRequest.find((m) => m.role === "tool");
    assert.match(toolMessage?.content ?? "", /blocked/);
    assert.match(toolMessage?.content ?? "", /P\(safe\)=0\.03/);
    assert.equal(classifierEventOf(events).verdict, "confirm");
  });

  it("fails closed when the classifier is unavailable", async () => {
    const server = await startGuardServer(
      [
        { body: toolCallReply("bash", { command: "touch guarded-unavailable.txt" }) },
        { body: textReply("the guard is down") },
      ],
      () => ({ status: 400, body: { error: { message: "model not found" } } }),
    );
    const events: AgentEvent[] = [];
    let confirmCalls = 0;
    const s = guardedSession(server);

    const result = await s.send("create the file", {
      onEvent: (event) => events.push(event),
      confirm: async () => {
        confirmCalls++;
        return true;
      },
    });

    assert.equal(result.text, "the guard is down");
    assert.equal(confirmCalls, 0, "a classifier failure must not ask for confirmation");
    assert.equal(existsSync(path.join(cwd, "guarded-unavailable.txt")), false);
    const event = classifierEventOf(events);
    assert.equal(event.verdict, "block");
    assert.match(event.reason, /risk check unavailable/);
  });

  it("runs a command after the user confirms", async () => {
    const server = await startGuardServer(
      [
        { body: toolCallReply("bash", { command: "touch confirmed-approved.txt" }) },
        { body: textReply("done") },
      ],
      () => riskReply(0.4, "risky"),
    );
    const confirmRequests: ConfirmRequest[] = [];
    const events: AgentEvent[] = [];
    const s = guardedSession(server);

    const result = await s.send("create confirmed-approved.txt", {
      onEvent: (event) => events.push(event),
      confirm: async (request) => {
        confirmRequests.push(request);
        return true;
      },
    });

    assert.equal(result.text, "done");
    assert.equal(confirmRequests.length, 1);
    assert.equal(confirmRequests[0]?.command, "touch confirmed-approved.txt");
    assert.equal(confirmRequests[0]?.decision.verdict, "confirm");
    assert.equal(confirmRequests[0]?.decision.probabilities?.safe, 0.4);
    assert.equal(existsSync(path.join(cwd, "confirmed-approved.txt")), true);
    const toolEnd = events.find(
      (e): e is Extract<AgentEvent, { type: "tool_end" }> => e.type === "tool_end",
    );
    assert.equal(toolEnd?.ok, true);
    assert.equal(classifierEventOf(events).verdict, "confirm");
  });

  it("feeds a declined confirmation back to the model as a tool error", async () => {
    const server = await startGuardServer(
      [
        { body: toolCallReply("bash", { command: "touch confirmed-declined.txt" }) },
        { body: textReply("ok, I won't create it") },
      ],
      () => riskReply(0.03, "destructive"),
    );
    const confirmRequests: ConfirmRequest[] = [];
    const events: AgentEvent[] = [];
    const s = guardedSession(server);

    const result = await s.send("create the file", {
      onEvent: (event) => events.push(event),
      confirm: async (request) => {
        confirmRequests.push(request);
        return false;
      },
    });

    assert.equal(result.text, "ok, I won't create it");
    assert.equal(confirmRequests.length, 1);
    assert.equal(existsSync(path.join(cwd, "confirmed-declined.txt")), false);
    assert.deepEqual(roles(s.turns), ["user", "assistant", "tool", "assistant"]);
    const toolMessage = (server.chatRequests[1] ?? []).find((m) => m.role === "tool");
    assert.match(toolMessage?.content ?? "", /user declined/);
    assert.match(toolMessage?.content ?? "", /P\(safe\)=0\.03/);
    assert.equal(classifierEventOf(events).verdict, "confirm");
  });

  it("treats a confirm callback error as declined", async () => {
    const server = await startGuardServer(
      [
        { body: toolCallReply("bash", { command: "touch confirmed-error.txt" }) },
        { body: textReply("declined") },
      ],
      () => riskReply(0.4, "risky"),
    );
    const s = guardedSession(server);

    const result = await s.send("create the file", {
      confirm: async () => {
        throw new Error("terminal closed");
      },
    });

    assert.equal(result.text, "declined");
    assert.equal(existsSync(path.join(cwd, "confirmed-error.txt")), false);
    const toolMessage = s.turns.find((m) => m.role === "tool");
    assert.match(toolMessage?.content ?? "", /user declined/);
  });
});
