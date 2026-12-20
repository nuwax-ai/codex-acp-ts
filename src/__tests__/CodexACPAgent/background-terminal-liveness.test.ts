import {afterEach, describe, expect, it, vi} from 'vitest';
import {
    sessionId,
    connectSession,
    turnStarted,
    turnCompleted,
    turnFinished,
    itemStarted,
    itemCompleted,
    userMessageItem,
    commandExecutionItem,
    settle,
    stateUpdates,
    type PromptSession,
} from './v2-prompt-harness';

let closeClient: (() => void) | null = null;

afterEach(() => {
    closeClient?.();
    closeClient = null;
});

function toolCallUpdates(client: PromptSession) {
    return client.transcript.flatMap(entry =>
        "sessionUpdate" in entry && entry.sessionUpdate.sessionUpdate === "tool_call_update"
            ? [entry.sessionUpdate]
            : []);
}

function backgroundCommandExecutionItem(
    id: string,
    status: "inProgress" | "completed" = "inProgress",
) {
    return {
        ...commandExecutionItem(id, status),
        processId: "42",
        source: "unifiedExecStartup" as const,
    };
}

describe("background terminal liveness", () => {
    it("finishes a tool-less ACP v1 prompt without waiting for background terminals", async () => {
        const client = await connectSession(1);
        closeClient = () => client.connection.close();
        const list = vi.fn(async () => await new Promise<never>(() => {}));
        client.setCodexResponse("thread/backgroundTerminals/list", list);

        const response = client.sendPrompt([{type: "text", text: "Hello"}]);
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
        client.emit(turnStarted());
        client.emit(itemCompleted(userMessageItem(null)));
        await settle();
        client.emit(turnCompleted());

        await expect(response).resolves.toMatchObject({stopReason: "end_turn"});
        expect(list).not.toHaveBeenCalled();
    });

    it("reaches idle for a tool-less ACP v2 prompt without waiting for background terminals", async () => {
        const client = await connectSession(2);
        closeClient = () => client.connection.close();
        const list = vi.fn(async () => await new Promise<never>(() => {}));
        client.setCodexResponse("thread/backgroundTerminals/list", list);

        const response = client.sendPrompt([{type: "text", text: "Hello"}]);
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
        const clientUserMessageId = client.turnStartParams[0]!["clientUserMessageId"] as string;
        client.emit(turnStarted());
        client.emit(itemCompleted(userMessageItem(clientUserMessageId)));
        await response;
        client.emit(turnCompleted());
        await client.promptRunFinished();
        await settle();

        expect(stateUpdates(client.transcript).at(-1)).toEqual({state: "idle", stopReason: "end_turn"});
        expect(list).not.toHaveBeenCalled();
    });

    it("bounds the liveness wait for a pending command candidate", async () => {
        const client = await connectSession(2);
        closeClient = () => client.connection.close();
        const list = vi.fn(async () => await new Promise<never>(() => {}));
        client.setCodexResponse("thread/backgroundTerminals/list", list);

        client.emit(turnStarted("turn-fail"));
        client.emit(itemStarted(backgroundCommandExecutionItem("echo-candidate"), "turn-fail"));
        await settle();
        client.emit(turnFinished("failed", "turn-fail"));

        await vi.waitFor(() => expect(toolCallUpdates(client)).toContainEqual(expect.objectContaining({
            toolCallId: "echo-candidate",
            status: "failed",
            content: [{type: "content", content: {
                type: "text",
                text: "Tool call failed: the turn ended before it finished.",
            }}],
        })), {timeout: 3000});
        expect(list).toHaveBeenCalledOnce();
    });

    it.each(["error", "empty"] as const)(
        "keeps a confirmed background card through a %s lookup and completes it once under its early id",
        async mode => {
            const client = await connectSession(1, {
                v1ClientCapabilities: {_meta: {jetbrains: {air: {version: 1}}}},
            });
            closeClient = () => client.connection.close();
            let phase: "initial" | "later" = "initial";
            const list = vi.fn(async () => {
                if (phase === "initial") {
                    return {
                        data: [{itemId: "call-review", processId: "42", command: "sleep 60"}],
                        nextCursor: null,
                    };
                }
                if (mode === "error") throw new Error("background terminal list failed");
                return {data: [], nextCursor: null};
            });
            client.setCodexResponse("thread/backgroundTerminals/list", list);

            client.emit(turnStarted("turn-review"));
            client.emit({
                method: "turn/toolCall/started",
                params: {
                    threadId: sessionId, turnId: "turn-review",
                    startId: "seg-review", tool: "exec_command", callId: null,
                },
            });
            client.emit({
                method: "turn/toolCall/resolved",
                params: {
                    threadId: sessionId, turnId: "turn-review",
                    startId: "seg-review", callId: "call-review", outcome: "linked",
                },
            });
            client.emit(itemStarted(backgroundCommandExecutionItem("call-review"), "turn-review"));
            await settle();
            client.emit(turnCompleted("turn-review"));
            await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1));
            await settle();

            phase = "later";
            client.emit(turnStarted("turn-fail"));
            client.emit(itemStarted(backgroundCommandExecutionItem("new-candidate"), "turn-fail"));
            await settle();
            client.emit(turnFinished("failed", "turn-fail"));
            await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
            await settle();

            const beforeCompletion = toolCallUpdates(client);
            expect(beforeCompletion.some(update =>
                (update as {toolCallId?: string}).toolCallId === "call-review",
            )).toBe(false);
            expect(beforeCompletion.some(update =>
                (update as {toolCallId?: string}).toolCallId === "seg-review"
                && (update as {status?: string}).status === "failed",
            )).toBe(false);
            const delivery = (client.agent as any).clientDelivery;
            expect(delivery.toolCallStarts.startIdFor(sessionId, "call-review")).toBe("seg-review");

            client.emit(itemCompleted(backgroundCommandExecutionItem("call-review", "completed"), "turn-review"));
            await settle();

            const reviewUpdates = toolCallUpdates(client).filter(update =>
                ["seg-review", "call-review"].includes((update as {toolCallId: string}).toolCallId),
            );
            expect(reviewUpdates.map(update => {
                const view = update as {toolCallId: string, status?: string};
                return [view.toolCallId, view.status];
            })).toContainEqual(["seg-review", "completed"]);
            expect(reviewUpdates.some(update =>
                (update as {toolCallId: string}).toolCallId === "call-review",
            )).toBe(false);
            expect(reviewUpdates.some(update =>
                (update as {status?: string}).status === "failed",
            )).toBe(false);
            expect(delivery.toolCallStarts.startIdFor(sessionId, "call-review")).toBeUndefined();
        },
    );
});
