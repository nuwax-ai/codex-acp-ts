import {describe, expect, it} from "vitest";
import type {UpdateSessionEvent} from "../ACPSessionConnection";
import type {ThreadItem} from "../app-server/v2";
import {CodexSessionToolCalls, commandProcessId} from "../CodexSessionToolCalls";

function toolCallUpdate(update: UpdateSessionEvent) {
    if (update.sessionUpdate !== "tool_call_update") throw new Error(`expected tool_call_update, got ${update.sessionUpdate}`);
    return update;
}

describe("CodexSessionToolCalls background processes outliving their turn", () => {
    it("keeps a background command in progress when its turn ends abnormally and completes it later", () => {
        const calls = new CodexSessionToolCalls();
        calls.start("foreground-bash", {hasTerminal: false, background: false, turnId: "turn-1"});
        calls.start("background-find", {hasTerminal: true, background: true, turnId: "turn-1"});

        const updates = calls
            .finishOutstandingExceptBackground("Tool call failed: the turn ended before it finished.")
            .map(toolCallUpdate);

        // Only the foreground call is failed out; the background one is not
        // given a fabricated failure terminal.
        expect(updates.map(update => update.toolCallId)).toEqual(["foreground-bash"]);
        expect(updates[0]).toMatchObject({status: "failed"});
        expect(JSON.stringify(updates)).not.toContain("background-find");

        calls.clearExceptBackground();
        // The background call survives the turn's cleanup so its real
        // completion is still routed, and a later process restart can still
        // fail it if the engine dies first.
        expect(calls.isBackground("background-find")).toBe(true);
        expect(calls.isBackground("foreground-bash")).toBe(false);

        // The engine reports the real completion when the process exits.
        calls.complete("background-find");
        expect(calls.isBackground("background-find")).toBe(false);
    });

    it("still fails every open call, including background ones, when the engine process exits", () => {
        const calls = new CodexSessionToolCalls();
        calls.start("foreground-bash", {hasTerminal: false, background: false, turnId: "turn-1"});
        calls.start("background-find", {hasTerminal: true, background: true, turnId: "turn-1"});

        const updates = calls
            .finishOutstanding("Tool call failed: the nuwax-harness process exited before it finished.")
            .map(toolCallUpdate);

        expect(updates.map(update => update.toolCallId).sort()).toEqual(["background-find", "foreground-bash"]);
        // A background call owned a terminal, so the terminal exit is reported too.
        const background = updates.find(update => update.toolCallId === "background-find");
        expect(background).toMatchObject({
            _meta: {terminal_exit: {exit_code: null, signal: null, terminal_id: "background-find"}},
        });
        expect(calls.isBackground("background-find")).toBe(false);
    });

    it("fails a terminal-owning command without processId as foreground on a failed turn", () => {
        const calls = new CodexSessionToolCalls();
        calls.start("foreground-bash", {hasTerminal: true, background: false, turnId: "turn-1"});

        const updates = calls
            .finishOutstandingExceptBackground("Tool call failed: the turn ended before it finished.")
            .map(toolCallUpdate);

        expect(updates).toEqual([{
            sessionUpdate: "tool_call_update",
            toolCallId: "foreground-bash",
            status: "failed",
            content: [{type: "content", content: {
                type: "text",
                text: "Tool call failed: the turn ended before it finished.",
            }}],
            _meta: {terminal_exit: {exit_code: null, signal: null, terminal_id: "foreground-bash"}},
        }]);
        expect(calls.isBackground("foreground-bash")).toBe(false);
    });

    it("extracts only a non-empty processId from command executions", () => {
        const command = (processId: unknown) => ({
            type: "commandExecution",
            processId,
        }) as unknown as ThreadItem;

        expect(commandProcessId(command("42"))).toBe("42");
        expect(commandProcessId(command(""))).toBeUndefined();
        expect(commandProcessId(command(null))).toBeUndefined();
        expect(commandProcessId(command(undefined))).toBeUndefined();
        expect(commandProcessId({type: "fileChange"} as unknown as ThreadItem)).toBeUndefined();
    });

    it("keeps only commands confirmed live by itemId and processId at the turn boundary", () => {
        const calls = new CodexSessionToolCalls();
        calls.start("echo-fg", {hasTerminal: true, processId: "42", turnId: "turn-1"});
        calls.start("bg-live", {hasTerminal: true, processId: "84", turnId: "turn-1"});
        expect(calls.needsLiveConfirmation()).toBe(true);

        calls.applyConfirmedLiveProcesses(new Map([
            ["echo-fg", "different-process"],
            ["bg-live", "84"],
        ]));
        expect(calls.isBackground("echo-fg")).toBe(false);
        expect(calls.isBackground("bg-live")).toBe(true);
        expect(calls.needsLiveConfirmation()).toBe(true);

        calls.applyConfirmedLiveProcesses(new Map());
        expect(calls.isBackground("echo-fg")).toBe(false);
        expect(calls.isBackground("bg-live")).toBe(true);

        calls.applyConfirmedLiveProcesses(undefined);
        expect(calls.isBackground("echo-fg")).toBe(true);
        expect(calls.isBackground("bg-live")).toBe(true);
        expect(calls.needsLiveConfirmation()).toBe(false);
    });

    it("retains an inconclusive command candidate across turn cleanup until completion or engine exit", () => {
        const calls = new CodexSessionToolCalls();
        calls.start("candidate", {hasTerminal: true, processId: "42", turnId: "turn-1"});

        calls.applyConfirmedLiveProcesses(new Map());
        expect(calls.isBackground("candidate")).toBe(false);
        expect(calls.needsLiveConfirmation()).toBe(true);
        expect(calls.backgroundIds()).toEqual(["candidate"]);
        expect(calls.finishOutstandingExceptBackground(
            "Tool call failed: the turn ended before it finished.",
        ).map(toolCallUpdate)).toEqual([]);
        calls.clearExceptBackground();
        expect(calls.has("candidate")).toBe(true);

        calls.complete("candidate");
        expect(calls.has("candidate")).toBe(false);

        calls.start("candidate-2", {hasTerminal: true, processId: "84", turnId: "turn-1"});
        calls.applyConfirmedLiveProcesses(new Map());
        expect(calls.finishOutstanding(
            "Tool call failed: the nuwax-harness process exited before it finished.",
        ).map(toolCallUpdate).map(update => update.toolCallId)).toEqual(["candidate-2"]);
        expect(calls.has("candidate-2")).toBe(false);
    });

    it("scopes synchronous confirmation to the completing turn and interrupted cleanup to its own turn", () => {
        const calls = new CodexSessionToolCalls();
        calls.start("old-candidate", {hasTerminal: true, processId: "42", turnId: "turn-old"});
        calls.applyConfirmedLiveProcesses(new Map());

        expect(calls.needsLiveConfirmation()).toBe(true);
        expect(calls.needsLiveConfirmation("turn-old")).toBe(true);
        expect(calls.needsLiveConfirmation("turn-next")).toBe(false);

        calls.start("current", {hasTerminal: false, processId: "84", turnId: "turn-next"});
        expect(calls.needsLiveConfirmation("turn-next")).toBe(true);
        expect(calls.finishOutstandingForTurn("Tool call cancelled.", "turn-next").map(toolCallUpdate)
            .map(update => update.toolCallId)).toEqual(["current"]);
        expect(calls.has("old-candidate")).toBe(true);
        expect(calls.backgroundIds()).toEqual(["old-candidate"]);

        calls.start("unowned", {hasTerminal: false});
        expect(calls.finishOutstandingForTurn("Tool call cancelled.", "turn-next").map(toolCallUpdate)).toEqual([]);
        expect(calls.has("old-candidate")).toBe(true);
        expect(calls.has("unowned")).toBe(true);
    });
});
