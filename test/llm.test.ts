import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, describe, it } from "node:test";
import { chat, type ChatMessage } from "../src/llm";

interface TestServer {
  baseUrl: string;
  requests: Array<{ body: Record<string, unknown>; headers: IncomingMessage["headers"] }>;
  close(): Promise<void>;
}

const servers: TestServer[] = [];

after(async () => {
  await Promise.all(servers.map((server) => server.close()));
});

type Handler = (
  req: IncomingMessage,
  res: ServerResponse,
  body: string,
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
      requests.push({ body: parsed, headers: req.headers });
      handler(req, res, raw, requests.length);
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

function sse(res: ServerResponse, data: string): void {
  res.write(`data: ${data}\n\n`);
}

const userMessage: ChatMessage[] = [{ role: "user", content: "hi" }];

function callChat(
  server: TestServer,
  onTextDelta?: (delta: string) => void,
) {
  return chat({
    baseUrl: server.baseUrl,
    apiKey: "test-key",
    model: "test-model",
    messages: userMessage,
    tools: [],
    onTextDelta,
  });
}

describe("chat streaming", () => {
  it("streams text deltas and assembles streamed tool calls", async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      // Split an event across writes and use CRLF to exercise line buffering.
      res.write('data: {"choices":[{"delta":{"content":"Hel');
      res.write('lo "}}]}\r\n\r\n');
      res.write(
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read","arguments":"{\\"pa"}}]}}]}\n\n',
      );
      res.write(
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"th\\":\\"a.txt\\"}"}}]}}]}\n\n',
      );
      res.write('data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      res.end("data: [DONE]\n\n");
    });

    const deltas: string[] = [];
    const result = await callChat(server, (delta) => deltas.push(delta));

    assert.deepEqual(deltas, ["Hello "]);
    assert.equal(result.message.content, "Hello ");
    assert.deepEqual(result.message.tool_calls, [
      {
        id: "call_1",
        type: "function",
        function: { name: "read", arguments: '{"path":"a.txt"}' },
      },
    ]);
    assert.equal(result.finishReason, "tool_calls");

    const [request] = server.requests;
    assert.equal(request?.body.stream, true);
    assert.equal(request?.body.model, "test-model");
    assert.equal(request?.headers.authorization, "Bearer test-key");
  });

  it("falls back when the server ignores stream:true and returns JSON", async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: "stop",
              message: {
                content: "all at once",
                tool_calls: [
                  { id: "c1", type: "function", function: { name: "bash", arguments: "{}" } },
                ],
              },
            },
          ],
        }),
      );
    });

    const deltas: string[] = [];
    const result = await callChat(server, (delta) => deltas.push(delta));

    assert.deepEqual(deltas, ["all at once"]);
    assert.equal(result.message.content, "all at once");
    assert.equal(result.message.tool_calls?.[0]?.id, "c1");
    assert.equal(result.finishReason, "stop");
  });

  it("ignores SSE comments and flushes a final event at EOF without [DONE]", async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": keep-alive\n\n");
      res.write("event: message\n");
      res.write('data: {"choices":[{"delta":{"content":"tail"},"finish_reason":"stop"}]}');
      res.end(); // no trailing blank line, no [DONE]
    });

    const result = await callChat(server);
    assert.equal(result.message.content, "tail");
    assert.equal(result.finishReason, "stop");
  });

  it("fills in a tool call id when the provider omits one", async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      sse(
        res,
        '{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"bash","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}',
      );
      res.end("data: [DONE]\n\n");
    });

    const result = await callChat(server);
    assert.equal(result.message.content, null);
    assert.deepEqual(result.message.tool_calls, [
      { id: "call_0", type: "function", function: { name: "bash", arguments: "{}" } },
    ]);
  });
});

describe("chat errors and retries", () => {
  it("does not retry non-retryable HTTP errors", async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(400, { "content-type": "application/json" });
      res.end('{"error":"bad request"}');
    });

    await assert.rejects(callChat(server), /HTTP 400.*bad request/);
    assert.equal(server.requests.length, 1);
  });

  it("retries 5xx responses", async () => {
    const server = await startServer((_req, res, _body, n) => {
      if (n === 1) {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("boom");
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      sse(
        res,
        '{"choices":[{"delta":{"content":"recovered"},"finish_reason":"stop"}]}',
      );
      res.end("data: [DONE]\n\n");
    });

    const result = await callChat(server);
    assert.equal(result.message.content, "recovered");
    assert.equal(server.requests.length, 2);
  });

  it("surfaces provider errors sent inside the stream without retrying", async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      sse(res, '{"error":{"message":"model not found"}}');
      res.end();
    });

    await assert.rejects(callChat(server), /model not found/);
    assert.equal(server.requests.length, 1);
  });

  it("does not retry after partial text has been emitted", async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      sse(res, '{"choices":[{"delta":{"content":"partial"}}]}');
      sse(res, "not json");
      res.end();
    });

    const deltas: string[] = [];
    await assert.rejects(
      callChat(server, (delta) => deltas.push(delta)),
      /Invalid stream chunk/,
    );
    assert.deepEqual(deltas, ["partial"]);
    assert.equal(server.requests.length, 1);
  });
});
