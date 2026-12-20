import type {UpdateSessionEvent} from "../ACPSessionConnection";

/** Outcome of a `turn/toolCall/resolved` notification that leaves no item behind. */
type TerminalOutcome = "unconfirmed" | "not_executed" | "interrupted";

type Start = {
    readonly tool: string;
    /** The id every later item event carries (command items, approvals, outputs). */
    callId?: string;
    /** A terminal resolution was already sent; later resolutions are ignored. */
    terminal: boolean;
    /** A retained background call: keep this alias across later turn endings. */
    longLived: boolean;
};

const OUTCOME_TEXT: Record<TerminalOutcome, {status: "failed" | "completed"; text?: string}> = {
    unconfirmed: {status: "failed", text: "The model's output ended before this tool call was complete; it was not executed."},
    interrupted: {status: "failed", text: "The turn was interrupted before this tool call ran."},
    not_executed: {status: "completed"},
};

/**
 * Tool call start signals of one connection (nuwax-harness NW-566, 2026-12-14).
 *
 * The engine reports a call the moment the model names it, long before its
 * arguments exist. AIR clients get an early `in_progress` card keyed by the
 * signal's `startId`; every later item event of that call is keyed by its
 * `callId`, so the delivery layer rewrites `callId` to `startId` to keep one
 * card. Signals that end without an item resolve the card directly.
 */
export class ToolCallStarts {
    private readonly byStart = new Map<string, Start>();
    private readonly startByCallId = new Map<string, string>();

    private key(sessionId: string, id: string): string {
        return `${sessionId}\u0000${id}`;
    }

    /** Whether the early card may be shown for this start (true once per start). */
    begin(sessionId: string, startId: string, tool: string): boolean {
        const key = this.key(sessionId, startId);
        if (this.byStart.has(key)) return false;
        this.byStart.set(key, {tool, terminal: false, longLived: false});
        return true;
    }

    /** Records that later events of `callId` belong to the card `startId`. */
    link(sessionId: string, startId: string, callId: string | null | undefined): void {
        const start = this.byStart.get(this.key(sessionId, startId));
        if (!start || callId === null || callId === undefined || callId === startId) return;
        start.callId = callId;
        this.startByCallId.set(this.key(sessionId, callId), startId);
    }

    /**
     * The update that resolves a start without an item, or `null` when the
     * card is unknown or already terminal (an item ended it; a late
     * `not_executed` must not flip a denied command to completed).
     */
    resolve(sessionId: string, startId: string, outcome: TerminalOutcome): UpdateSessionEvent | null {
        const start = this.byStart.get(this.key(sessionId, startId));
        if (!start || start.terminal) return null;
        start.terminal = true;
        const {status, text} = OUTCOME_TEXT[outcome];
        return {
            sessionUpdate: "tool_call_update",
            toolCallId: startId,
            status,
            ...(text === undefined ? {} : {content: [{type: "content", content: {type: "text", text}}]}),
        };
    }

    /**
     * Rewrites an item-keyed update onto its early card: `callId` becomes
     * `startId`, and a `tool_call` (start) becomes a `tool_call_update`
     * because the card already exists and the client merges fields by id.
     */
    alias(sessionId: string, update: UpdateSessionEvent): UpdateSessionEvent {
        if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return update;
        const startId = this.startByCallId.get(this.key(sessionId, update.toolCallId));
        if (startId === undefined) return update;
        if (update.sessionUpdate === "tool_call_update") return {...update, toolCallId: startId};
        const {sessionUpdate: _start, ...fields} = update;
        return {sessionUpdate: "tool_call_update", ...fields, toolCallId: startId} as UpdateSessionEvent;
    }

    /** Whether `toolCallId` is the engine's item id of an early card. */
    startIdFor(sessionId: string, toolCallId: string): string | undefined {
        return this.startByCallId.get(this.key(sessionId, toolCallId));
    }

    /**
     * Forgets the signals of a session when its turn ends. `keepCallIds` are
     * background tool calls retained across a failed turn: their early-card
     * aliases must stay alive until the engine reports the real completion.
     */
    release(sessionId: string, keepCallIds: ReadonlySet<string> = new Set()): void {
        const prefix = `${sessionId}\u0000`;
        for (const [key, start] of [...this.byStart]) {
            if (!key.startsWith(prefix)) continue;
            if (start.longLived || (start.callId !== undefined && keepCallIds.has(start.callId))) continue;
            this.byStart.delete(key);
        }
        for (const [key, startId] of [...this.startByCallId]) {
            if (!key.startsWith(prefix)) continue;
            const start = this.byStart.get(this.key(sessionId, startId));
            if (start === undefined || start.callId === undefined) {
                this.startByCallId.delete(key);
            }
        }
    }

    /** Marks retained background calls so later turn endings do not forget their aliases. */
    markBackground(sessionId: string, callIds: Iterable<string>): void {
        const wanted = new Set(callIds);
        if (wanted.size === 0) return;
        const prefix = `${sessionId}\u0000`;
        for (const [key, start] of this.byStart) {
            if (key.startsWith(prefix) && start.callId !== undefined && wanted.has(start.callId)) {
                start.longLived = true;
            }
        }
    }

    /**
     * Fails unresolved early cards that have no tracked item to take them over.
     * Starts whose linked item is still tracked are skipped: the open-item
     * cleanup sends that item's terminal through this alias and releases the
     * start afterwards. Already-resolved starts need no second terminal.
     */
    finishOutstanding(
        sessionId: string,
        message: string,
        hasTrackedItem: (itemId: string) => boolean,
    ): UpdateSessionEvent[] {
        const prefix = `${sessionId}\u0000`;
        const updates: UpdateSessionEvent[] = [];
        for (const [key, start] of [...this.byStart]) {
            if (!key.startsWith(prefix) || start.terminal) continue;
            const startId = key.slice(prefix.length);
            if (hasTrackedItem(startId) || (start.callId !== undefined && hasTrackedItem(start.callId))) {
                continue;
            }
            updates.push({
                sessionUpdate: "tool_call_update",
                toolCallId: startId,
                status: "failed",
                content: [{type: "content", content: {type: "text", text: message}}],
            });
            this.byStart.delete(key);
            if (start.callId !== undefined) {
                const callKey = this.key(sessionId, start.callId);
                if (this.startByCallId.get(callKey) === startId) this.startByCallId.delete(callKey);
            }
        }
        return updates;
    }

    /** Forgets every alias of a closed session, including retained background calls. */
    releaseSession(sessionId: string): void {
        const prefix = `${sessionId}\u0000`;
        for (const key of [...this.byStart.keys()]) {
            if (key.startsWith(prefix)) this.byStart.delete(key);
        }
        for (const key of [...this.startByCallId.keys()]) {
            if (key.startsWith(prefix)) this.startByCallId.delete(key);
        }
    }

    /** Drops the alias of one background call after its real item completion. */
    releaseCall(sessionId: string, callId: string): void {
        const callKey = this.key(sessionId, callId);
        const startId = this.startByCallId.get(callKey);
        if (startId === undefined) return;
        this.startByCallId.delete(callKey);
        const startKey = this.key(sessionId, startId);
        if (this.byStart.get(startKey)?.callId === callId) this.byStart.delete(startKey);
    }

}
