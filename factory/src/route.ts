// Routing lives in config.json, so it changes without touching a prompt.
import type { Config, Risk } from "./schemas.ts";

export interface Route {
  builder: string;
  reviewers: string[];
}

export function route(surface: string, risk: Risk, config: Config): Route {
  const picked = [
    ...config.routing.always,
    ...(config.routing.bySurface[surface] ?? []),
    ...(config.routing.byRisk[risk] ?? []),
  ];
  return { builder: config.models.builder, reviewers: [...new Set(picked)] };
}
