import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, describe, it } from "node:test";
import { classify, type ClassifierOptions, type ClassifierQuestion } from "../src/classifier";

interface TestServer {
  baseUrl: string;
  requests: Array<{
    url: string;
    body: Record<string, unknown>;
    headers: IncomingMessage["headers"];
  }>;
  close(): Promise<void>;
}

const servers: TestServer[] = [];

after(async () => {
  await Promise.all(servers.map((server) => server.close()));
});

type Handler = (
  req: IncomingMessage,
  res: ServerResponse,
  body: Record<string, unknown>,
  requestNumber: number,
) => void;

async function startServer(handler: Handler): Promise<TestServer> {
  const requests: TestServer["requests"] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (raw += chunk));
    req.on("end", () => {
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        // leave empty
      }
      requests.push({ url: req.url ?? "", body: parsed, headers: req.headers });
      handler(req, res, parsed, requests.length);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  const testServer: TestServer = {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
  servers.push(testServer);
  return testServer;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const options = (server: TestServer): ClassifierOptions => ({
  baseUrl: server.baseUrl,
  apiKey: "test-key",
  model: "typesafe/jev-1.14",
});

const questions: Record<string, ClassifierQuestion> = {
  risk: {
    type: "choice",
    instructions: "How risky is this command?",
    criteria: { safe: "Safe", risky: "Risky" },
  },
  approved: {
    type: "bool",
    instructions: "Does the user approve?",
    criteria: { true: "Approval", false: "No approval" },
  },
  urgency: {
    type: "score",
    instructions: "How urgent is this?",
    criteria: ["low", "medium", "high"],
  },
};

describe("classify", () => {
  it("posts to /systemone, maps bool to noul, and parses all answer types", async () => {
    const server = await startServer((_req, res) => {
      sendJson(res, 200, {
        id: "gen_1",
        answers: {
          risk: {
            type: "choice",
            choice: "safe",
            probabilities: { safe: 0.97, risky: 0.03 },
            confidence: 0.94,
          },
          approved: { type: "noul", noul: 0.91 },
          urgency: { type: "score", score: 1.2, confidence: 0.55 },
        },
        usage: { input_tokens: 42, output_tokens: 0 },
      });
    });

    const result = await classify({
      ...options(server),
      state: { command: "ls" },
      questions,
    });

    assert.deepEqual(result.answers, {
      risk: {
        type: "choice",
        choice: "safe",
        probabilities: { safe: 0.97, risky: 0.03 },
        confidence: 0.94,
      },
      approved: { type: "bool", probability: 0.91 },
      urgency: { type: "score", score: 1.2, confidence: 0.55 },
    });
    assert.deepEqual(result.usage, { inputTokens: 42, outputTokens: 0 });

    const [request] = server.requests;
    assert.equal(request?.url, "/v1/systemone");
    assert.equal(request?.headers.authorization, "Bearer test-key");
    assert.equal(request?.body.model, "typesafe/jev-1.14");
    assert.deepEqual(request?.body.state, { command: "ls" });
    const sent = request?.body.questions as Record<string, { type: string }>;
    assert.equal(sent.risk?.type, "choice");
    assert.equal(sent.approved?.type, "noul", "public bool must be sent as wire-level noul");
    assert.equal(sent.urgency?.type, "score");
  });

  it("retries 5xx responses", async () => {
    const server = await startServer((_req, res, _body, n) => {
      if (n === 1) {
        sendJson(res, 503, { error: { message: "unavailable" } });
        return;
      }
      sendJson(res, 200, {
        answers: { risk: { type: "choice", choice: "safe", probabilities: { safe: 1, risky: 0 }, confidence: 1 } },
      });
    });

    const result = await classify({
      ...options(server),
      state: { command: "ls" },
      questions: { risk: questions.risk! },
    });

    assert.equal(server.requests.length, 2);
    assert.equal(result.answers.risk?.type, "choice");
  });

  it("does not retry non-retryable HTTP errors", async () => {
    const server = await startServer((_req, res) => {
      sendJson(res, 400, { error: { message: "bad request" } });
    });

    await assert.rejects(
      classify({ ...options(server), state: { command: "ls" }, questions: { risk: questions.risk! } }),
      /HTTP 400.*bad request/,
    );
    assert.equal(server.requests.length, 1);
  });

  it("rejects missing answers", async () => {
    const server = await startServer((_req, res) => {
      sendJson(res, 200, { answers: {} });
    });

    await assert.rejects(
      classify({ ...options(server), state: { command: "ls" }, questions: { risk: questions.risk! } }),
      /no answer for "risk"/,
    );
  });

  it("rejects answers of the wrong type or out of range", async () => {
    let reply: unknown = {
      answers: { approved: { type: "bool", probability: 0.5 } },
    };
    const server = await startServer((_req, res) => sendJson(res, 200, reply));

    await assert.rejects(
      classify({ ...options(server), state: {}, questions: { approved: questions.approved! } }),
      /did not return a bool \(noul\) answer/,
    );

    reply = { answers: { approved: { type: "noul", noul: 1.5 } } };
    await assert.rejects(
      classify({ ...options(server), state: {}, questions: { approved: questions.approved! } }),
      /out-of-range probability/,
    );
  });

  it("rejects a choice the question did not offer", async () => {
    const server = await startServer((_req, res) => {
      sendJson(res, 200, {
        answers: {
          risk: {
            type: "choice",
            choice: "unknown",
            probabilities: { safe: 0.5, risky: 0.5 },
            confidence: 0,
          },
        },
      });
    });

    await assert.rejects(
      classify({ ...options(server), state: {}, questions: { risk: questions.risk! } }),
      /unknown choice "unknown"/,
    );
  });
});
