import { z } from "zod";
import { PortalFaultSchema } from "./errors.js";

export const LoopbackHostSchema = z.enum(["127.0.0.1", "::1"]);
export type LoopbackHost = z.infer<typeof LoopbackHostSchema>;

export const PortSchema = z.number().int().min(1).max(65535);
export const OptionalLocalPortSchema = z.number().int().min(0).max(65535);

export const OriginPathSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine(
    (value) =>
      value.startsWith("/") &&
      !value.startsWith("//") &&
      !value.includes("\r") &&
      !value.includes("\n") &&
      !value.includes("\0"),
    { message: "Path must be a valid origin-form path starting with a single '/'" },
  );

export function normalizeOriginPath(raw?: string | null): string {
  if (!raw || raw.trim().length === 0) return "/";
  const trimmed = raw.trim();
  if (trimmed.startsWith("//")) return "/";
  const withSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  if (withSlash.includes("\r") || withSlash.includes("\n") || withSlash.includes("\0")) {
    return "/";
  }
  return withSlash;
}

export const SuggestedServiceSchema = z.object({
  port: PortSchema,
  defaultPath: OriginPathSchema.default("/"),
  label: z.string().min(1).max(120),
});
export type SuggestedService = z.infer<typeof SuggestedServiceSchema>;

export const HostPairingOfferSchema = z.object({
  v: z.literal(1),
  relayEndpoint: z.string().min(1).max(255),
  relayUseTls: z.boolean(),
  routeId: z.string().regex(/^rt-[a-z2-7]{52}$/),
  publicKeyB64: z.string().min(1).max(256),
  hostId: z.string().min(1).max(128),
  hostLabel: z.string().min(1).max(120),
  pairingId: z.string().min(1).max(128),
  pairingToken: z.string().min(20).max(256),
  suggestedServices: z.array(SuggestedServiceSchema).max(64).optional(),
});
export type HostPairingOffer = z.infer<typeof HostPairingOfferSchema>;

export const AuthorizedServiceSourceSchema = z.enum(["manual", "agent", "static-preview"]);
export type AuthorizedServiceSource = z.infer<typeof AuthorizedServiceSourceSchema>;

export const AuthorizedServiceSchema = z.object({
  id: z.string().min(1),
  port: PortSchema,
  targetHost: LoopbackHostSchema.default("127.0.0.1"),
  label: z.string().min(1).max(120),
  defaultPath: OriginPathSchema.default("/"),
  enabled: z.boolean(),
  source: AuthorizedServiceSourceSchema,
  workspaceId: z.string().min(1).optional(),
  staticRoot: z.string().min(1).optional(),
  createdAt: z.string().min(1),
});
export type AuthorizedService = z.infer<typeof AuthorizedServiceSchema>;

export const RemoteServiceSummarySchema = z.object({
  port: PortSchema,
  label: z.string().min(1).max(120),
  defaultPath: OriginPathSchema,
  source: AuthorizedServiceSourceSchema,
  workspaceId: z.string().min(1).optional(),
});
export type RemoteServiceSummary = z.infer<typeof RemoteServiceSummarySchema>;

export const AgentPreviewCandidateSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  workspaceCwd: z.string().min(1),
  agentId: z.string().min(1),
  port: PortSchema,
  path: OriginPathSchema,
  title: z.string().min(1).max(120),
  description: z.string().max(400).optional(),
  createdAt: z.string().min(1),
  status: z.enum(["pending", "approved", "rejected"]),
});
export type AgentPreviewCandidate = z.infer<typeof AgentPreviewCandidateSchema>;

export const WorkspacePreviewMetadataSchema = z.object({
  id: z.string().min(1),
  port: PortSchema,
  path: OriginPathSchema,
  title: z.string().min(1).max(120),
  description: z.string().max(400).optional(),
  status: z.enum(["pending", "approved", "rejected"]),
  hostId: z.string().min(1),
  updatedAt: z.string().min(1),
});
export type WorkspacePreviewMetadata = z.infer<typeof WorkspacePreviewMetadataSchema>;

export const TransportKindSchema = z.enum(["direct", "ssh", "relay", "paseo-rpc"]);
export type TransportKind = z.infer<typeof TransportKindSchema>;

export const PortVisibilitySchema = z.enum(["private", "lan"]);
export type PortVisibility = z.infer<typeof PortVisibilitySchema>;

export const DetectedProtocolSchema = z.enum(["http", "https", "tcp", "unknown"]);
export type DetectedProtocol = z.infer<typeof DetectedProtocolSchema>;

export const DetectedPortServiceSchema = z.object({
  port: PortSchema,
  processName: z.string().min(1).max(120),
  commandLine: z.string().max(400).optional(),
  label: z.string().min(1).max(120),
  defaultPath: OriginPathSchema.default("/"),
  framework: z.string().max(64).optional(),
  workspaceId: z.string().min(1).optional(),
  cwd: z.string().max(512).optional(),
  source: z.enum(["scan", "agent"]),
  bindScope: z.enum(["loopback", "network"]).default("loopback"),
  protocol: DetectedProtocolSchema.default("unknown"),
  httpStatus: z.number().int().nullable().optional(),
  pageTitle: z.string().max(160).optional(),
  autoForward: z.boolean().optional(),
  ignored: z.boolean().optional(),
});
export type DetectedPortService = z.infer<typeof DetectedPortServiceSchema>;

export const PortAttributeRuleSchema = z.object({
  key: z.string().min(1).max(200),
  port: PortSchema,
  label: z.string().min(1).max(120).optional(),
  defaultPath: OriginPathSchema.optional(),
  autoForward: z.boolean().optional(),
  ignored: z.boolean().optional(),
});
export type PortAttributeRule = z.infer<typeof PortAttributeRuleSchema>;

export const AutoConnectBundleSchema = z.object({
  v: z.literal(2),
  hostId: z.string().min(1),
  paseoServerId: z.string().min(1).nullable(),
  hostLabel: z.string().min(1).max(120),
  tailscaleIp: z.string().nullable().optional(),
  directEndpoints: z.array(z.string().min(1).max(255)).max(32),
  sshTarget: z.string().min(1).max(255).nullable().optional(),
  relayEndpoint: z.string().min(1).max(255),
  relayUseTls: z.boolean(),
  routeId: z.string().regex(/^rt-[a-z2-7]{52}$/),
  publicKeyB64: z.string().min(1).max(256),
  pairingId: z.string().min(1).max(128),
  pairingToken: z.string().min(20).max(256),
  detectedPorts: z.array(DetectedPortServiceSchema).max(128),
  updatedAt: z.string().min(1),
});
export type AutoConnectBundle = z.infer<typeof AutoConnectBundleSchema>;

export const PORTAL_WORKSPACE_METADATA_KEY = "portal/previews";
export const PORTAL_AUTO_DISCOVERY_METADATA_KEY = "portal/auto-discovery";

export const PairedHostStatusSchema = z.enum([
  "disconnected",
  "connecting",
  "connected",
  "reconnecting",
  "auth_failed",
]);
export type PairedHostStatus = z.infer<typeof PairedHostStatusSchema>;

export const PairedRemoteHostSchema = z.object({
  id: z.string().min(1),
  hostId: z.string().min(1),
  paseoServerId: z.string().nullable().optional(),
  label: z.string().min(1),
  relayEndpoint: z.string().min(1),
  relayUseTls: z.boolean(),
  routeIdPreview: z.string().min(1),
  directEndpoints: z.array(z.string()).optional(),
  sshTarget: z.string().nullable().optional(),
  activeTransport: TransportKindSchema.nullable().default(null),
  status: PairedHostStatusSchema,
  fault: PortalFaultSchema.nullable(),
  reconnectAttempt: z.number().int().min(0),
  remoteServices: z.array(RemoteServiceSummarySchema),
  detectedPorts: z.array(DetectedPortServiceSchema).default([]),
  lastConnectedAt: z.string().nullable(),
});
export type PairedRemoteHost = z.infer<typeof PairedRemoteHostSchema>;

export const ForwardStatusSchema = z.enum([
  "stopped",
  "starting",
  "active",
  "reconnecting",
  "error",
]);
export type ForwardStatus = z.infer<typeof ForwardStatusSchema>;

export const ForwardEntryStateSchema = z.object({
  id: z.string().min(1),
  hostRefId: z.string().min(1),
  hostLabel: z.string().min(1),
  name: z.string().min(1),
  remotePort: PortSchema,
  defaultPath: OriginPathSchema,
  preferredLocalPort: OptionalLocalPortSchema,
  actualLocalPort: PortSchema.nullable(),
  localOrigin: z.string().nullable(),
  openUrl: z.string().nullable(),
  copyUrl: z.string().nullable(),
  visibility: PortVisibilitySchema.default("private"),
  lanShareUrl: z.string().nullable().default(null),
  enabled: z.boolean(),
  activeTransport: TransportKindSchema.nullable().default(null),
  status: ForwardStatusSchema,
  fault: PortalFaultSchema.nullable(),
  activeStreams: z.number().int().min(0),
  activeWebSockets: z.number().int().min(0),
  lastHttpStatus: z.number().int().nullable().default(null),
  lastLatencyMs: z.number().int().nullable().default(null),
  bytesIn: z.number().int().min(0),
  bytesOut: z.number().int().min(0),
});
export type ForwardEntryState = z.infer<typeof ForwardEntryStateSchema>;

export const ActivePairingSummarySchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  createdAt: z.string().min(1),
  lastSeenAt: z.string().nullable(),
  activeSessions: z.number().int().min(0),
});
export type ActivePairingSummary = z.infer<typeof ActivePairingSummarySchema>;

export const StaticPreviewSummarySchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  rootDir: z.string().min(1),
  port: PortSchema,
  workspaceId: z.string().optional(),
  createdAt: z.string().min(1),
});
export type StaticPreviewSummary = z.infer<typeof StaticPreviewSummarySchema>;

export const RemoteRelayStatusSchema = z.enum([
  "disabled",
  "connecting",
  "ready",
  "reconnecting",
  "error",
]);
export type RemoteRelayStatus = z.infer<typeof RemoteRelayStatusSchema>;

export const PortalHostSettingsSchema = z.object({
  relayEndpoint: z.string().min(1),
  relayUseTls: z.boolean(),
  requireLocalAuth: z.boolean(),
  defaultAutoOpen: z.boolean(),
  autoForwardNewPorts: z.boolean().default(false),
  notifyOnNewPort: z.boolean().default(true),
});
export type PortalHostSettings = z.infer<typeof PortalHostSettingsSchema>;

export const UpdatePortalSettingsInputSchema = z.object({
  relayEndpoint: z.string().min(1).max(255).optional(),
  relayUseTls: z.boolean().optional(),
  requireLocalAuth: z.boolean().optional(),
  defaultAutoOpen: z.boolean().optional(),
  autoForwardNewPorts: z.boolean().optional(),
  notifyOnNewPort: z.boolean().optional(),
});
export type UpdatePortalSettingsInput = z.infer<typeof UpdatePortalSettingsInputSchema>;

export const PortalFullStateSchema = z.object({
  version: z.string().min(1),
  hostLabel: z.string().min(1),
  hostId: z.string().min(1),
  paseoServerId: z.string().nullable().default(null),
  tailscaleIp: z.string().nullable().default(null),
  localControllerPort: z.number().int().nullable().default(null),
  directPort: z.number().int().nullable().default(null),
  detectedPorts: z.array(DetectedPortServiceSchema).default([]),
  portAttributes: z.array(PortAttributeRuleSchema).default([]),
  settings: PortalHostSettingsSchema,
  forwards: z.array(ForwardEntryStateSchema),
  pairedHosts: z.array(PairedRemoteHostSchema),
  sharing: z.object({
    relayEnabled: z.boolean(),
    relayStatus: RemoteRelayStatusSchema,
    relayFault: PortalFaultSchema.nullable(),
    routeIdPreview: z.string().nullable(),
    authorizedServices: z.array(AuthorizedServiceSchema),
    pendingAgentPreviews: z.array(AgentPreviewCandidateSchema),
    staticPreviews: z.array(StaticPreviewSummarySchema),
    activePairings: z.array(ActivePairingSummarySchema),
    activeDataSessions: z.number().int().min(0),
    activeUpstreamStreams: z.number().int().min(0),
    activeUpstreamWebSockets: z.number().int().min(0),
  }),
});
export type PortalFullState = z.infer<typeof PortalFullStateSchema>;

export function previewRouteId(routeId: string): string {
  if (routeId.length <= 16) return routeId;
  return `${routeId.slice(0, 10)}...${routeId.slice(-6)}`;
}

// ============================================================================
// Single-install Enhanced Paseo Web Viewer schemas (v1.1.0)
// ============================================================================

export const WebOpenPageInputSchema = z.object({
  port: PortSchema,
  path: z.string().max(2048).default("/"),
});
export type WebOpenPageInput = z.infer<typeof WebOpenPageInputSchema>;

export const WebPageCspSchema = z.object({
  resourceDomains: z.array(z.string()),
  connectDomains: z.array(z.string()),
});
export type WebPageCsp = z.infer<typeof WebPageCspSchema>;

export const WebPageSnapshotSchema = z.object({
  virtualUrl: z.string(),
  origin: z.string(),
  port: PortSchema,
  path: z.string(),
  status: z.number().int(),
  statusText: z.string(),
  contentType: z.string(),
  title: z.string(),
  html: z.string(),
  csp: WebPageCspSchema,
  latencyMs: z.number(),
});
export type WebPageSnapshot = z.infer<typeof WebPageSnapshotSchema>;

export const WebProxyFetchInputSchema = z.object({
  port: PortSchema,
  path: z.string().min(1).max(4096),
  method: z
    .enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"])
    .default("GET"),
  headers: z.record(z.string(), z.string()).default({}),
  bodyBase64: z.string().max(4 * 1024 * 1024).nullable().optional(),
});
export type WebProxyFetchInput = z.infer<typeof WebProxyFetchInputSchema>;

export const WebProxyFetchOutputSchema = z.object({
  status: z.number().int(),
  statusText: z.string(),
  headers: z.record(z.string(), z.string()),
  bodyBase64: z.string(),
  truncated: z.boolean(),
  latencyMs: z.number(),
});
export type WebProxyFetchOutput = z.infer<typeof WebProxyFetchOutputSchema>;

export const WebSseSubscribeInputSchema = z.object({
  port: PortSchema,
  path: z.string().min(1).max(4096),
});
export type WebSseSubscribeInput = z.infer<typeof WebSseSubscribeInputSchema>;

export const WebSseEventSchema = z.object({
  kind: z.enum(["open", "event", "error", "closed"]),
  event: z.string().optional(),
  data: z.string().optional(),
  id: z.string().optional(),
  retry: z.number().int().optional(),
  message: z.string().optional(),
});
export type WebSseEvent = z.infer<typeof WebSseEventSchema>;

export const WebWsSubscribeInputSchema = z.object({
  sessionId: z.string().min(1).max(80),
  port: PortSchema,
  path: z.string().min(1).max(4096),
  protocols: z.array(z.string().max(120)).max(16).default([]),
});
export type WebWsSubscribeInput = z.infer<typeof WebWsSubscribeInputSchema>;

export const WebWsServerEventSchema = z.object({
  kind: z.enum(["open", "message", "close", "error"]),
  protocol: z.string().optional(),
  isBinary: z.boolean().optional(),
  data: z.string().optional(),
  code: z.number().int().optional(),
  reason: z.string().optional(),
  message: z.string().optional(),
});
export type WebWsServerEvent = z.infer<typeof WebWsServerEventSchema>;

export const WebWsSendInputSchema = z.object({
  sessionId: z.string().min(1).max(80),
  isBinary: z.boolean(),
  data: z.string().max(3 * 1024 * 1024),
});
export type WebWsSendInput = z.infer<typeof WebWsSendInputSchema>;

export const WebWsCloseInputSchema = z.object({
  sessionId: z.string().min(1).max(80),
  code: z.number().int().optional(),
  reason: z.string().max(123).optional(),
});
export type WebWsCloseInput = z.infer<typeof WebWsCloseInputSchema>;

// ============================================================================
// Self-install bundle schema (v1.3.0)
// ============================================================================

export const SelfInstallBundleSchema = z.object({
  version: z.string().min(1),
  tarGzBase64: z.string().min(1),
  byteLength: z.number().int().positive(),
});
export type SelfInstallBundle = z.infer<typeof SelfInstallBundleSchema>;
