import { describe, it, expect, vi, beforeEach } from "vitest";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import type { SessionState } from "../../CodexAcpServer";
import type { ServerNotification } from "../../app-server";
import type { ReasoningControlNotification } from "../../app-server/v2";
import { createCodexMockTestFixture, createTestSessionState, type CodexMockTestFixture } from "../acp-test-utils";
import { AgentMode } from "../../AgentMode";

// Fork (2026-12-05, plan §2.0): the engine reported that an explicit off went
// out with the vendor default. The adapter carries it on
// `session_info_update._meta.codex.reasoningControl` with the turn id, and
// only to hosts that negotiated notices — never as an assistant message.
describe("CodexEventHandler - reasoningControl", () => {
    const sessionId = "test-session-id";

    beforeEach(() => {
        vi.clearAllMocks();
    });

    async function createFixture(clientCapabilities?: unknown): Promise<CodexMockTestFixture> {
        const fixture = createCodexMockTestFixture();
        const agent = fixture.getCodexAcpAgent();
        const appServer = fixture.getCodexAppServerClient();
        vi.spyOn(appServer, "turnStart").mockResolvedValue({turn: {id: "turn-1", status: "inProgress", items: []}} as never);
        vi.spyOn(appServer, "awaitTurnCompleted").mockResolvedValue({threadId: sessionId, turn: {id: "turn-1", status: "completed", items: []}} as never);
        const sessionState: SessionState = createTestSessionState({
            sessionId,
            currentModelId: "model-id[effort]",
            agentMode: AgentMode.DEFAULT_AGENT_MODE,
        });
        vi.spyOn(agent, "getSessionState").mockReturnValue(sessionState);
        await agent.initialize({
            protocolVersion: 1,
            ...(clientCapabilities === undefined ? {} : {clientCapabilities: clientCapabilities as acp.ClientCapabilities}),
        });
        await agent.prompt({sessionId, prompt: [{type: "text", text: "Continue."}]});
        fixture.clearAcpConnectionDump();
        return fixture;
    }

    function notification(overrides: Partial<ReasoningControlNotification> = {}): ServerNotification {
        return {
            method: "reasoningControl",
            params: {
                threadId: sessionId,
                turnId: "turn-1",
                requested: "none",
                effective: "vendor_default",
                reason: "off_encoding_unknown",
                ...overrides,
            },
        };
    }

    async function send(fixture: CodexMockTestFixture, notifications: ServerNotification[]) {
        for (const entry of notifications) fixture.sendServerNotification(entry);
        await fixture.getCodexAcpClient().waitForSessionNotifications(sessionId);
        return fixture.getAcpConnectionEvents([])
            .filter((event) => event.method === "sessionUpdate")
            .map((event) => event.args?.[0] as {update?: Record<string, unknown>} | undefined)
            .map((params) => params?.update);
    }

    it("carries the fallback on _meta with the turn id, as a notice and never as an assistant message", async () => {
        const fixture = await createFixture({session: {notices: {}}});
        const updates = await send(fixture, [notification()]);
        const info = updates.find((update) => update?.["sessionUpdate"] === "session_info_update");
        expect(info?.["_meta"]).toMatchObject({
            codex: {
                reasoningControl: {turnId: "turn-1", requested: "none", effective: "vendor_default", reason: "off_encoding_unknown"},
            },
        });
        expect(updates.some((update) => update?.["sessionUpdate"] === "agent_message_chunk")).toBe(false);
        expect(updates.some((update) => update?.["sessionUpdate"] === "agent_thought_chunk")).toBe(false);
    });

    it("stays silent for an explicit encoding and for hosts without notices", async () => {
        const withCapabilities = await createFixture({session: {notices: {}}});
        const encoded = await send(withCapabilities, [notification({effective: "mechanism", reason: null})]);
        expect(encoded.some((update) => update?.["_meta"] !== undefined)).toBe(false);

        const withoutCapabilities = await createFixture(undefined);
        const legacy = await send(withoutCapabilities, [notification()]);
        expect(legacy.some((update) => update?.["sessionUpdate"] === "agent_message_chunk" || update?.["sessionUpdate"] === "agent_thought_chunk")).toBe(false);
    });
});
