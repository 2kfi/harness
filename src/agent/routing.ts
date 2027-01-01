import type { HarnessConfig, ModelRouteConfig } from "../config.js";
import type { ChatMessage } from "../types.js";
import { OpenAICompatibleProvider } from "../providers/openai-compatible.js";

export type RoutePurpose = "execution" | "planning" | "summarization" | "vision" | "specialist";

export interface ResolvedRoute {
  name: string;
  model: string;
  provider: OpenAICompatibleProvider;
  reason: string;
  supportsVision: boolean;
  supportsTools: boolean;
}

function hasImageInput(messages: ChatMessage[]): boolean {
  return messages.some(message => Array.isArray(message.content) && message.content.some(part => part.type === "image_url"));
}

function routeForPurpose(config: HarnessConfig, purpose: RoutePurpose, agentName?: string): string {
  const explicit = agentName ? config.agent.models?.[agentName] : undefined;
  if (explicit) return explicit;
  const routes = config.routing?.routes ?? {};
  const byName = (name: string) => routes[name] ? name : "";
  if (purpose === "vision") return byName("vision") || byName("multimodal") || config.routing?.default || "";
  if (purpose === "summarization") return byName("summarize") || byName("summary") || config.routing?.default || "";
  if (purpose === "planning") return byName("planning") || byName("plan") || config.routing?.default || "";
  if (purpose === "specialist" && agentName) return byName(agentName) || config.routing?.default || "";
  return config.routing?.default || "";
}

function toProvider(config: HarnessConfig, route?: ModelRouteConfig): OpenAICompatibleProvider {
  return new OpenAICompatibleProvider(
    route?.baseUrl ?? config.model.baseUrl,
    route?.apiKey ?? config.model.apiKey,
    route?.model ?? config.model.name,
    route?.temperature ?? config.model.temperature,
    route?.maxOutputTokens ?? config.model.maxOutputTokens,
  );
}

export function resolveRoute(
  config: HarnessConfig,
  messages: ChatMessage[],
  options: { agentName?: string; modelOverride?: string; purpose?: RoutePurpose } = {},
): ResolvedRoute {
  const purpose = options.purpose ?? (hasImageInput(messages) ? "vision" : options.agentName === "plan" ? "planning" : "execution");
  const requested = options.modelOverride?.trim() || routeForPurpose(config, purpose, options.agentName);
  const routes = config.routing?.routes ?? {};
  const named = requested && routes[requested] ? { name: requested, route: routes[requested]! } : undefined;
  const directModel = requested && !named ? requested : undefined;

  // Vision requests must use a vision-capable route when configured; otherwise fall back deterministically.
  if (purpose === "vision") {
    const visionNamed = named?.route.supportsVision ? named : Object.entries(routes).find(([, r]) => r.supportsVision);
    if (visionNamed) {
      const [name, route] = Array.isArray(visionNamed) ? visionNamed : [visionNamed.name, visionNamed.route];
      return { name, model: route.model, provider: toProvider(config, route), reason: `vision route (${name})`, supportsVision: true, supportsTools: route.supportsTools ?? true };
    }
    // No explicit vision route: use default/model override as best effort (may be multimodal).
    const model = directModel ?? config.model.name;
    return { name: directModel ? "override" : "default", model, provider: toProvider(config, directModel ? { model: directModel } : undefined), reason: "vision fallback to default model", supportsVision: false, supportsTools: true };
  }

  if (named) {
    return {
      name: named.name,
      model: named.route.model,
      provider: toProvider(config, named.route),
      reason: `named route (${named.name})`,
      supportsVision: named.route.supportsVision ?? false,
      supportsTools: named.route.supportsTools ?? true,
    };
  }
  const model = directModel ?? config.model.name;
  return {
    name: directModel ? "override" : "default",
    model,
    provider: toProvider(config, directModel ? { model: directModel } : undefined),
    reason: directModel ? "explicit model override" : "default model",
    supportsVision: false,
    supportsTools: true,
  };
}
