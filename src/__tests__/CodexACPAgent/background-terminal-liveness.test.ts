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

    it("bounds a failed prompt-owned turn with a pending command candidate and retains the card", async () => {
        const client = await connectSession(2);
        closeClient = () => client.connection.close();
        const list = vi.fn(async () => await new Promise<never>(() => {}));
        client.setCodexResponse("thread/backgroundTerminals/list", list);

        const response = client.sendPrompt([{type: "text", text: "Run a command"}]);
        await vi.waitFor(() => expect(client.turnStartParams).toHaveLength(1));
        const clientUserMessageId = client.turnStartParams[0]!["clientUserMessageId"] as string;
        client.emit(turnStarted());
        client.emit(itemCompleted(userMessageItem(clientUserMessageId)));
        client.emit(itemStarted(backgroundCommandExecutionItem("echo-candidate")));
        await settle();
        await response;
        const failedAt = Date.now();
        client.emit({
            method: "error",
            params: {
                threadId: sessionId, turnId: "turn-1", willRetry: false,
                error: {
                    message: "Output token limit reached.", codexErrorInfo: "outputLimitExceeded",
                    additionalDetails: null, misalignment: null,
                },
            },
        });
        client.emit(turnFinished("failed", "turn-1"));

        await vi.waitFor(() => expect(stateUpdates(client.transcript).at(-1)).toEqual({
            state: "idle",
            stopReason: "error",
        }), {timeout: 3000});
        expect(Date.now() - failedAt).toBeLessThan(2800);
        expect(list).toHaveBeenCalledOnce();
        expect(toolCallUpdates(client).some(update =>
            (update as {toolCallId?: string, status?: string}).toolCallId === "echo-candidate"
            && (update as {status?: string}).status === "failed",
        )).toBe(false);
        await client.promptRunFinished();

        client.emit(itemCompleted(backgroundCommandExecutionItem("echo-candidate", "completed"), "turn-1"));
        await settle();
        const candidateUpdates = toolCallUpdates(client).filter(update =>
            (update as {toolCallId?: string}).toolCallId === "echo-candidate",
        );
        expect(candidateUpdates.at(-1)).toMatchObject({status: "completed"});
        expect(candidateUpdates.some(update =>
            (update as {status?: string}).status === "failed",
        )).toBe(false);
    });

    it.each(["error", "timeout", "empty"] as const)(
        "keeps an unconfirmed command and its early alias through a first %s lookup and completes it once",
        async mode => {
            const client = await connectSession(1, {
                v1ClientCapabilities: {_meta: {jetbrains: {air: {version: 1}}}},
            });
            closeClient = () => client.connection.close();
            const list = vi.fn(async () => {
                if (mode === "error") throw new Error("background terminal list failed");
                if (mode === "timeout") return await new Promise<never>(() => {});
                return {data: [], nextCursor: null};
            });
            client.setCodexResponse("thread/backgroundTerminals/list", list);

            client.emit(turnStarted("turn-fail"));
            client.emit({
                method: "turn/toolCall/started",
                params: {
                    threadId: sessionId, turnId: "turn-fail",
                    startId: "seg-review", tool: "exec_command", callId: null,
                },
            });
            client.emit({
                method: "turn/toolCall/resolved",
                params: {
                    threadId: sessionId, turnId: "turn-fail",
                    startId: "seg-review", callId: "call-review", outcome: "linked",
                },
            });
            client.emit(itemStarted(backgroundCommandExecutionItem("call-review"), "turn-fail"));
            await settle();

            client.emit(turnFinished("failed", "turn-fail"));
            await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
            if (mode === "timeout") {
                await new Promise(resolve => setTimeout(resolve, 1150));
            } else {
                await settle();
            }

            const beforeCompletion = toolCallUpdates(client);
            expect(beforeCompletion.some(update =>
                (update as {toolCallId?: string, status?: string}).toolCallId === "seg-review"
                && (update as {status?: string}).status === "failed",
            )).toBe(false);
            expect(beforeCompletion.some(update =>
                (update as {toolCallId?: string}).toolCallId === "call-review",
            )).toBe(false);
            const delivery = (client.agent as any).clientDelivery;
            expect(delivery.toolCallStarts.startIdFor(sessionId, "call-review")).toBe("seg-review");

            client.emit(itemCompleted(backgroundCommandExecutionItem("call-review", "completed"), "turn-fail"));
            await settle();

            const reviewUpdates = toolCallUpdates(client).filter(update =>
                ["seg-review", "call-review"].includes((update as {toolCallId: string}).toolCallId),
            );
            expect(reviewUpdates.filter(update =>
                (update as {toolCallId?: string, status?: string}).toolCallId === "seg-review"
                && (update as {status?: string}).status === "completed",
            )).toHaveLength(1);
            expect(reviewUpdates.some(update =>
                (update as {toolCallId?: string}).toolCallId === "call-review",
            )).toBe(false);
            expect(reviewUpdates.some(update =>
                (update as {status?: string}).status === "failed",
            )).toBe(false);
            expect(delivery.toolCallStarts.startIdFor(sessionId, "call-review")).toBeUndefined();
        },
    );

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

    it("preserves an older uncertain card and its early alias when a later turn is interrupted", async () => {
        const client = await connectSession(1, {
            v1ClientCapabilities: {_meta: {jetbrains: {air: {version: 1}}}},
        });
        closeClient = () => client.connection.close();
        const list = vi.fn(async () => ({data: [], nextCursor: null}));
        client.setCodexResponse("thread/backgroundTerminals/list", list);

        client.emit(turnStarted("turn-old"));
        client.emit({
            method: "turn/toolCall/started",
            params: {
                threadId: sessionId, turnId: "turn-old",
                startId: "seg-review", tool: "exec_command", callId: null,
            },
        });
        client.emit({
            method: "turn/toolCall/resolved",
            params: {
                threadId: sessionId, turnId: "turn-old",
                startId: "seg-review", callId: "call-review", outcome: "linked",
            },
        });
        client.emit(itemStarted(backgroundCommandExecutionItem("call-review"), "turn-old"));
        await settle();
        client.emit(turnCompleted("turn-old"));
        await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
        await settle();

        client.emit(turnStarted("turn-interrupt"));
        client.emit({
            method: "turn/toolCall/started",
            params: {
                threadId: sessionId, turnId: "turn-interrupt",
                startId: "seg-current", tool: "exec_command", callId: null,
            },
        });
        client.emit({
            method: "turn/toolCall/resolved",
            params: {
                threadId: sessionId, turnId: "turn-interrupt",
                startId: "seg-current", callId: "call-current", outcome: "linked",
            },
        });
        client.emit(itemStarted(commandExecutionItem("call-current"), "turn-interrupt"));
        await settle();

        client.emit(turnFinished("interrupted", "turn-interrupt"));
        await settle();

        const interrupted = toolCallUpdates(client).filter(update =>
            (update as {toolCallId?: string}).toolCallId === "seg-current",
        );
        expect(interrupted).toContainEqual(expect.objectContaining({
            status: "failed",
            content: [{type: "content", content: {type: "text", text: "Tool call cancelled."}}],
        }));
        const beforeCompletion = toolCallUpdates(client);
        expect(beforeCompletion.some(update =>
            (update as {toolCallId?: string, status?: string}).toolCallId === "seg-review"
            && (update as {status?: string}).status === "failed",
        )).toBe(false);
        const delivery = (client.agent as any).clientDelivery;
        expect(delivery.toolCallStarts.startIdFor(sessionId, "call-current")).toBeUndefined();
        expect(delivery.toolCallStarts.startIdFor(sessionId, "call-review")).toBe("seg-review");

        client.emit(itemCompleted(backgroundCommandExecutionItem("call-review", "completed"), "turn-old"));
        await settle();
        const reviewUpdates = toolCallUpdates(client).filter(update =>
            ["seg-review", "call-review"].includes((update as {toolCallId: string}).toolCallId),
        );
        expect(reviewUpdates.filter(update =>
            (update as {toolCallId?: string, status?: string}).toolCallId === "seg-review"
            && (update as {status?: string}).status === "completed",
        )).toHaveLength(1);
        expect(reviewUpdates.some(update =>
            (update as {toolCallId?: string, status?: string}).toolCallId === "seg-review"
            && (update as {status?: string}).status === "failed",
        )).toBe(false);
        expect(reviewUpdates.some(update =>
            (update as {toolCallId?: string}).toolCallId === "call-review",
        )).toBe(false);
        expect(delivery.toolCallStarts.startIdFor(sessionId, "call-review")).toBeUndefined();
    });

    it("does not make a later tool-less turn wait for an older uncertain command", async () => {
        const client = await connectSession(2);
        closeClient = () => client.connection.close();
        let listCalls = 0;
        const list = vi.fn(async () => {
            listCalls += 1;
            if (listCalls === 1) return {data: [], nextCursor: null};
            return await new Promise<never>(() => {});
        });
        client.setCodexResponse("thread/backgroundTerminals/list", list);

        client.emit(turnStarted("turn-old"));
        client.emit(itemStarted(backgroundCommandExecutionItem("old-candidate"), "turn-old"));
        await settle();
        client.emit(turnCompleted("turn-old"));
        await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
        await settle();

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
        await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
        await new Promise(resolve => setTimeout(resolve, 1050));
        expect(toolCallUpdates(client).some(update =>
            (update as {toolCallId?: string, status?: string}).toolCallId === "old-candidate"
            && (update as {status?: string}).status === "failed",
        )).toBe(false);
    });
});
