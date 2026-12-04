/**
 * One error type for everything Sage-related, so the sync records a plain
 * sentence and the health check can say which stage failed.
 */

export type SageErrorKind =
  | "config" // a setting is missing or wrong
  | "reconnect" // the login can no longer be refreshed; a person has to authorize again
  | "auth" // Sage rejected the token or the business
  | "http" // any other HTTP failure
  | "network"
  | "timeout"
  | "shape" // Sage answered, but not with what the contract says
  | "data"; // a record is missing a required field or is inconsistent

export class SageError extends Error {
  constructor(
    public readonly kind: SageErrorKind,
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "SageError";
  }
}

export function describe(err: unknown): string {
  if (err instanceof Error) return err.cause instanceof Error ? `${err.message} (${err.cause.message})` : err.message;
  return String(err);
}
