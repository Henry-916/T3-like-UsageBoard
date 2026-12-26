import type { UsageRecord } from "./types";

const effortSuffix =
  /-(?:extra-low|extra-high|xhigh|very-high|high|medium|low|minimal|tiered|trial|thinking|control|agent|orchestrator)$/i;

const antigravityUnversioned: Record<string, string> = {
  "gemini-neon": "gemini-4-neon",
  "gemini-carbon": "gemini-4-carbon",
  "gemini-hydrogen": "gemini-4-hydrogen",
  "gemini-helium": "gemini-4-helium",
  "gemini-argon": "gemini-4-argon",
};

export function qualifyModelId(providerId: string, model: string): string {
  if (!providerId) return model;
  const prefix = `${providerId}/`;
  return model.toLowerCase().startsWith(prefix) ? `${prefix}${model.slice(prefix.length)}` : `${prefix}${model}`;
}

function stripEffort(model: string): string {
  return model.replace(effortSuffix, "").replace(effortSuffix, "") || model;
}

export function normalizeModelId(provider: UsageRecord["provider"], rawModel: string): string {
  const model = rawModel.trim();
  const slash = model.indexOf("/");
  if (slash !== -1) {
    const prefix = model.slice(0, slash).toLowerCase();
    const rest = model.slice(slash + 1).trim();
    return rest ? `${prefix}/${stripEffort(rest)}` : model;
  }
  if (provider === "antigravity") {
    const route = model.toLowerCase();
    if (route === "gemini-pro-orchestrator-neon") return "gemini-4-neon";
    if (route === "gemini-pro-orchestrator-g1-pro") return "gemini-4-argon";
    if (route === "gemini-pro-orchestrator") return "gemini-4-carbon";
    if (/^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(route)) return "gemini-3.5-flash";
    if (route === "gemini-3.7-flash-safety-le") return "gemini-3.7-flash";
    const base = stripEffort(route);
    if (/^gemini-4-neon-[a-z]$/.test(base)) return "gemini-4-neon";
    if (/^gemini-3\.8-flash-[a-z]$/.test(base)) return "gemini-3.8-flash";
    const mapped = antigravityUnversioned[base];
    if (mapped) return mapped;
  }
  return stripEffort(model);
}
