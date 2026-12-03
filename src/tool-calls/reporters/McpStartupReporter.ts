import {logger} from "../../Logger";
import {randomUUID} from "node:crypto";
// The tracker's result replaced the protocol's `mcpStartupComplete` event, which
// later engines no longer publish; the shape is the same.
import type {McpStartupResult} from "../../mcp/McpStartupTracker";
import {textContent} from "../AcpToolCallRenderer";
import type {ToolFacts} from "../ToolFacts";

/** Reports the MCP servers that failed to start or were not started. Each report is a new, failed tool call. */
export class McpStartupReporter {
    static skipped(serverNames: string[]): ToolFacts[] {
        return serverNames.map(server => failure(
            server,
            `[nuwax-harness-acp] MCP server \`${server}\` was not started, because the nuwax-harness config already defines an MCP server with this name. nuwax-harness uses its own entry, or no server if that entry is disabled.`,
        ));
    }

    static failures(event: McpStartupResult): ToolFacts[] {
        // 诊断（2026-12-03）：记录整份启动结果，用来判断 cancelled 是「会话提前释放」
        // 还是「publish=false 主动放弃」——单看 UI 上的三条失败无法区分。
        logger.log("[McpStartup:trace] report", {
            cancelled: event.cancelled,
            failed: event.failed.map(server => server.server),
            // ready 不在 failures 的入参里时会是 undefined，保持原样即可
            hasCancelled: event.cancelled.length > 0,
        });
        return [
            ...event.failed.map(server => failure(
                server.server,
                `[nuwax-harness-acp forwarded startup error] MCP server \`${server.server}\` failed to start: ${server.error}`,
            )),
            ...event.cancelled.map(server => failure(
                server,
                `[nuwax-harness-acp forwarded startup error] MCP server \`${server}\` startup was cancelled.`,
            )),
        ];
    }
}

function failure(serverName: string, message: string): ToolFacts {
    return {
        // A unique id, so that a later report for the same server cannot replace this one.
        toolCallId: `mcp_startup.${encodeURIComponent(serverName)}.${randomUUID()}`,
        report: "start",
        kind: "other",
        title: `mcp__${serverName}__startup`,
        status: "failed",
        result: [textContent(message)],
    };
}
