import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, describe, it } from "node:test";
import type { ClassifierOptions } from "../src/classifier";
import { ALLOW_SAFE, guardCommand } from "../src/guard";

interface TestServer {
  baseUrl: string;
  requests: Array<Record<string, unknown>>;
  close(): Promise<void>;
}

const servers: TestServer[] = [];

after(async () => {
  await Promise.all(servers.map((server) => server.close()));
});

async function startServer(
  handler: (res: ServerResponse, requestNumber: number) => void,
): Promise<TestServer> {
  const requests: Array<Record<string, unknown>> = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (raw += chunk));
    req.on("end", () => {
      requests.push(JSON.parse(raw) as Record<string, unknown>);
      handler(res, requests.length);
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

const options = (server: TestServer): ClassifierOptions => ({
  baseUrl: server.baseUrl,
  apiKey: "test-key",
  model: "typesafe/jev-1.14",
});

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function riskReply(safe: number, choice = "safe") {
  const rest = (1 - safe) / 2;
  return {
    answers: {
      risk: {
        type: "choice",
        choice,
        probabilities: { safe, risky: rest, destructive: rest },
        confidence: 0.9,
      },
    },
  };
}

describe("bash risk guard", () => {
  it("allows a command when P(safe) reaches the threshold", async () => {
    const server = await startServer((res) => sendJson(res, 200, riskReply(ALLOW_SAFE)));
    const decision = await guardCommand("ls", options(server));

    assert.equal(decision.verdict, "allow");
    assert.match(decision.reason, /P\(safe\)=0\.95/);
    assert.match(decision.reason, /top=safe/);
    assert.equal(decision.probabilities?.safe, ALLOW_SAFE);
    const [request] = server.requests;
    assert.deepEqual(request?.state, { command: "ls" });
  });

  it("asks for confirmation when P(safe) is below the threshold", async () => {
    const server = await startServer((res) => sendJson(res, 200, riskReply(0.4, "risky")));
    const decision = await guardCommand("rm -rf /", options(server));

    assert.equal(decision.verdict, "confirm");
    assert.match(decision.reason, /P\(safe\)=0\.40/);
    assert.match(decision.reason, /top=risky/);
    assert.equal(decision.probabilities?.risky, 0.3);
  });

  it("fails closed when the classifier cannot answer", async () => {
    const server = await startServer((res) =>
      sendJson(res, 400, { error: { message: "model not found" } }),
    );

    const decision = await guardCommand("ls", options(server));
    assert.equal(decision.verdict, "block");
    assert.match(decision.reason, /risk check unavailable/);
    assert.match(decision.reason, /HTTP 400/);
  });

  it("fails closed when the classifier's answer has the wrong shape", async () => {
    const server = await startServer((res) => sendJson(res, 200, { answers: {} }));
    const decision = await guardCommand("ls", options(server));

    assert.equal(decision.verdict, "block");
    assert.match(decision.reason, /risk check unavailable/);
    assert.match(decision.reason, /no answer for "risk"/);
  });
});
