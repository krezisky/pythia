import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, describe, it } from "node:test";
import { chat, isContextOverflowError, type ChatMessage } from "../src/llm";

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

  it("omits tools and tool_choice when no tools are supplied, and sends them when present", async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] }));
    });

    await chat({
      baseUrl: server.baseUrl,
      apiKey: "test-key",
      model: "test-model",
      messages: userMessage,
    });
    const plain = server.requests[0]?.body ?? {};
    assert.equal("tools" in plain, false);
    assert.equal("tool_choice" in plain, false);

    await chat({
      baseUrl: server.baseUrl,
      apiKey: "test-key",
      model: "test-model",
      messages: userMessage,
      tools: [
        {
          type: "function",
          function: { name: "read", description: "read a file", parameters: {} },
        },
      ],
    });
    const withTools = server.requests[1]?.body ?? {};
    assert.ok(Array.isArray(withTools.tools));
    assert.equal(withTools.tool_choice, "auto");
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

  it("parses usage from a streaming response, including a final usage-only chunk", async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      sse(res, '{"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}');
      sse(
        res,
        '{"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}',
      );
      res.end("data: [DONE]\n\n");
    });

    const result = await callChat(server);
    assert.equal(result.message.content, "hi");
    assert.deepEqual(result.message.usage, {
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
    });
    assert.deepEqual(server.requests[0]?.body.stream_options, { include_usage: true });
  });

  it("parses usage from a non-streaming JSON response and ignores missing usage", async () => {
    const server = await startServer((_req, res, _raw, n) => {
      res.writeHead(200, { "content-type": "application/json" });
      if (n === 1) {
        res.end(
          JSON.stringify({
            choices: [{ finish_reason: "stop", message: { content: "hi" } }],
            usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
          }),
        );
      } else {
        res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "hi" } }] }));
      }
    });

    const withUsage = await callChat(server);
    assert.deepEqual(withUsage.message.usage, {
      promptTokens: 7,
      completionTokens: 3,
      totalTokens: 10,
    });
    const withoutUsage = await callChat(server);
    assert.equal(withoutUsage.message.usage, undefined);
  });

  it("retries once without stream_options when the provider rejects it", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const server = await startServer((_req, res, raw) => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      bodies.push(body);
      if ("stream_options" in body) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Unsupported field: stream_options" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] }));
    });

    const result = await callChat(server);
    assert.equal(result.message.content, "ok");
    assert.equal(bodies.length, 2);
    assert.deepEqual(bodies[0]?.stream_options, { include_usage: true });
    assert.equal("stream_options" in (bodies[1] ?? {}), false);

    // The rejection is remembered for subsequent requests to this base URL.
    await callChat(server);
    assert.equal(bodies.length, 3);
    assert.equal("stream_options" in (bodies[2] ?? {}), false);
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
  it("classifies context overflow errors from providers", () => {
    assert.equal(
      isContextOverflowError(
        new Error("LLM request failed with HTTP 400: maximum context length exceeded"),
      ),
      true,
    );
    assert.equal(isContextOverflowError(new Error("LLM request failed with HTTP 400: bad request")), false);
  });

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
