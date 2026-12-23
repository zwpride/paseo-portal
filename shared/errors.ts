import { z } from "zod";

export const PortalErrorCodeSchema = z.enum([
  "HOST_UNPAIRED",
  "AUTH_INVALID",
  "AUTH_REVOKED",
  "PORT_NOT_AUTHORIZED",
  "RELAY_UNREACHABLE",
  "REMOTE_OFFLINE",
  "REMOTE_SERVICE_UNAVAILABLE",
  "CONNECTION_INTERRUPTED",
  "PROTOCOL_UNSUPPORTED",
  "LOCAL_ORIGIN_REJECTED",
  "INVALID_STATIC_ROOT",
]);

export type PortalErrorCode = z.infer<typeof PortalErrorCodeSchema>;

export const PortalFaultSchema = z.object({
  code: PortalErrorCodeSchema,
  message: z.string().min(1),
  retryable: z.boolean(),
  updatedAt: z.string().min(1),
});

export type PortalFault = z.infer<typeof PortalFaultSchema>;

export function isRetryablePortalError(code: PortalErrorCode): boolean {
  return (
    code === "RELAY_UNREACHABLE" ||
    code === "REMOTE_OFFLINE" ||
    code === "REMOTE_SERVICE_UNAVAILABLE" ||
    code === "CONNECTION_INTERRUPTED"
  );
}

export function createPortalFault(
  code: PortalErrorCode,
  message: string,
  retryable = isRetryablePortalError(code),
): PortalFault {
  return {
    code,
    message,
    retryable,
    updatedAt: new Date().toISOString(),
  };
}

export class PortalCodedError extends Error {
  readonly code: PortalErrorCode;
  readonly retryable: boolean;

  constructor(code: PortalErrorCode, message: string, retryable?: boolean) {
    super(message);
    this.name = "PortalCodedError";
    this.code = code;
    this.retryable = retryable ?? isRetryablePortalError(code);
  }

  toFault(): PortalFault {
    return createPortalFault(this.code, this.message, this.retryable);
  }
}

export function errorToPortalFault(
  error: unknown,
  fallbackCode: PortalErrorCode = "CONNECTION_INTERRUPTED",
): PortalFault {
  if (error instanceof PortalCodedError) {
    return error.toFault();
  }
  const message =
    error instanceof Error && error.message.trim().length > 0
      ? error.message.trim()
      : "Unexpected portal error";
  return createPortalFault(fallbackCode, message);
}

export function httpStatusForPortalError(code: PortalErrorCode): number {
  switch (code) {
    case "HOST_UNPAIRED":
    case "AUTH_INVALID":
    case "AUTH_REVOKED":
    case "PORT_NOT_AUTHORIZED":
    case "LOCAL_ORIGIN_REJECTED":
      return 403;
    case "REMOTE_SERVICE_UNAVAILABLE":
      return 502;
    case "RELAY_UNREACHABLE":
    case "REMOTE_OFFLINE":
    case "CONNECTION_INTERRUPTED":
      return 503;
    case "PROTOCOL_UNSUPPORTED":
      return 426;
    case "INVALID_STATIC_ROOT":
      return 400;
  }
}
