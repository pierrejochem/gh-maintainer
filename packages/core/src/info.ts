import type { Config } from './config.js';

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
}
