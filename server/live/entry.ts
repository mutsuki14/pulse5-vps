/**
 * Node-only bundler entry point (`background.mjs` in dist/vps and Lite ZIPs).
 * Completely replaces the legacy 4,292-line server/background.ts with Live Engine v3.0.
 */
import type { D1 } from "../db";
import {
  createLiveEngineController,
  type ControllerOverrides,
  type ControllerRuntime,
} from "./controller";
import { runStatsV3 } from "./store";

export function createBackground(
  db: D1,
  overrides: ControllerOverrides = {},
  runtime?: ControllerRuntime,
) {
  return createLiveEngineController(db, overrides, runtime);
}

/**
 * Lightweight compatibility stub for selfhost/vps.mjs.
 * In Live Engine v3.0, official Chainlink settlement verification is built directly into Reconciler.
 */
export function createBoundaryMonitor() {
  return {
    close() {
      /* integrated into Live Engine v3 Reconciler */
    },
  };
}

export const runStats = runStatsV3;
