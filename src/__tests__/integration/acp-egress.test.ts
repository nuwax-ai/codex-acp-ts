import * as acp from "@agentclientprotocol/sdk/unstable";
import * as acpV2 from "@agentclientprotocol/sdk/experimental/v2/unstable";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { expect, it, vi } from "vitest";
import {
  removeDirectoryWithRetry,
  writeCodexHomeConfig,
} from "../acp-test-utils";
import {
  describeIntegration,
  INTEGRATION_MODEL_ID,
} from "./integration-fixture";
import {
  type MockResponsesServer,
  startMockResponsesServer,
  textResponse,
} from "./mock-responses-server";

type AgentConnection = {
  request(method: string, params?: unknown): Promise<unknown>;
  close(): void;
};

async function runProtocol(protocolVersion: 1 | 2, workloadIdentity = false): Promise<void> {
  const mock = await startMockResponsesServer();
  const proxy = await startCountingProxy();
  const temporaryRoot = join(process.cwd(), "tmp");
  mkdirSync(temporaryRoot, { recursive: true });
  const root = mkdtempSync(
    join(temporaryRoot, `acp-egress-v${protocolVersion}-`),
  );
  const cwd = join(root, "workspace");
  const codexHome = join(root, "codex-home");
  const logs = join(root, "logs");
  const identityToken = join(root, "synthetic-identity-assertion");
  for (const path of [cwd, codexHome, logs]) mkdirSync(path);
  if (workloadIdentity) writeFileSync(identityToken, "synthetic-identity-assertion");
  writeCodexHomeConfig(codexHome, {
    model: INTEGRATION_MODEL_ID.model,
    model_reasoning_effort: INTEGRATION_MODEL_ID.effort,
    web_search: "disabled",
  });
  writeFileSync(
    join(codexHome, "config.toml"),
    "\n[features]\napps = true\nplugins = true\nremote_plugin = true\n",
    { flag: "a" },
  );
  writeFileSync(
    join(codexHome, "auth.json"),
    JSON.stringify({
      auth_mode: "chatgptAuthTokens",
      OPENAI_API_KEY: null,
      tokens: {
        id_token: {
          email: "synthetic@example.invalid",
          chatgpt_plan_type: "enterprise",
          raw_jwt: "e30.e30.c2ln",
        },
        access_token: "e30.e30.c2ln",
        refresh_token: "synthetic-refresh-token",
        account_id: "synthetic-workspace",
      },
      last_refresh: "2020-01-01T00:00:00Z",
    }),
  );
  const processHandle = spawn(
    process.execPath,
    ["--import", "tsx", process.env["ACP_TEST_ENTRY"] ?? "src/index.ts"],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        CODEX_HOME: codexHome,
        APP_SERVER_LOGS: logs,
        HTTPS_PROXY: proxy.url,
        HTTP_PROXY: proxy.url,
        ALL_PROXY: proxy.url,
        NO_PROXY: "127.0.0.1,localhost",
        ...(workloadIdentity
          ? {
              OPENAI_FEDERATION_RULE_ID: "synthetic-rule",
              OPENAI_IDENTITY_TOKEN_FILE: identityToken,
            }
          : {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  let stderr = "";
  processHandle.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
  });
  const updates: Array<{
    update: { sessionUpdate?: string | null; state?: unknown };
  }> = [];
  const common =
    protocolVersion === 1
      ? acp
          .client()
          .onNotification(acp.methods.client.session.update, (ctx) => {
            updates.push(ctx.params);
          })
          .connect(
            acp.ndJsonStream(
              Writable.toWeb(processHandle.stdin),
              Readable.toWeb(
                processHandle.stdout,
              ) as ReadableStream<Uint8Array>,
            ),
          )
      : acpV2
          .client()
          .onNotification(acpV2.methods.client.session.update, (ctx) => {
            updates.push(ctx.params);
          })
          .connect(
            acpV2.ndJsonStream(
              Writable.toWeb(processHandle.stdin),
              Readable.toWeb(
                processHandle.stdout,
              ) as ReadableStream<Uint8Array>,
            ),
          );
  const connection = common.agent as unknown as AgentConnection;
  let stage = "initialize";
  try {
    await connection.request(
      "initialize",
      protocolVersion === 1
        ? {
            protocolVersion: 1,
            clientCapabilities: {
              fs: { readTextFile: true, writeTextFile: true },
              terminal: true,
            },
            clientInfo: { name: "egress-test", version: "1" },
          }
        : {
            protocolVersion: 2,
            info: { name: "egress-test", version: "1" },
            capabilities: {},
          },
    );
    stage = "providers/set";
    await connection.request("providers/set", {
      providerId: "openai",
      apiType: "openai-responses",
      baseUrl: `${mock.baseUrl}?tenant=synthetic`,
      headers: { Authorization: "Bearer synthetic-key" },
    });
    expect(mock.modelListUrls).toEqual(["/v1/models?tenant=synthetic"]);
    stage = "session/new";
    const session = (await connection.request("session/new", {
      cwd,
      ...(protocolVersion === 1 ? { mcpServers: [] } : {}),
    })) as {
      sessionId: string;
    };
    mock.enqueue(
      textResponse("egress-", protocolVersion === 1 ? "v1-ok" : "v2-ok"),
    );

    if (protocolVersion === 1) {
      stage = "session/prompt";
      const response = (await connection.request("session/prompt", {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: "Reply with egress-ok" }],
      })) as { stopReason: string };
      expect(response.stopReason).toBe("end_turn");
    } else {
      stage = "session/prompt";
      await connection.request("session/prompt", {
        sessionId: session.sessionId,
        prompt: [{ type: "text", text: "Reply with egress-ok" }],
      });
      await vi.waitFor(
        () => {
          expect(
            updates.some(
              ({ update }) =>
                update.sessionUpdate === "state_update" &&
                update.state === "idle",
            ),
            stderr,
          ).toBe(true);
        },
        { timeout: 10_000 },
      );
    }
    expect(mock.requests).toHaveLength(1);
    expect(mock.unexpectedRequests).toBe(0);
    expect(proxy.attempts()).toBe(0);

    stage = "session/close";
    await connection.request("session/close", { sessionId: session.sessionId });
    stage = "session/resume";
    await connection.request("session/resume", {
      sessionId: session.sessionId,
      cwd,
    });
    expect(proxy.attempts()).toBe(0);
  } catch (error) {
    throw new Error(`${stage}: ${String(error)}`, { cause: error });
  } finally {
    common.close();
    if (!processHandle.stdin.destroyed && !processHandle.stdin.writableEnded)
      processHandle.stdin.end();
    if (processHandle.exitCode === null && processHandle.signalCode === null) {
      const timeout = setTimeout(() => processHandle.kill(), 4_000);
      try {
        await once(processHandle, "exit");
      } finally {
        clearTimeout(timeout);
      }
    }
    await mock.close();
    await proxy.close();
    await removeDirectoryWithRetry(root);
  }
}

async function startCountingProxy(): Promise<{
  url: string;
  attempts(): number;
  close(): Promise<void>;
}> {
  let attempts = 0;
  const server = http.createServer((_req, res) => {
    attempts++;
    res.writeHead(502);
    res.end();
  });
  server.on("connect", (_req, socket) => {
    attempts++;
    socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string")
    throw new Error("no proxy address");
  return {
    url: `http://127.0.0.1:${address.port}`,
    attempts: () => attempts,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describeIntegration(
  "integration: ACP egress and policy-aware model discovery",
  () => {
    it.each([
      [1, false],
      [2, false],
      [1, true],
      [2, true],
    ] as const)(
      "v%s uses the gateway and leaves synthetic credentials idle (workload identity: %s)",
      async (protocolVersion, workloadIdentity) => {
        await runProtocol(protocolVersion, workloadIdentity);
      },
      60_000,
    );
  },
);
