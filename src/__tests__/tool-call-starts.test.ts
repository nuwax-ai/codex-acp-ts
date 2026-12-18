import {describe, expect, it, vi} from "vitest";
import type {AcpClientConnection} from "../ACPSessionConnection";
import {AcpClientDelivery} from "../AcpClientDelivery";
import {CodexEventHandler} from "../CodexEventHandler";
import {createTestEventHandler, createTestSessionState} from "./acp-test-utils";
import type {ServerNotification} from "../app-server/ServerNotification";

function createHarness(capabilitiesMeta: Record<string, unknown> = {jetbrains: {air: {version: 1}}}) {
    const state = createTestSessionState();
    state.clientCapabilities = (state.clientCapabilities.constructor as typeof import("../tool-calls/ClientCapabilities").ClientCapabilities)
        .from({_meta: capabilitiesMeta});
    const updates: unknown[] = [];
    const connection = {
        notify: vi.fn(async (_method: unknown, params: {update?: unknown}) => {
            if (params?.update !== undefined) updates.push(params.update);
        }),
        request: vi.fn(),
    } as unknown as AcpClientConnection;
    const handler = createTestEventHandler(connection, state);
    const emit = (notification: ServerNotification) => handler.handleSessionScopedNotification(notification);
    return {state, updates, emit, connection};
}

function createDeliveringHarness() {
    const updates: unknown[] = [];
    const connection = {
        notify: vi.fn(async (_method: unknown, params: {update?: unknown}) => {
            if (params?.update !== undefined) updates.push(params.update);
        }),
        request: vi.fn(),
    } as unknown as AcpClientConnection;
    // The real server hands handlers the delivery connection and shares its
    // ToolCallStarts registry; the raw test connection bypasses aliasing.
    const delivery = new AcpClientDelivery(connection);
    const state = createTestSessionState({toolCallStarts: delivery.toolCallStarts});
    state.clientCapabilities = (state.clientCapabilities.constructor as typeof import("../tool-calls/ClientCapabilities").ClientCapabilities)
        .from({_meta: {jetbrains: {air: {version: 1}}}});
    const handler = createTestEventHandler(delivery.asClientConnection(), state);
    return {
        state,
        updates,
        handler,
        delivery,
        emit: (notification: ServerNotification) => handler.handleSessionScopedNotification(notification),
    };
}

const started = (startId: string, tool: string): ServerNotification => ({
    method: "turn/toolCall/started",
    params: {threadId: "session-id", turnId: "turn-1", startId, tool, callId: null},
});
const resolved = (startId: string, callId: string | null, outcome: "linked" | "unconfirmed" | "not_executed" | "interrupted"): ServerNotification => ({
    method: "turn/toolCall/resolved",
    params: {threadId: "session-id", turnId: "turn-1", startId, callId, outcome},
});

function commandItem(status: "inProgress" | "completed" = "inProgress") {
    return {
        type: "commandExecution" as const,
        id: "call-bg",
        pluginId: null,
        scriptPath: null,
        command: "sleep 600",
        cwd: "/workspace",
        processId: "42",
        source: "unifiedExecStartup" as const,
        status,
        commandActions: [],
        aggregatedOutput: null,
        exitCode: null,
        durationMs: null,
    };
}

function turn(status: "failed" | "completed" | "interrupted") {
    return {
        id: "turn-1",
        items: [],
        rootTurnId: null,
        itemsView: "full" as const,
        status,
        error: null,
        startedAt: null,
        completedAt: null,
        durationMs: null,
    };
}

describe("tool call start signals (nuwax-harness NW-566)", () => {
    it("shows an early in-progress card for AIR clients and resolves it without an item", async () => {
        const {updates, emit} = createHarness();
        await emit(started("seg-0", "exec_command"));
        // A duplicate signal never opens a second card.
        await emit(started("seg-0", "exec_command"));
        await emit(resolved("seg-0", "call_abc", "unconfirmed"));
        // Terminal already sent: a late resolution is ignored.
        await emit(resolved("seg-0", "call_abc", "not_executed"));
        expect(updates).toEqual([
            {sessionUpdate: "tool_call", toolCallId: "seg-0", title: "exec_command", status: "in_progress"},
            {
                sessionUpdate: "tool_call_update",
                toolCallId: "seg-0",
                status: "failed",
                content: [{type: "content", content: {type: "text", text: expect.stringContaining("not executed")}}],
            },
        ]);
    });

    it("completes the card without text when the call handled nothing visible", async () => {
        const {updates, emit} = createHarness();
        await emit(started("call_1", "update_plan"));
        await emit(resolved("call_1", "call_1", "linked"));
        await emit(resolved("call_1", "call_1", "not_executed"));
        expect(updates).toEqual([
            {sessionUpdate: "tool_call", toolCallId: "call_1", title: "update_plan", status: "in_progress"},
            {sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "completed"},
        ]);
    });

    it("shows nothing to clients without the AIR tool call contract", async () => {
        const {updates, emit} = createHarness({});
        await emit(started("seg-0", "exec_command"));
        await emit(resolved("seg-0", "call_abc", "interrupted"));
        expect(updates).toEqual([]);
    });

    it("keeps an early card's alias alive for a background call across a failed turn", async () => {
        const {state, updates, emit, handler} = createDeliveringHarness();
        state.currentTurnId = "turn-1";
        await emit(started("seg-bg", "exec_command"));
        await emit(resolved("seg-bg", "call-bg", "linked"));
        await emit({
            method: "item/started",
            params: {threadId: "session-id", turnId: "turn-1", startedAtMs: 0, item: commandItem()},
        });
        await emit({
            method: "turn/completed",
            params: {threadId: "session-id", turn: turn("failed")},
        });
        // The failed turn must not fabricate a failure for the terminal-owning
        // background call, and its alias must survive until real completion.
        expect(updates.some(update => (update as {status?: unknown}).status === "failed")).toBe(false);
        expect(state.toolCallStarts.startIdFor("session-id", "call-bg")).toBe("seg-bg");

        // The prompt-local handler is disposed when session/prompt returns;
        // the background alias belongs to the session/call lifecycle and
        // must survive that disposal.
        await handler.dispose();
        updates.length = 0;
        await emit({
            method: "item/completed",
            params: {
                threadId: "session-id",
                turnId: "turn-1",
                completedAtMs: 1,
                item: commandItem("completed"),
            },
        });
        // The late completion lands on the early card, not a second raw-id card.
        expect(updates).toContainEqual(expect.objectContaining({
            sessionUpdate: "tool_call_update",
            toolCallId: "seg-bg",
            status: "completed",
        }));
        expect(updates.some(update => (update as {toolCallId?: unknown}).toolCallId === "call-bg")).toBe(false);
        // The alias is forgotten after the real completion.
        expect(state.toolCallStarts.startIdFor("session-id", "call-bg")).toBeUndefined();
    });

    it("keeps a retained background alias through a later completed turn", async () => {
        const {state, updates, emit} = createDeliveringHarness();
        state.currentTurnId = "turn-1";
        await emit(started("seg-bg", "exec_command"));
        await emit(resolved("seg-bg", "call-bg", "linked"));
        await emit({
            method: "item/started",
            params: {threadId: "session-id", turnId: "turn-1", startedAtMs: 0, item: commandItem()},
        });
        await emit({
            method: "turn/completed",
            params: {threadId: "session-id", turn: turn("failed")},
        });
        updates.length = 0;

        // A following prompt can complete normally before the background
        // command exits; that turn end must not forget the earlier card.
        state.currentTurnId = "turn-2";
        await emit({
            method: "turn/completed",
            params: {threadId: "session-id", turn: turn("completed")},
        });
        expect(state.toolCallStarts.startIdFor("session-id", "call-bg")).toBe("seg-bg");
        // A further normal turn ending does not lose the long-lived alias either.
        state.currentTurnId = "turn-3";
        await emit({
            method: "turn/completed",
            params: {threadId: "session-id", turn: turn("completed")},
        });
        expect(state.toolCallStarts.startIdFor("session-id", "call-bg")).toBe("seg-bg");
        await emit({
            method: "item/completed",
            params: {
                threadId: "session-id",
                turnId: "turn-1",
                completedAtMs: 1,
                item: commandItem("completed"),
            },
        });
        expect(updates).toContainEqual(expect.objectContaining({
            sessionUpdate: "tool_call_update",
            toolCallId: "seg-bg",
            status: "completed",
        }));
        expect(updates.some(update => (update as {toolCallId?: unknown}).toolCallId === "call-bg")).toBe(false);
    });

    it("scopes prompt-dispose and session-close alias cleanup to one session", async () => {
        const {state, delivery, handler} = createDeliveringHarness();
        delivery.toolCallStarts.begin("session-id", "seg-main", "exec_command");
        delivery.toolCallStarts.link("session-id", "seg-main", "call-main");
        delivery.toolCallStarts.begin("other-session", "seg-other", "exec_command");
        delivery.toolCallStarts.link("other-session", "seg-other", "call-other");
        delivery.toolCallStarts.markBackground("session-id", ["call-main"]);

        await handler.dispose();
        expect(state.toolCallStarts.startIdFor("session-id", "call-main")).toBe("seg-main");
        expect(delivery.toolCallStarts.startIdFor("other-session", "call-other")).toBe("seg-other");

        delivery.closeSession("session-id");
        expect(delivery.toolCallStarts.startIdFor("session-id", "call-main")).toBeUndefined();
        expect(delivery.toolCallStarts.startIdFor("other-session", "call-other")).toBe("seg-other");
    });
});

describe("AcpClientDelivery tool call start aliasing", () => {
    it("re-keys the confirmed item's events onto the early card and downgrades its start to an update", async () => {
        const sessionId = "session-id";
        const sent: unknown[] = [];
        const delivery = new AcpClientDelivery({
            notify: vi.fn(async (_method: string, params: {update: unknown}) => {
                sent.push(params.update);
            }),
            request: vi.fn(),
        } as unknown as AcpClientConnection);
        expect(delivery.toolCallStarts.begin(sessionId, "seg-0", "exec_command")).toBe(true);
        delivery.toolCallStarts.link(sessionId, "seg-0", "call_abc");

        // The early card itself.
        await delivery.notify("session/update", {sessionId, update: {sessionUpdate: "tool_call", toolCallId: "seg-0", title: "exec_command", status: "in_progress"}});
        // The item's own start, keyed by call_id.
        await delivery.notify("session/update", {sessionId, update: {sessionUpdate: "tool_call", toolCallId: "call_abc", title: "exec `echo hi`", status: "in_progress"}});
        await delivery.notify("session/update", {sessionId, update: {sessionUpdate: "tool_call_update", toolCallId: "call_abc", status: "completed"}});
        // Unrelated tool calls are untouched.
        await delivery.notify("session/update", {sessionId, update: {sessionUpdate: "tool_call", toolCallId: "other", title: "other", status: "in_progress"}});

        expect(sent).toEqual([
            {sessionUpdate: "tool_call", toolCallId: "seg-0", title: "exec_command", status: "in_progress"},
            // Downgraded to an update: only the changed title is sent, the
            // unchanged in_progress status is not repeated.
            {sessionUpdate: "tool_call_update", toolCallId: "seg-0", title: "exec `echo hi`"},
            {sessionUpdate: "tool_call_update", toolCallId: "seg-0", status: "completed"},
            {sessionUpdate: "tool_call", toolCallId: "other", title: "other", status: "in_progress"},
        ]);
        // Turn end forgets the alias: later events with that call id are not re-keyed.
        delivery.toolCallStarts.release(sessionId);
        sent.length = 0;
        await delivery.notify("session/update", {sessionId, update: {sessionUpdate: "tool_call_update", toolCallId: "call_abc", status: "completed"}});
        expect(sent).toEqual([{sessionUpdate: "tool_call_update", toolCallId: "call_abc", status: "completed"}]);
    });

    it("keeps the early card id on a permission request", async () => {
        const request = vi.fn().mockResolvedValue({outcome: {outcome: "cancelled"}});
        const delivery = new AcpClientDelivery({notify: vi.fn(), request} as unknown as AcpClientConnection);
        delivery.toolCallStarts.begin("s", "seg-0", "exec_command");
        delivery.toolCallStarts.link("s", "seg-0", "call_abc");
        await delivery.request("session/request_permission", {
            sessionId: "s",
            toolCall: {toolCallId: "call_abc", title: "run"},
            options: [{optionId: "allow", name: "Allow", kind: "allow"}],
        });
        expect(request.mock.calls[0]?.[1].toolCall.toolCallId).toBe("seg-0");
    });
});
