import type { Model } from "./app-server/v2";
import type {
    ModelProviderModelsContextResponse,
    ModelProviderModelsListParams,
    ModelProviderModelsListResponse,
} from "./app-server/v2";
import { logger } from "./Logger";

/** The ids of the models a gateway lists, normalized by {@link normalizeModelId}. */
export type GatewayModelIds = ReadonlySet<string>;

export interface GatewayModelListing {
    /** Null when the gateway answers 4xx and the models are not narrowed. */
    models: GatewayModelIds | null;
    /** The effective Harness policy under which this listing was obtained. */
    policyContext: string;
}

export async function readGatewayPolicyContext(client: GatewayModelDiscoveryClient): Promise<string> {
    try {
        const response = await client.modelProviderModelsContext();
        if (typeof response.policyContext !== "string" || response.policyContext.length === 0) {
            throw new Error("the Harness returned an empty policy context");
        }
        return response.policyContext;
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes("Method not found") || message.includes("-32601")) {
            throw new GatewayListingError("Model discovery policy context is unavailable; upgrade nuwax-harness");
        }
        throw new GatewayListingError(`Model discovery policy context failed through the Harness: ${message}`);
    }
}

export function isGatewayDiscoveryConnectionLoss(error: unknown): boolean {
    return error instanceof GatewayListingError
        && /connection is disposed|transport closed|connection closed/i.test(error.message);
}

/** A policy-aware app-server connection used only for gateway model discovery. */
export interface GatewayModelDiscoveryClient {
    modelProviderModelsContext(): Promise<ModelProviderModelsContextResponse>;
    modelProviderModelsList(params: ModelProviderModelsListParams): Promise<ModelProviderModelsListResponse>;
}

/**
 * A gateway model listing that failed: a network error, a status other than 2xx or 4xx, a malformed body, or the timeout.
 * The message names the listing path and the reason, never a header value.
 */
export class GatewayListingError extends Error {
    override name = "GatewayListingError";
}

/**
 * Lists candidate gateway models through Harness, before the routing is applied.
 * Harness authorizes and sends the request under the effective application network policy.
 */
export async function listGatewayModels(
    client: GatewayModelDiscoveryClient,
    baseUrl: string,
    headers: Record<string, string>,
): Promise<GatewayModelListing> {
    const parsedUrl = URL.canParse(baseUrl) ? new URL(baseUrl) : null;
    const path = parsedUrl ? `${parsedUrl.pathname.replace(/\/+$/, "")}/models` : baseUrl;
    if (!parsedUrl || !["http:", "https:"].includes(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password) {
        logger.log("[WARN] The gateway model listing failed", {
            path,
            reason: "invalid or credentialed base URL",
        });
        throw new GatewayListingError(
            `Model listing GET ${path} failed: the base URL is invalid or carries credentials`,
        );
    }
    const requestHeaders = { ...headers, Accept: "application/json" };
    for (const [name, value] of Object.entries(requestHeaders)) {
        try {
            new Headers([[name, value]]);
        } catch {
            throw new GatewayListingError(`Model listing GET ${path} failed: the header "${name}" is invalid`);
        }
    }
    let response: ModelProviderModelsListResponse;
    try {
        response = await client.modelProviderModelsList({
            baseUrl,
            headers: requestHeaders,
        });
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes("Method not found") || message.includes("-32601")) {
            throw new GatewayListingError(
                `Model listing GET ${path} failed: this Harness lacks policy-aware model discovery; upgrade nuwax-harness`,
            );
        }
        throw new GatewayListingError(`Model listing GET ${path} failed through the Harness: ${message}`);
    }
    if (response.models === null) {
        logger.log("The gateway has no model listing; models are not narrowed", {
            path,
        });
        return { models: null, policyContext: response.policyContext };
    }
    if (!Array.isArray(response.models) || response.models.some((id) => typeof id !== "string" || id.length === 0)) {
        throw new GatewayListingError(`Model listing GET ${path} returned a malformed body`);
    }
    logger.log("The Harness listed the gateway models", {
        path,
        models: response.models,
    });
    return {
        models: new Set(response.models.map(normalizeModelId)),
        policyContext: response.policyContext,
    };
}

/** Lower case, without a date suffix: `GPT-5-2025-08-07` and `gpt-5-20250807` are both `gpt-5`. */
function normalizeModelId(id: string): string {
    return id.toLowerCase().replace(/-(\d{8}|\d{4}-\d{2}-\d{2})$/, "");
}

/** Whether the gateway lists the Codex model, by its `model` or its `id`. */
export function isListedModel(model: Model, listed: GatewayModelIds): boolean {
    return isListedModelId(model.model, listed) || isListedModelId(model.id, listed);
}

/** Whether the gateway lists a model of this id. */
export function isListedModelId(modelId: string, listed: GatewayModelIds): boolean {
    return listed.has(normalizeModelId(modelId));
}

/**
 * Keeps the Codex models the gateway lists, in Codex order, with exactly one default.
 * A gateway that lists none of them leaves no model: the session then offers none.
 */
export function narrowToListedModels(models: Model[], listed: GatewayModelIds): Model[] {
    const narrowed = models.filter((model) => isListedModel(model, listed));
    if (narrowed.length === 0) {
        logger.log("[WARN] The gateway lists none of the known models; no model is available", {
            codexModels: models.map((model) => model.id),
        });
        return [];
    }
    const defaultIndex = Math.max(
        0,
        narrowed.findIndex((model) => model.isDefault),
    );
    return narrowed.map((model, index) =>
        model.isDefault === (index === defaultIndex) ? model : { ...model, isDefault: index === defaultIndex },
    );
}
