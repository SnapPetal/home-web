export interface LogFields {
  msg: string;
  method?: string;
  path?: string;
  status?: number;
  tool?: string;
  durationMs?: number;
  errorName?: string;
}

/** Structured logs. Callers cannot attach a body, header, or secret field. */
export function logInfo(fields: LogFields): void {
  console.log(
    JSON.stringify({
      time: new Date().toISOString(),
      level: "info",
      ...fields,
    }),
  );
}

export function logError(fields: LogFields): void {
  console.error(
    JSON.stringify({
      time: new Date().toISOString(),
      level: "error",
      ...fields,
    }),
  );
}

export function errorName(error: unknown): string {
  return error instanceof Error && error.name ? error.name : "Error";
}
