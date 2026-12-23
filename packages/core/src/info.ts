import type { Config } from './config.js';

/** Optional server features, as configured by env (not whether the cluster last answered). */
export interface InfoCapabilities {
  /** POST /run-now is enabled (RUN_NOW_CRONJOB and RUN_NOW_NAMESPACE set). */
  runNow: boolean;
}

/** Body of the status-server's GET /info (widget "Agent config" and "About" views). */
export interface InfoResponse {
  /** Release version ("1.2.3"), branch name ("main") or "dev" for local builds. */
  version: string;
  /** Full git commit sha of the image, or "unknown". */
  commit: string;
  /** GitHub user/org the server acts for (OWNER). */
  owner: string;
  /** When this server process started (ISO). */
  startedAt: string;
  /** The agent config as the agent would parse it; null when missing or invalid. */
  config: Config | null;
  /** Why `config` is null. */
  configError?: string;
  /** Optional features. Absent (servers before 1.6.0): all off. */
  capabilities?: InfoCapabilities;
}
