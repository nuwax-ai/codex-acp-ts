import type {UpdateSessionEvent} from "./ACPSessionConnection";
import type {ThreadItem} from "./app-server/v2";
import {commandUsesTerminal} from "./tool-calls/reporters/CommandReporter";

/** Item types tracked as ordinary tool calls, without a separate lifecycle tracker. */
export const PLAIN_TOOL_CALL_ITEM_TYPES = new Set<ThreadItem["type"]>([
    "fileChange", "commandExecution", "mcpToolCall", "dynamicToolCall", "webSearch", "imageView", "imageGeneration",
]);

/** The engine-assigned process id of a command execution, when it has one. */
export function commandProcessId(item: ThreadItem): string | undefined {
    return item.type === "commandExecution" && typeof item.processId === "string" && item.processId.length > 0
        ? item.processId
        : undefined;
}

/**
 * Tracks tool-call items that reported `item/started` but not yet `item/completed`, for the item
 * types with no outstanding-item tracker of their own (`contextCompaction` has
 * `CodexSessionCompactions`; `collabAgentToolCall`/`subAgentActivity` have
 * `CodexSubagentEventRouter`). Session-owned, not handler-owned, so an item started under one
 * event handler and cut off before a later handler (or none) sees its completion can still be
 * found and failed out.
 */
export class CodexSessionToolCalls {
    private readonly open = new Map<string, {
        hasTerminal: boolean;
        /** Engine-confirmed live background process; retained across turn endings. */
        background: boolean;
        /**
         * A command candidate whose first live confirmation was inconclusive
         * (lookup failed, timed out, or did not list it while a completion may
         * still be queued). Keep its card and early alias until the real
         * completion or the engine exit closes it.
         */
        uncertain: boolean;
        /** Engine-assigned process id, matched against the live background terminal list. */
        processId?: string;
        turnId?: string;
    }>();

    start(
        itemId: string,
        options: {hasTerminal: boolean; background?: boolean; processId?: string; turnId?: string},
    ): void {
        const {hasTerminal, background = false, processId, turnId} = options;
        this.open.set(itemId, {
            hasTerminal,
            background,
            uncertain: false,
            ...(processId !== undefined ? {processId} : {}),
            ...(turnId !== undefined ? {turnId} : {}),
        });
    }

    complete(itemId: string): void {
        this.open.delete(itemId);
    }

    restore(item: ThreadItem, completed: boolean, turnId?: string): void {
        if (!PLAIN_TOOL_CALL_ITEM_TYPES.has(item.type)) return;
        if (completed) this.complete(item.id);
        else if (!this.open.has(item.id)) {
            const processId = commandProcessId(item);
            this.start(item.id, {
                hasTerminal: item.type === "commandExecution" && commandUsesTerminal(item),
                ...(processId !== undefined ? {processId} : {}),
                ...(turnId !== undefined ? {turnId} : {}),
            });
        }
    }

    /**
     * Whether the engine confirmed this command as a live background process at
     * the turn boundary (matched by itemId and processId). It outlives its turn:
     * the engine reports its real `item/completed` later, when the process exits,
     * so a turn ending must not fabricate a `failed` terminal for it.
     */
    isBackground(itemId: string): boolean {
        return this.open.get(itemId)?.background === true;
    }

    /**
     * Promotes command executions to background when the engine's live
     * terminal list confirms both itemId and processId. A previously confirmed
     * background process stays confirmed: an empty list or a failed query only
     * means liveness is unknown, never that the process failed. Without a
     * queryable engine (unit-level handler harnesses), the candidate processId
     * itself promotes the command.
     */
    applyConfirmedLiveProcesses(live: ReadonlyMap<string, string> | undefined): void {
        for (const [itemId, entry] of this.open) {
            if (entry.background || entry.processId === undefined) continue;
            if (live === undefined || live.get(itemId) === entry.processId) {
                entry.background = true;
                entry.uncertain = false;
            } else {
                // Absence, an empty list or a failed lookup cannot distinguish
                // a foreground command from a background one whose process
                // exited with item/completed still queued. Never fabricate a
                // foreground failure for that candidate at the turn boundary.
                entry.uncertain = true;
            }
        }
    }

    /**
     * Whether unconfirmed command candidates need the live terminal list.
     * With `turnId`, only candidates started by that turn need the synchronous
     * lookup at its boundary; older candidates are reconciled off the critical
     * path so they do not delay later tool-less turns.
     */
    needsLiveConfirmation(turnId?: string): boolean {
        for (const entry of this.open.values()) {
            if (entry.background || entry.processId === undefined) continue;
            if (turnId === undefined || entry.turnId === turnId) return true;
        }
        return false;
    }

    /** Whether an item is still open (started or restored, not completed). */
    has(itemId: string): boolean {
        return this.open.has(itemId);
    }

    /** Whether the real completion or engine exit must close this call, not turn cleanup. */
    private outlivesTurn(entry: {background: boolean; uncertain: boolean}): boolean {
        return entry.background || entry.uncertain;
    }

    /** IDs of confirmed background or inconclusive command calls retained across the turn. */
    backgroundIds(): string[] {
        return [...this.open].filter(([, entry]) => this.outlivesTurn(entry)).map(([itemId]) => itemId);
    }

    /**
     * Fails still-open tool calls, except confirmed background processes and
     * inconclusive command candidates, which keep their truthful `in_progress`
     * state until the engine reports their completion or exits.
     */
    finishOutstandingExceptBackground(message: string): UpdateSessionEvent[] {
        const updates: UpdateSessionEvent[] = [];
        for (const [itemId, entry] of this.open) {
            if (this.outlivesTurn(entry)) continue;
            updates.push({
                sessionUpdate: "tool_call_update",
                toolCallId: itemId,
                status: "failed",
                content: [{type: "content", content: {type: "text", text: message}}],
                ...(entry.hasTerminal ? {
                    _meta: {
                        terminal_exit: {exit_code: null, signal: null, terminal_id: itemId},
                    },
                } : {}),
            });
            this.open.delete(itemId);
        }
        return updates;
    }

    /** Drops tracked entries without emitting anything, e.g. when their turn ends. */
    clear(): void {
        this.open.clear();
    }

    /**
     * Drops foreground entries whose turn ended; confirmed background processes
     * and inconclusive command candidates stay tracked so a later process
     * restart can still fail them and their real completion is not lost.
     */
    clearExceptBackground(): void {
        for (const [itemId, entry] of this.open) {
            if (!this.outlivesTurn(entry)) this.open.delete(itemId);
        }
    }

    /**
     * Fails every still-open tool call and ends its terminal, if it had one.
     *
     * `message` becomes the visible result: ACP has no `cancelled` status, so an interrupted turn also reports
     * `failed` and the text is what tells the two apart.
     */
    finishOutstanding(message: string, turnId?: string): UpdateSessionEvent[] {
        const updates: UpdateSessionEvent[] = [];
        for (const [itemId, {hasTerminal, turnId: owner}] of this.open) {
            if (turnId !== undefined && owner !== undefined && owner !== turnId) continue;
            updates.push({
                sessionUpdate: "tool_call_update",
                toolCallId: itemId,
                status: "failed",
                content: [{type: "content", content: {type: "text", text: message}}],
                ...(hasTerminal ? {
                    _meta: {
                        terminal_exit: {exit_code: null, signal: null, terminal_id: itemId},
                    },
                } : {}),
            });
            this.open.delete(itemId);
        }
        return updates;
    }

    /**
     * Fails only calls owned by the interrupted turn. Entries from other turns
     * (including inconclusive candidates retained there) and entries whose turn
     * is unknown keep their cards and aliases for completion or engine exit.
     */
    finishOutstandingForTurn(message: string, turnId: string): UpdateSessionEvent[] {
        const updates: UpdateSessionEvent[] = [];
        for (const [itemId, {hasTerminal, turnId: owner}] of this.open) {
            if (owner !== turnId) continue;
            updates.push({
                sessionUpdate: "tool_call_update",
                toolCallId: itemId,
                status: "failed",
                content: [{type: "content", content: {type: "text", text: message}}],
                ...(hasTerminal ? {
                    _meta: {
                        terminal_exit: {exit_code: null, signal: null, terminal_id: itemId},
                    },
                } : {}),
            });
            this.open.delete(itemId);
        }
        return updates;
    }
}
