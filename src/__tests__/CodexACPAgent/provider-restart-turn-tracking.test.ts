import {afterEach, describe, expect, it, vi} from 'vitest';
import * as acp from '@agentclientprotocol/sdk/unstable';
import * as acpV2 from '@agentclientprotocol/sdk/experimental/v2/unstable';
import {OPENAI_PROVIDER_ID} from '../../CodexAcpClient';
import {
    sessionId,
    connectSession,
    createReplacementCodexAcpClient,
    createTurn,
    userMessageItem,
    commandExecutionItem,
    itemStarted,
    itemCompleted,
    turnStarted,
    turnCompleted,
    turnFinished,
    agentMessageDelta,
    settle,
    stateUpdates,
    indexOf,
    isState,
    type PromptSession,
    type TranscriptEntry,
} from './v2-prompt-harness';
import {expectConformingV2SessionUpdates} from './v2-session-update-guard';
import {stubGatewayModelListing} from '../acp-test-utils';

function toolCallUpdates(transcript: TranscriptEntry[]) {
    return transcript.flatMap(entry => "sessionUpdate" in entry ? [entry.sessionUpdate] : [])
        .filter(update => update.sessionUpdate === "tool_call_update");
}

function backgroundCommandExecutionItem(
    id: string,
    status: "inProgress" | "completed" | "failed" = "inProgress",
) {
    return {
        ...commandExecutionItem(id, status),
        processId: "42",
        source: "unifiedExecStartup" as const,
    };
}

function confirmLiveBackground(client: PromptSession, ...itemIds: string[]) {
    client.setCodexResponse("thread/backgroundTerminals/list", async () => ({
        data: itemIds.map(itemId => ({
            itemId,
            processId: "42",
            command: "sleep 12",
        })),
        nextCursor: null,
    }));
}

function agentMessageChunks(transcript: PromptSession['transcript']) {
    return transcript.flatMap(entry => "sessionUpdate" in entry ? [entry.sessionUpdate] : [])
        .filter(update => update.sessionUpdate === "agent_message_chunk");
}

function setProviderParams() {
    return {
        providerId: OPENAI_PROVIDER_ID,
        apiType: "openai" as const,
        baseUrl: "https://gateway.example/v1",
    };
}

/** Runs a normal prompt to completion on `client`, so `v2PromptsInFlight` no longer owns the session. */
async function runPromptToCompletion(client: PromptSession) {
    const response = client.sendPrompt([{type: "text", text: "Hello"}]);
    await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
    const clientUserMessageId = client.turnStartParams[0]!["clientUserMessageId"] as string;
    client.emit(turnStarted());
    client.emit(itemCompleted(userMessageItem(clientUserMessageId)));
    await response;
    client.emit(turnCompleted());
    await client.promptRunFinished();
    await settle();
}

/**
 * A provider restart (`providers/set`/`providers/disable`) reinstalls the
 * baseline Codex turn tracker on the replacement client before re-resuming each session, and closes out a turn left
 * running on the old client with a v2-only `idle`/`cancelled` (fix 2), since the old app-server process's EOF drops the notification and
 * no `turn/completed` for it ever arrives.
 */
stubGatewayModelListing(["gpt-5"]);

describe('provider restart reinstalls the baseline turn tracker', () => {
    let closeClient: (() => void) | null = null;

    afterEach(() => {
        closeClient?.();
        closeClient = null;
        expectConformingV2SessionUpdates();
    });

    it('v2: renders a Codex-started turn after providers/set, for a session never prompted', async () => {
        const client = await connectSession(2);
        closeClient = () => client.connection.close();
        const replacement = createReplacementCodexAcpClient();
        vi.spyOn(client.agent as any, "restartCodexClient").mockResolvedValue(replacement.codexAcpClient);

        await client.request(acpV2.methods.agent.providers.set, setProviderParams());

        replacement.emit(turnStarted());
        replacement.emit(agentMessageDelta("Working on the goal"));
        replacement.emit(turnCompleted());
        await settle();

        expect(stateUpdates(client.transcript)).toEqual([
            {state: "running"},
            {state: "idle", stopReason: "end_turn"},
        ]);
        expect(agentMessageChunks(client.transcript)).toEqual([
            expect.objectContaining({sessionUpdate: "agent_message_chunk"}),
        ]);
    });

    it('v1: renders a Codex-started turn after providers/set, for a session never prompted', async () => {
        const client = await connectSession(1);
        closeClient = () => client.connection.close();
        const replacement = createReplacementCodexAcpClient();
        vi.spyOn(client.agent as any, "restartCodexClient").mockResolvedValue(replacement.codexAcpClient);

        await client.request(acp.methods.agent.providers.set, setProviderParams());

        replacement.emit(turnStarted());
        replacement.emit(agentMessageDelta("Working on the goal"));
        replacement.emit(turnCompleted());
        await settle();

        expect(agentMessageChunks(client.transcript)).toEqual([
            expect.objectContaining({sessionUpdate: "agent_message_chunk"}),
        ]);
    });

    it('v2: also renders a Codex-started turn after restart for a session that had been prompted before it', async () => {
        const client = await connectSession(2);
        closeClient = () => client.connection.close();
        await runPromptToCompletion(client);
        const beforeRestart = client.transcript.length;

        const replacement = createReplacementCodexAcpClient();
        vi.spyOn(client.agent as any, "restartCodexClient").mockResolvedValue(replacement.codexAcpClient);
        await client.request(acpV2.methods.agent.providers.set, setProviderParams());

        replacement.emit(turnStarted("goal-turn"));
        replacement.emit(agentMessageDelta("Working on the goal", "goal-turn"));
        replacement.emit(turnCompleted("goal-turn"));
        await settle();

        const afterRestart = client.transcript.slice(beforeRestart);
        expect(stateUpdates(afterRestart)).toEqual([
            {state: "running"},
            {state: "idle", stopReason: "end_turn"},
        ]);
        expect(agentMessageChunks(afterRestart)).toEqual([
            expect.objectContaining({sessionUpdate: "agent_message_chunk"}),
        ]);
    });

    it('v2: closes out a turn still running at restart with exactly one idle/cancelled, then a later prompt runs normally', async () => {
        const client = await connectSession(2);
        closeClient = () => client.connection.close();

        // An unowned (Codex-started) turn is already running when the restart begins.
        client.emit(turnStarted());
        await settle();
        expect(stateUpdates(client.transcript)).toEqual([{state: "running"}]);

        const replacement = createReplacementCodexAcpClient();
        vi.spyOn(client.agent as any, "restartCodexClient").mockResolvedValue(replacement.codexAcpClient);
        await client.request(acpV2.methods.agent.providers.set, setProviderParams());
        await settle();

        expect(stateUpdates(client.transcript)).toEqual([
            {state: "running"},
            {state: "idle", stopReason: "cancelled"},
        ]);
        const sessions = (client.agent as unknown as {sessions: Map<string, {codexReportedRunningTurnId: string | null}>}).sessions;
        expect(sessions.get(sessionId)?.codexReportedRunningTurnId).toBeNull();

        // isSessionBusy is back to false: a normal prompt through the replacement client still
        // gets a clean running -> idle bracket, with no leftover state from the closed-out turn.
        replacement.setTurnStart(async () => ({turn: createTurn("inProgress", "turn-after-restart")}));
        const promptResponse = client.sendPrompt([{type: "text", text: "Hello"}]);
        await vi.waitFor(() => expect(replacement.turnStartParams).toHaveLength(1));
        const clientUserMessageId = replacement.turnStartParams[0]!["clientUserMessageId"] as string;
        replacement.emit(turnStarted("turn-after-restart"));
        replacement.emit(itemCompleted(userMessageItem(clientUserMessageId), "turn-after-restart"));
        await promptResponse;
        replacement.emit(turnCompleted("turn-after-restart"));
        await client.promptRunFinished();
        await settle();

        expect(stateUpdates(client.transcript).slice(-2)).toEqual([
            {state: "running"},
            {state: "idle", stopReason: "end_turn"},
        ]);
    });

    it('v2: closes out the cut-off turn before a continuation turn Codex auto-starts right after resume', async () => {
        const client = await connectSession(2);
        closeClient = () => client.connection.close();

        // An unowned (Codex-started) turn is already running when the restart begins.
        client.emit(turnStarted());
        await settle();
        expect(stateUpdates(client.transcript)).toEqual([{state: "running"}]);

        const replacement = createReplacementCodexAcpClient();
        vi.spyOn(client.agent as any, "restartCodexClient").mockResolvedValue(replacement.codexAcpClient);

        // Simulate Codex auto-starting a continuation turn moments after `thread/resume`
        // resolves, by emitting its `turn/started` as a side effect of `resumeSession` itself.
        // The close-out for the cut-off turn must happen before this call, not after it.
        const originalResumeSession = replacement.codexAcpClient.resumeSession.bind(replacement.codexAcpClient);
        vi.spyOn(replacement.codexAcpClient, "resumeSession").mockImplementation(async (...args: Parameters<typeof originalResumeSession>) => {
            const result = await originalResumeSession(...args);
            replacement.emit(turnStarted("new-turn"));
            return result;
        });

        await client.request(acpV2.methods.agent.providers.set, setProviderParams());
        await settle();

        expect(stateUpdates(client.transcript)).toEqual([
            {state: "running"},
            {state: "idle", stopReason: "cancelled"},
            {state: "running"},
        ]);
        expect((client.agent as any).isSessionBusy(sessionId)).toBe(true);

        replacement.emit(agentMessageDelta("Working on the goal", "new-turn"));
        replacement.emit(turnCompleted("new-turn"));
        await settle();

        expect(stateUpdates(client.transcript)).toEqual([
            {state: "running"},
            {state: "idle", stopReason: "cancelled"},
            {state: "running"},
            {state: "idle", stopReason: "end_turn"},
        ]);
        expect(agentMessageChunks(client.transcript)).toEqual([
            expect.objectContaining({sessionUpdate: "agent_message_chunk"}),
        ]);
    });

    it('v1: a turn still running at restart gets no new frames from the close-out (v2-only)', async () => {
        const client = await connectSession(1);
        closeClient = () => client.connection.close();

        client.emit(turnStarted());
        await settle();
        const beforeRestart = client.transcript.length;

        const replacement = createReplacementCodexAcpClient();
        vi.spyOn(client.agent as any, "restartCodexClient").mockResolvedValue(replacement.codexAcpClient);
        await client.request(acp.methods.agent.providers.set, setProviderParams());
        await settle();

        expect(client.transcript.length).toBe(beforeRestart);
    });

    it('v2: a failed restart does not wedge the session notification queue', async () => {
        const client = await connectSession(2);
        closeClient = () => client.connection.close();
        vi.spyOn(client.agent as any, "restartCodexClient").mockRejectedValueOnce(new Error("boom"));

        await expect(client.request(acpV2.methods.agent.providers.set, setProviderParams())).rejects.toThrow();

        // The restart never replaced the client; a normal prompt on the original one must still
        // complete, proving its per-session notification queue is not wedged.
        await runPromptToCompletion(client);

        expect(stateUpdates(client.transcript)).toEqual([
            {state: "running"},
            {state: "idle", stopReason: "end_turn"},
        ]);
    });
});

/**
 * A cut-off turn's or failed turn's still-open tool calls never get `item/completed` -- the old
 * app-server process's EOF drops it -- so without this fix they stay `in_progress` forever. The
 * restart close-out must fail them (and end any open terminal) before the turn's own
 * idle/cancelled state, on both v1 and v2, and must not touch a tool call that already completed.
 */
describe('provider restart fails outstanding tool calls left open by the cut-off turn (D2)', () => {
    let closeClient: (() => void) | null = null;

    afterEach(() => {
        closeClient?.();
        closeClient = null;
        expectConformingV2SessionUpdates();
    });

    it('v2: fails an in-progress command tool call and ends its terminal, before idle/cancelled', async () => {
        const client = await connectSession(2);
        closeClient = () => client.connection.close();

        client.emit(turnStarted());
        client.emit(itemStarted(commandExecutionItem("exec-1")));
        await settle();

        const replacement = createReplacementCodexAcpClient();
        vi.spyOn(client.agent as any, "restartCodexClient").mockResolvedValue(replacement.codexAcpClient);
        await client.request(acpV2.methods.agent.providers.set, setProviderParams());
        await settle();

        expect(stateUpdates(client.transcript)).toEqual([
            {state: "running"},
            {state: "idle", stopReason: "cancelled"},
        ]);

        const failedIndex = indexOf(client.transcript, entry =>
            "sessionUpdate" in entry
            && entry.sessionUpdate.sessionUpdate === "tool_call_update"
            && (entry.sessionUpdate as {toolCallId: string, status?: string}).toolCallId === "exec-1"
            && (entry.sessionUpdate as {status?: string}).status === "failed");
        const idleIndex = indexOf(client.transcript, isState("idle"));
        expect(failedIndex).toBeGreaterThan(-1);
        expect(failedIndex).toBeLessThan(idleIndex);

        // v2 renders both the item's creation and its later close-out under the same
        // `tool_call_update` tag; only the second one is this fix's synthetic failure.
        expect(toolCallUpdates(client.transcript)).toEqual([
            expect.objectContaining({toolCallId: "exec-1", status: "in_progress"}),
            expect.objectContaining({
                sessionUpdate: "tool_call_update",
                toolCallId: "exec-1",
                status: "failed",
                content: [{type: "content", content: {type: "text", text: "Tool call failed: the nuwax-harness process exited before it finished."}}],
            }),
        ]);
        const terminalUpdate = client.transcript.find(entry =>
            "sessionUpdate" in entry
            && entry.sessionUpdate.sessionUpdate === "terminal_update"
            && "exitStatus" in entry.sessionUpdate);
        expect(terminalUpdate).toEqual({
            sessionUpdate: {
                sessionUpdate: "terminal_update",
                terminalId: "exec-1",
                exitStatus: {exitCode: null, signal: null},
            },
        });
    });

    it('v1: fails an in-progress command tool call and ends its terminal, with nothing else v1-visible changing', async () => {
        const client = await connectSession(1);
        closeClient = () => client.connection.close();

        client.emit(turnStarted());
        client.emit(itemStarted(commandExecutionItem("exec-1")));
        await settle();
        const beforeRestart = client.transcript.length;

        const replacement = createReplacementCodexAcpClient();
        vi.spyOn(client.agent as any, "restartCodexClient").mockResolvedValue(replacement.codexAcpClient);
        await client.request(acp.methods.agent.providers.set, setProviderParams());
        await settle();

        const newUpdates = client.transcript.slice(beforeRestart)
            .flatMap(entry => "sessionUpdate" in entry ? [entry.sessionUpdate] : []);
        expect(newUpdates).toEqual([
            expect.objectContaining({
                sessionUpdate: "tool_call_update",
                toolCallId: "exec-1",
                status: "failed",
                _meta: expect.objectContaining({
                    terminal_exit: {exit_code: null, signal: null, terminal_id: "exec-1"},
                }),
            }),
        ]);
    });

    it('v2: does not re-fail a tool call that already completed before the restart', async () => {
        const client = await connectSession(2);
        closeClient = () => client.connection.close();

        client.emit(turnStarted());
        client.emit(itemStarted(commandExecutionItem("exec-done")));
        client.emit(itemCompleted(commandExecutionItem("exec-done", "completed")));
        await settle();
        // v2 renders both the item's creation and its completion under the same
        // `tool_call_update` tag.
        expect(toolCallUpdates(client.transcript)).toEqual([
            expect.objectContaining({toolCallId: "exec-done", status: "in_progress"}),
            expect.objectContaining({toolCallId: "exec-done", status: "completed"}),
        ]);
        const beforeRestart = client.transcript.length;

        const replacement = createReplacementCodexAcpClient();
        vi.spyOn(client.agent as any, "restartCodexClient").mockResolvedValue(replacement.codexAcpClient);
        await client.request(acpV2.methods.agent.providers.set, setProviderParams());
        await settle();

        const newToolCallUpdates = toolCallUpdates(client.transcript.slice(beforeRestart));
        expect(newToolCallUpdates).toEqual([]);
        expect(stateUpdates(client.transcript)).toEqual([
            {state: "running"},
            {state: "idle", stopReason: "cancelled"},
        ]);
    });

    it('v2: does not re-fail an item that missed its item/completed but whose own turn already ended', async () => {
        const client = await connectSession(2);
        closeClient = () => client.connection.close();

        // exec-1 starts and never gets an item/completed, but its own turn (turn-a) ends anyway.
        client.emit(turnStarted("turn-a"));
        client.emit(itemStarted(commandExecutionItem("exec-1"), "turn-a"));
        client.emit(turnCompleted("turn-a"));
        await settle();

        // A later turn (turn-b) is running when the restart happens; exec-1 belongs to the
        // already-finished turn-a and must not be failed as if it were cut off by this restart.
        client.emit(turnStarted("turn-b"));
        await settle();

        const replacement = createReplacementCodexAcpClient();
        vi.spyOn(client.agent as any, "restartCodexClient").mockResolvedValue(replacement.codexAcpClient);
        await client.request(acpV2.methods.agent.providers.set, setProviderParams());
        await settle();

        expect(toolCallUpdates(client.transcript).some(update =>
            (update as {toolCallId: string, status?: string}).toolCallId === "exec-1"
            && (update as {status?: string}).status === "failed",
        )).toBe(false);
    });

    it('v1 AIR: fails a failed-turn background early card when the provider restarts, using its early id', async () => {
        const client = await connectSession(1, {
            v1ClientCapabilities: {_meta: {jetbrains: {air: {version: 1}}}},
        });
        closeClient = () => client.connection.close();
        confirmLiveBackground(client, "call-bg");

        client.emit(turnStarted("turn-bg"));
        client.emit({
            method: "turn/toolCall/started",
            params: {threadId: sessionId, turnId: "turn-bg", startId: "seg-bg", tool: "exec_command", callId: null},
        });
        client.emit({
            method: "turn/toolCall/resolved",
            params: {threadId: sessionId, turnId: "turn-bg", startId: "seg-bg", callId: "call-bg", outcome: "linked"},
        });
        client.emit(itemStarted(backgroundCommandExecutionItem("call-bg"), "turn-bg"));
        await settle();
        const updatesBeforeRestart = client.transcript.flatMap(entry =>
            "sessionUpdate" in entry ? [entry.sessionUpdate] : []);
        expect(updatesBeforeRestart).toContainEqual(expect.objectContaining({
            sessionUpdate: "tool_call",
            toolCallId: "seg-bg",
            status: "in_progress",
        }));

        client.emit(turnFinished("failed", "turn-bg"));
        await settle();
        // The failed turn keeps its background terminal running; it must not be failed early.
        expect(toolCallUpdates(client.transcript).some(update =>
            (update as {toolCallId?: string, status?: string}).toolCallId === "seg-bg"
            && (update as {status?: string}).status === "failed",
        )).toBe(false);

        const beforeRestart = client.transcript.length;
        const replacement = createReplacementCodexAcpClient();
        vi.spyOn(client.agent as any, "restartCodexClient").mockResolvedValue(replacement.codexAcpClient);
        await client.request(acp.methods.agent.providers.set, setProviderParams());
        await settle();

        const afterRestart = toolCallUpdates(client.transcript.slice(beforeRestart));
        expect(afterRestart).toContainEqual(expect.objectContaining({
            sessionUpdate: "tool_call_update",
            toolCallId: "seg-bg",
            status: "failed",
            content: [{type: "content", content: {
                type: "text",
                text: "Tool call failed: the nuwax-harness process exited before it finished.",
            }}],
        }));
        expect(afterRestart.some(update =>
            (update as {toolCallId?: string}).toolCallId === "call-bg",
        )).toBe(false);
        const delivery = (client.agent as any).clientDelivery;
        expect(delivery.toolCallStarts.startIdFor(sessionId, "call-bg")).toBeUndefined();
    });

    it('v1 AIR: fails a background early card after its completed turn before the restart', async () => {
        const client = await connectSession(1, {
            v1ClientCapabilities: {_meta: {jetbrains: {air: {version: 1}}}},
        });
        closeClient = () => client.connection.close();
        confirmLiveBackground(client, "call-bg");

        client.emit(turnStarted("turn-bg"));
        client.emit({
            method: "turn/toolCall/started",
            params: {threadId: sessionId, turnId: "turn-bg", startId: "seg-bg", tool: "exec_command", callId: null},
        });
        client.emit({
            method: "turn/toolCall/resolved",
            params: {threadId: sessionId, turnId: "turn-bg", startId: "seg-bg", callId: "call-bg", outcome: "linked"},
        });
        client.emit(itemStarted(backgroundCommandExecutionItem("call-bg"), "turn-bg"));
        await settle();
        client.emit(turnCompleted("turn-bg"));
        await settle();

        // A successful turn keeps the background process running with its early alias.
        expect(toolCallUpdates(client.transcript).some(update =>
            (update as {toolCallId?: string, status?: string}).toolCallId === "seg-bg"
            && (update as {status?: string}).status === "failed",
        )).toBe(false);

        const beforeRestart = client.transcript.length;
        const replacement = createReplacementCodexAcpClient();
        vi.spyOn(client.agent as any, "restartCodexClient").mockResolvedValue(replacement.codexAcpClient);
        await client.request(acp.methods.agent.providers.set, setProviderParams());
        await settle();

        const afterRestart = toolCallUpdates(client.transcript.slice(beforeRestart));
        expect(afterRestart).toContainEqual(expect.objectContaining({
            sessionUpdate: "tool_call_update",
            toolCallId: "seg-bg",
            status: "failed",
            content: [{type: "content", content: {
                type: "text",
                text: "Tool call failed: the nuwax-harness process exited before it finished.",
            }}],
        }));
        expect(afterRestart.some(update =>
            (update as {toolCallId?: string}).toolCallId === "call-bg",
        )).toBe(false);
        const delivery = (client.agent as any).clientDelivery;
        expect(delivery.toolCallStarts.startIdFor(sessionId, "call-bg")).toBeUndefined();
    });

    it('v1 AIR: keeps a failed-turn background card through a later successful turn until restart', async () => {
        const client = await connectSession(1, {
            v1ClientCapabilities: {_meta: {jetbrains: {air: {version: 1}}}},
        });
        closeClient = () => client.connection.close();
        confirmLiveBackground(client, "call-bg");

        client.emit(turnStarted("turn-failed"));
        client.emit({
            method: "turn/toolCall/started",
            params: {threadId: sessionId, turnId: "turn-failed", startId: "seg-bg", tool: "exec_command", callId: null},
        });
        client.emit({
            method: "turn/toolCall/resolved",
            params: {threadId: sessionId, turnId: "turn-failed", startId: "seg-bg", callId: "call-bg", outcome: "linked"},
        });
        client.emit(itemStarted(backgroundCommandExecutionItem("call-bg"), "turn-failed"));
        await settle();
        client.emit(turnFinished("failed", "turn-failed"));
        await settle();

        // A later turn finishes normally while the background call is still running.
        client.emit(turnStarted("turn-later"));
        client.emit(turnCompleted("turn-later"));
        await settle();
        expect(toolCallUpdates(client.transcript).some(update =>
            (update as {toolCallId?: string, status?: string}).toolCallId === "seg-bg"
            && (update as {status?: string}).status === "failed",
        )).toBe(false);

        const beforeRestart = client.transcript.length;
        const replacement = createReplacementCodexAcpClient();
        vi.spyOn(client.agent as any, "restartCodexClient").mockResolvedValue(replacement.codexAcpClient);
        await client.request(acp.methods.agent.providers.set, setProviderParams());
        await settle();

        const afterRestart = toolCallUpdates(client.transcript.slice(beforeRestart));
        expect(afterRestart).toContainEqual(expect.objectContaining({
            sessionUpdate: "tool_call_update",
            toolCallId: "seg-bg",
            status: "failed",
        }));
        expect(afterRestart.some(update =>
            (update as {toolCallId?: string}).toolCallId === "call-bg",
        )).toBe(false);
        const delivery = (client.agent as any).clientDelivery;
        expect(delivery.toolCallStarts.startIdFor(sessionId, "call-bg")).toBeUndefined();
    });

    it('v1 AIR: fails early cards waiting for item/started and does not duplicate a taken-over card', async () => {
        const client = await connectSession(1, {
            v1ClientCapabilities: {_meta: {jetbrains: {air: {version: 1}}}},
        });
        closeClient = () => client.connection.close();

        client.emit(turnStarted("turn-early"));
        client.emit({
            method: "turn/toolCall/started",
            params: {threadId: sessionId, turnId: "turn-early", startId: "seg-orphan", tool: "exec_command", callId: null},
        });
        client.emit({
            method: "turn/toolCall/started",
            params: {threadId: sessionId, turnId: "turn-early", startId: "seg-linked", tool: "exec_command", callId: null},
        });
        client.emit({
            method: "turn/toolCall/resolved",
            params: {
                threadId: sessionId, turnId: "turn-early", startId: "seg-linked",
                callId: "call-linked", outcome: "linked",
            },
        });
        client.emit({
            method: "turn/toolCall/started",
            params: {threadId: sessionId, turnId: "turn-early", startId: "seg-taken", tool: "exec_command", callId: null},
        });
        client.emit({
            method: "turn/toolCall/resolved",
            params: {
                threadId: sessionId, turnId: "turn-early", startId: "seg-taken",
                callId: "call-taken", outcome: "linked",
            },
        });
        client.emit(itemStarted(commandExecutionItem("call-taken"), "turn-early"));
        await settle();
        const beforeUpdates = client.transcript.flatMap(entry =>
            "sessionUpdate" in entry ? [entry.sessionUpdate] : []);
        for (const startId of ["seg-orphan", "seg-linked", "seg-taken"]) {
            expect(beforeUpdates).toContainEqual(expect.objectContaining({
                sessionUpdate: "tool_call",
                toolCallId: startId,
                status: "in_progress",
            }));
        }

        const beforeRestart = client.transcript.length;
        const replacement = createReplacementCodexAcpClient();
        vi.spyOn(client.agent as any, "restartCodexClient").mockResolvedValue(replacement.codexAcpClient);
        await client.request(acp.methods.agent.providers.set, setProviderParams());
        await settle();

        const afterRestart = toolCallUpdates(client.transcript.slice(beforeRestart));
        const failed = afterRestart.filter(update =>
            (update as {status?: string}).status === "failed");
        expect(failed.map(update => (update as {toolCallId: string}).toolCallId)).toEqual([
            "seg-orphan",
            "seg-linked",
            "seg-taken",
        ]);
        for (const update of failed) {
            expect(update).toEqual(expect.objectContaining({
                sessionUpdate: "tool_call_update",
                content: [{type: "content", content: {
                    type: "text",
                    text: "Tool call failed: the nuwax-harness process exited before it finished.",
                }}],
            }));
        }
        expect(afterRestart.some(update =>
            (update as {toolCallId?: string}).toolCallId?.startsWith("call-"),
        )).toBe(false);
        const delivery = (client.agent as any).clientDelivery;
        expect(delivery.toolCallStarts.startIdFor(sessionId, "call-linked")).toBeUndefined();
        expect(delivery.toolCallStarts.startIdFor(sessionId, "call-taken")).toBeUndefined();
    });

    it('v2: fails a background command from a completed turn after the provider restarts', async () => {
        const client = await connectSession(2);
        closeClient = () => client.connection.close();
        confirmLiveBackground(client, "call-bg");

        client.emit(turnStarted("turn-bg"));
        client.emit(itemStarted(backgroundCommandExecutionItem("call-bg"), "turn-bg"));
        await settle();
        expect(toolCallUpdates(client.transcript)).toContainEqual(expect.objectContaining({
            sessionUpdate: "tool_call_update",
            toolCallId: "call-bg",
            status: "in_progress",
        }));

        client.emit(turnCompleted("turn-bg"));
        await settle();
        // The completed turn leaves the background process running.
        expect(toolCallUpdates(client.transcript).some(update =>
            (update as {toolCallId?: string, status?: string}).toolCallId === "call-bg"
            && (update as {status?: string}).status === "failed",
        )).toBe(false);

        const beforeRestart = client.transcript.length;
        const replacement = createReplacementCodexAcpClient();
        vi.spyOn(client.agent as any, "restartCodexClient").mockResolvedValue(replacement.codexAcpClient);
        await client.request(acpV2.methods.agent.providers.set, setProviderParams());
        await settle();

        const afterRestart = client.transcript.slice(beforeRestart);
        expect(toolCallUpdates(afterRestart)).toContainEqual(expect.objectContaining({
            sessionUpdate: "tool_call_update",
            toolCallId: "call-bg",
            status: "failed",
            content: [{type: "content", content: {
                type: "text",
                text: "Tool call failed: the nuwax-harness process exited before it finished.",
            }}],
        }));
        expect(afterRestart).toContainEqual({
            sessionUpdate: {
                sessionUpdate: "terminal_update",
                terminalId: "call-bg",
                exitStatus: {exitCode: null, signal: null},
            },
        });
    });

    it('v1 AIR: fails an earlier-turn background process during restart while a newer foreground turn runs', async () => {
        const client = await connectSession(1, {
            v1ClientCapabilities: {_meta: {jetbrains: {air: {version: 1}}}},
        });
        closeClient = () => client.connection.close();
        confirmLiveBackground(client, "call-old");

        client.emit(turnStarted("turn-old"));
        client.emit({
            method: "turn/toolCall/started",
            params: {threadId: sessionId, turnId: "turn-old", startId: "seg-old", tool: "exec_command", callId: null},
        });
        client.emit({
            method: "turn/toolCall/resolved",
            params: {
                threadId: sessionId, turnId: "turn-old", startId: "seg-old",
                callId: "call-old", outcome: "linked",
            },
        });
        client.emit(itemStarted(backgroundCommandExecutionItem("call-old"), "turn-old"));
        await settle();
        client.emit(turnCompleted("turn-old"));
        await settle();

        client.emit(turnStarted("turn-new"));
        client.emit(itemStarted(commandExecutionItem("work-new"), "turn-new"));
        await settle();

        const beforeRestart = client.transcript.length;
        const replacement = createReplacementCodexAcpClient();
        vi.spyOn(client.agent as any, "restartCodexClient").mockResolvedValue(replacement.codexAcpClient);
        await client.request(acp.methods.agent.providers.set, setProviderParams());
        await settle();

        const afterRestart = toolCallUpdates(client.transcript.slice(beforeRestart));
        const failedIds = afterRestart
            .filter(update => (update as {status?: string}).status === "failed")
            .map(update => (update as {toolCallId: string}).toolCallId)
            .sort();
        expect(failedIds).toEqual(["seg-old", "work-new"]);
        expect(afterRestart.some(update =>
            (update as {toolCallId?: string}).toolCallId === "call-old",
        )).toBe(false);
        expect(afterRestart).toContainEqual(expect.objectContaining({
            sessionUpdate: "tool_call_update",
            toolCallId: "seg-old",
            status: "failed",
            content: [{type: "content", content: {
                type: "text",
                text: "Tool call failed: the nuwax-harness process exited before it finished.",
            }}],
        }));
        const delivery = (client.agent as any).clientDelivery;
        expect(delivery.toolCallStarts.startIdFor(sessionId, "call-old")).toBeUndefined();
    });

    it('v2: an unowned failed turn closes its foreground command but keeps an older background process', async () => {
        const client = await connectSession(2);
        closeClient = () => client.connection.close();
        confirmLiveBackground(client, "bg-old");

        client.emit(turnStarted("turn-old"));
        client.emit(itemStarted(backgroundCommandExecutionItem("bg-old"), "turn-old"));
        await settle();
        client.emit(turnCompleted("turn-old"));
        await settle();
        client.emit(turnStarted("turn-fail"));
        client.emit(itemStarted(commandExecutionItem("fg-fail"), "turn-fail"));
        await settle();

        client.emit({
            method: "error",
            params: {
                threadId: sessionId, turnId: "turn-fail", willRetry: false,
                error: {
                    message: "Output token limit reached.", codexErrorInfo: "outputLimitExceeded",
                    additionalDetails: null, misalignment: null,
                },
            },
        });
        client.emit(turnFinished("failed", "turn-fail"));
        await settle();

        const updates = toolCallUpdates(client.transcript);
        expect(updates).toContainEqual(expect.objectContaining({
            toolCallId: "fg-fail",
            status: "failed",
            content: [{type: "content", content: {
                type: "text",
                text: "Tool call failed: the turn ended before it finished.",
            }}],
        }));
        expect(updates.some(update =>
            (update as {toolCallId?: string, status?: string}).toolCallId === "bg-old"
            && (update as {status?: string}).status === "failed",
        )).toBe(false);
        expect(JSON.stringify(client.transcript))
            .not.toContain("nuwax-harness process exited before it finished");
        expect(stateUpdates(client.transcript).at(-1)).toEqual({state: "idle", stopReason: "error"});

        client.emit(itemCompleted(backgroundCommandExecutionItem("bg-old", "completed"), "turn-old"));
        await settle();
        const backgroundUpdates = toolCallUpdates(client.transcript).filter(update =>
            (update as {toolCallId?: string}).toolCallId === "bg-old");
        expect(backgroundUpdates.at(-1)).toMatchObject({status: "completed"});
        expect(backgroundUpdates.some(update =>
            (update as {status?: string}).status === "failed",
        )).toBe(false);
    });

    it('v2: a prompt-owned failed turn closes its foreground command but keeps an older background process', async () => {
        const client = await connectSession(2);
        closeClient = () => client.connection.close();
        confirmLiveBackground(client, "bg-old");

        const first = client.sendPrompt([{type: "text", text: "Start a background process"}]);
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
        const firstUser = client.turnStartParams[0]!["clientUserMessageId"] as string;
        client.emit(turnStarted("turn-1"));
        client.emit(itemCompleted(userMessageItem(firstUser), "turn-1"));
        client.emit(itemStarted(backgroundCommandExecutionItem("bg-old"), "turn-1"));
        await first;
        client.emit(turnCompleted("turn-1"));
        await client.promptRunFinished(0);
        await settle();

        const second = client.sendPrompt([{type: "text", text: "Fail on the output limit"}]);
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(2));
        const secondUser = client.turnStartParams[1]!["clientUserMessageId"] as string;
        client.emit(turnStarted("turn-2"));
        client.emit(itemCompleted(userMessageItem(secondUser), "turn-2"));
        client.emit(itemStarted(commandExecutionItem("fg-fail"), "turn-2"));
        await second;

        client.emit({
            method: "error",
            params: {
                threadId: sessionId, turnId: "turn-2", willRetry: false,
                error: {
                    message: "Output token limit reached.", codexErrorInfo: "outputLimitExceeded",
                    additionalDetails: null, misalignment: null,
                },
            },
        });
        client.emit(turnFinished("failed", "turn-2"));
        await client.promptRunFinished(1);
        await settle();

        const updates = toolCallUpdates(client.transcript);
        expect(updates).toContainEqual(expect.objectContaining({
            toolCallId: "fg-fail",
            status: "failed",
            content: [{type: "content", content: {
                type: "text",
                text: "Tool call failed: the turn ended before it finished.",
            }}],
        }));
        expect(updates.some(update =>
            (update as {toolCallId?: string, status?: string}).toolCallId === "bg-old"
            && (update as {status?: string}).status === "failed",
        )).toBe(false);
        expect(JSON.stringify(client.transcript))
            .not.toContain("nuwax-harness process exited before it finished");
        expect(stateUpdates(client.transcript).at(-1)).toEqual({state: "idle", stopReason: "error"});

        client.emit(itemCompleted(backgroundCommandExecutionItem("bg-old", "completed"), "turn-1"));
        await settle();
        const backgroundUpdates = toolCallUpdates(client.transcript).filter(update =>
            (update as {toolCallId?: string}).toolCallId === "bg-old");
        expect(backgroundUpdates.at(-1)).toMatchObject({status: "completed"});
        expect(backgroundUpdates.some(update =>
            (update as {status?: string}).status === "failed",
        )).toBe(false);
    });

    it('v2: a failed turn retains an unconfirmed processId command until its real completion', async () => {
        const client = await connectSession(2);
        closeClient = () => client.connection.close();
        // The live background list is empty, which cannot distinguish a
        // foreground command from a background one whose completion is queued.

        client.emit(turnStarted("turn-fail"));
        client.emit(itemStarted(backgroundCommandExecutionItem("echo-fg"), "turn-fail"));
        await settle();
        client.emit(turnFinished("failed", "turn-fail"));
        await settle();

        expect(toolCallUpdates(client.transcript).some(update =>
            (update as {toolCallId?: string, status?: string}).toolCallId === "echo-fg"
            && (update as {status?: string}).status === "failed",
        )).toBe(false);
        expect(JSON.stringify(client.transcript))
            .not.toContain("nuwax-harness process exited before it finished");

        client.emit(itemCompleted(backgroundCommandExecutionItem("echo-fg", "completed"), "turn-fail"));
        await settle();
        const updates = toolCallUpdates(client.transcript).filter(update =>
            (update as {toolCallId?: string}).toolCallId === "echo-fg",
        );
        expect(updates.at(-1)).toMatchObject({status: "completed"});
        expect(updates.some(update =>
            (update as {status?: string}).status === "failed",
        )).toBe(false);
    });

    it('v2: a completed turn retains an unconfirmed processId command and fails it only when the engine exits', async () => {
        const client = await connectSession(2);
        closeClient = () => client.connection.close();
        // No live background terminal confirms `echo-old` after its turn, but
        // absence from the list alone is not proof that the tool already failed.

        client.emit(turnStarted("turn-old"));
        client.emit(itemStarted(backgroundCommandExecutionItem("echo-old"), "turn-old"));
        await settle();
        client.emit(turnCompleted("turn-old"));
        await settle();
        expect(toolCallUpdates(client.transcript).some(update =>
            (update as {toolCallId?: string, status?: string}).toolCallId === "echo-old"
            && (update as {status?: string}).status === "failed",
        )).toBe(false);

        const beforeRestart = client.transcript.length;
        const replacement = createReplacementCodexAcpClient();
        vi.spyOn(client.agent as any, "restartCodexClient").mockResolvedValue(replacement.codexAcpClient);
        await client.request(acpV2.methods.agent.providers.set, setProviderParams());
        await settle();

        const restartUpdates = toolCallUpdates(client.transcript.slice(beforeRestart));
        expect(restartUpdates).toContainEqual(expect.objectContaining({
            toolCallId: "echo-old",
            status: "failed",
            content: [{type: "content", content: {
                type: "text",
                text: "Tool call failed: the nuwax-harness process exited before it finished.",
            }}],
        }));
        expect(restartUpdates.filter(update =>
            (update as {toolCallId?: string}).toolCallId === "echo-old"
            && (update as {status?: string}).status === "failed",
        )).toHaveLength(1);
    });
});
