import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import {
  createPortalFault,
  PortalCodedError,
} from "../shared/errors.js";
import {
  formatPairingCode,
  parsePairingCode,
} from "../shared/pairing-code.js";
import {
  normalizeOriginPath,
  previewRouteId,
  type AgentPreviewCandidate,
  type AuthorizedService,
  type PairedRemoteHost,
  type PortalFullState,
  type PortalHostSettings,
  type StaticPreviewSummary,
} from "../shared/types.js";
import { PortalClientNode } from "./client-node.js";
import { PortalRemoteNode } from "./remote-node.js";
import { SafeLogger, defaultLogger } from "./redact.js";
import { normalizeRelayEndpoint } from "./relay-url.js";
import { SafeStaticServer } from "./safe-static.js";
import {
  createRemoteIdentity,
  FilePortalStorage,
  generatePairingToken,
  hashPairingToken,
  type PersistedForward,
  type PersistedPairedHost,
  type PersistedPortalConfig,
  type PortalStorage,
} from "./storage.js";

const PLUGIN_VERSION = "0.1.0";

export interface PortalServiceOptions {
  storage?: PortalStorage;
  logger?: SafeLogger;
  hostLabel?: string;
  defaultRelayEndpoint?: string;
  defaultRelayUseTls?: boolean;
}

export class PortalService {
  readonly #storage: PortalStorage;
  readonly #logger: SafeLogger;
  readonly #hostLabel: string;
  readonly #defaultRelayEndpoint: string;
  readonly #defaultRelayUseTls: boolean;

  #config: PersistedPortalConfig;
  #remoteNode: PortalRemoteNode;
  #clientNode: PortalClientNode;
  #staticServers = new Map<string, { server: SafeStaticServer; serviceId: string }>();
  #listeners = new Set<(state: PortalFullState) => void>();
  #started = false;
  #emitScheduled = false;

  constructor(options: PortalServiceOptions = {}) {
    this.#storage = options.storage ?? new FilePortalStorage();
    this.#logger = options.logger ?? defaultLogger;
    this.#hostLabel = options.hostLabel ?? hostname();
    this.#defaultRelayEndpoint =
      options.defaultRelayEndpoint ??
      process.env.PASEO_PORTAL_RELAY_ENDPOINT ??
      "relay.paseo.sh:443";
    this.#defaultRelayUseTls =
      options.defaultRelayUseTls ??
      process.env.PASEO_PORTAL_RELAY_TLS !== "0";

    this.#config = this.#storage.load();
    let dirty = false;
    if (!this.#config.hostId) {
      this.#config.hostId = `portal_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
      dirty = true;
    }
    if (!this.#config.settings) {
      this.#config.settings = {
        relayEndpoint: this.#defaultRelayEndpoint,
        relayUseTls: this.#defaultRelayUseTls,
        requireLocalAuth: true,
        defaultAutoOpen: true,
      };
      dirty = true;
    }
    if (!this.#config.identity) {
      this.#config.identity = createRemoteIdentity();
      dirty = true;
    }
    if (dirty) {
      this.#saveConfig();
    }

    this.#remoteNode = new PortalRemoteNode(
      {
        getIdentity: () => this.#ensureIdentity(),
        getRelayConfig: () => ({
          endpoint: this.#getSettings().relayEndpoint,
          useTls: this.#getSettings().relayUseTls,
        }),
        getHostInfo: () => ({
          hostId: this.#config.hostId!,
          hostLabel: this.#hostLabel,
        }),
        getPairings: () => this.#config.pairings ?? [],
        touchPairing: (pairingId) => {
          const pairings = this.#config.pairings ?? [];
          const found = pairings.find((p) => p.id === pairingId);
          if (found) {
            found.lastSeenAt = new Date().toISOString();
            this.#saveConfig();
            this.#scheduleEmit();
          }
        },
        getAuthorizedServices: () => this.#config.authorizedServices ?? [],
        onStatusChange: () => this.#scheduleEmit(),
      },
      this.#logger,
    );

    this.#clientNode = new PortalClientNode(
      {
        getClientLabel: () => this.#hostLabel,
        getRequireLocalAuth: () => this.#getSettings().requireLocalAuth,
        onPairedHostConnected: (hostRefId, remoteLabel) => {
          const hosts = this.#config.pairedHosts ?? [];
          const found = hosts.find((h) => h.id === hostRefId);
          if (found) {
            found.label = remoteLabel;
            found.lastConnectedAt = new Date().toISOString();
            this.#saveConfig();
          }
        },
        onStateChange: () => this.#scheduleEmit(),
      },
      this.#logger,
    );
  }

  get hostId(): string {
    return this.#config.hostId!;
  }

  async start(): Promise<void> {
    if (this.#started) return;
    this.#started = true;

    // Register paired hosts on client node.
    for (const host of this.#config.pairedHosts ?? []) {
      this.#clientNode.registerHost(host);
    }

    // Restore persisted static previews.
    const keptPreviews = [];
    for (const preview of this.#config.staticPreviews ?? []) {
      try {
        const staticServer = new SafeStaticServer(preview.rootDir);
        const port = await staticServer.start();
        const serviceId = `svc_static_${preview.id}`;
        this.#staticServers.set(preview.id, { server: staticServer, serviceId });
        this.#upsertAuthorizedService({
          id: serviceId,
          port,
          targetHost: "127.0.0.1",
          label: preview.label,
          defaultPath: "/",
          enabled: true,
          source: "static-preview",
          workspaceId: preview.workspaceId,
          staticRoot: staticServer.rootDir,
          createdAt: preview.createdAt,
        });
        keptPreviews.push(preview);
      } catch (err) {
        this.#logger.warn(`skipped restoring static preview "${preview.label}"`);
        void err;
      }
    }
    this.#config.staticPreviews = keptPreviews;
    this.#saveConfig();

    // Start remote sharing if enabled.
    if (this.#config.sharingEnabled) {
      this.#remoteNode.start();
    }

    // Re-open enabled forwards lazily.
    for (const fwd of this.#config.forwards ?? []) {
      if (fwd.enabled) {
        try {
          await this.#clientNode.openForward(fwd);
        } catch (err) {
          this.#logger.error(`failed to restore forward "${fwd.name}"`, err);
        }
      }
    }
    this.#scheduleEmit();
  }

  async stop(): Promise<void> {
    this.#started = false;
    this.#remoteNode.stop();
    await this.#clientNode.stopAll();
    for (const entry of this.#staticServers.values()) {
      await entry.server.stop();
    }
    this.#staticServers.clear();
    this.#listeners.clear();
  }

  subscribe(listener: (state: PortalFullState) => void): () => void {
    this.#listeners.add(listener);
    listener(this.getState());
    return () => {
      this.#listeners.delete(listener);
    };
  }

  getState(): PortalFullState {
    const settings = this.#getSettings();
    const identity = this.#ensureIdentity();
    const remoteMetrics = this.#remoteNode.getMetrics();

    const staticPreviews: StaticPreviewSummary[] = [];
    for (const p of this.#config.staticPreviews ?? []) {
      const running = this.#staticServers.get(p.id);
      if (running) {
        staticPreviews.push({
          id: p.id,
          label: p.label,
          rootDir: p.rootDir,
          port: running.server.port,
          workspaceId: p.workspaceId,
          createdAt: p.createdAt,
        });
      }
    }

    return {
      version: PLUGIN_VERSION,
      hostLabel: this.#hostLabel,
      hostId: this.#config.hostId!,
      settings,
      forwards: this.#clientNode.getForwardStates(this.#config.forwards ?? []),
      pairedHosts: this.#clientNode.getPairedHostStates(),
      sharing: {
        relayEnabled: Boolean(this.#config.sharingEnabled),
        relayStatus: this.#remoteNode.status,
        relayFault: this.#remoteNode.fault,
        routeIdPreview: this.#config.sharingEnabled ? previewRouteId(identity.routeId) : null,
        authorizedServices: this.#config.authorizedServices ?? [],
        pendingAgentPreviews: (this.#config.pendingAgentPreviews ?? []).filter(
          (p) => p.status === "pending",
        ),
        staticPreviews,
        activePairings: (this.#config.pairings ?? [])
          .filter((p) => !p.revokedAt)
          .map((p) => ({
            id: p.id,
            label: p.label,
            createdAt: p.createdAt,
            lastSeenAt: p.lastSeenAt,
            activeSessions: remoteMetrics.sessionCountByPairing.get(p.id) ?? 0,
          })),
        activeDataSessions: remoteMetrics.activeDataSessions,
        activeUpstreamStreams: remoteMetrics.activeUpstreamStreams,
        activeUpstreamWebSockets: remoteMetrics.activeUpstreamWebSockets,
      },
    };
  }

  updateSettings(patch: Partial<PortalHostSettings>): PortalFullState {
    const current = this.#getSettings();
    const nextUseTls = patch.relayUseTls ?? current.relayUseTls;
    const nextEndpoint = patch.relayEndpoint
      ? normalizeRelayEndpoint(patch.relayEndpoint, nextUseTls)
      : current.relayEndpoint;
    const relayChanged =
      nextEndpoint !== current.relayEndpoint || nextUseTls !== current.relayUseTls;
    this.#config.settings = {
      relayEndpoint: nextEndpoint,
      relayUseTls: nextUseTls,
      requireLocalAuth: patch.requireLocalAuth ?? current.requireLocalAuth,
      defaultAutoOpen: patch.defaultAutoOpen ?? current.defaultAutoOpen,
    };
    this.#saveConfig();
    if (relayChanged && this.#config.sharingEnabled) {
      this.#remoteNode.restart();
    }
    this.#emitNow();
    return this.getState();
  }

  async addPairedHost(
    pairingCode: string,
    labelOverride?: string,
  ): Promise<{ host: PairedRemoteHost; state: PortalFullState }> {
    const offer = parsePairingCode(pairingCode);
    const existing = (this.#config.pairedHosts ?? []).find((h) => h.hostId === offer.hostId);
    const entry: PersistedPairedHost = {
      id: existing?.id ?? `h_${randomUUID().replace(/-/g, "").slice(0, 10)}`,
      hostId: offer.hostId,
      label: labelOverride?.trim() || offer.hostLabel,
      relayEndpoint: offer.relayEndpoint,
      relayUseTls: offer.relayUseTls,
      routeId: offer.routeId,
      publicKeyB64: offer.publicKeyB64,
      pairingId: offer.pairingId,
      pairingToken: offer.pairingToken,
      lastConnectedAt: existing?.lastConnectedAt ?? null,
    };

    if (!this.#config.pairedHosts) this.#config.pairedHosts = [];
    if (existing) {
      const idx = this.#config.pairedHosts.findIndex((h) => h.id === existing.id);
      this.#config.pairedHosts[idx] = entry;
    } else {
      this.#config.pairedHosts.push(entry);
    }
    this.#saveConfig();

    this.#clientNode.registerHost(entry);
    this.#clientNode.reconnectHost(entry.id);
    await this.#clientNode.connectHost(entry.id, 6_000);

    const state = this.getState();
    const host = state.pairedHosts.find((h) => h.id === entry.id)!;
    this.#emitNow();
    return { host, state };
  }

  removePairedHost(hostRefId: string): PortalFullState {
    this.#clientNode.removeHost(hostRefId);
    this.#config.pairedHosts = (this.#config.pairedHosts ?? []).filter((h) => h.id !== hostRefId);
    this.#config.forwards = (this.#config.forwards ?? []).filter((f) => f.hostRefId !== hostRefId);
    this.#saveConfig();
    this.#emitNow();
    return this.getState();
  }

  reconnectHost(hostRefId: string): PortalFullState {
    this.#clientNode.reconnectHost(hostRefId);
    this.#emitNow();
    return this.getState();
  }

  refreshPairedHost(hostRefId: string): PortalFullState {
    this.#clientNode.refreshHostServices(hostRefId);
    return this.getState();
  }

  async openForward(input: {
    hostRefId: string;
    remotePort: number;
    path?: string;
    name?: string;
    preferredLocalPort?: number;
  }): Promise<{
    forward: PortalFullState["forwards"][number];
    launchUrl: string | null;
    displayUrl: string | null;
    reused: boolean;
    state: PortalFullState;
  }> {
    const hostExists = (this.#config.pairedHosts ?? []).some((h) => h.id === input.hostRefId);
    if (!hostExists) {
      throw new PortalCodedError("HOST_UNPAIRED", "Selected remote host is not paired.", false);
    }

    if (!this.#config.forwards) this.#config.forwards = [];
    const defaultPath = normalizeOriginPath(input.path);
    const label = input.name?.trim() || `Port ${input.remotePort}`;
    let cfg = this.#config.forwards.find(
      (f) => f.hostRefId === input.hostRefId && f.remotePort === input.remotePort,
    );
    if (cfg) {
      cfg.defaultPath = defaultPath;
      cfg.name = label;
      cfg.enabled = true;
      if (input.preferredLocalPort !== undefined && input.preferredLocalPort > 0) {
        cfg.preferredLocalPort = input.preferredLocalPort;
      }
    } else {
      cfg = {
        id: `fwd_${randomUUID().replace(/-/g, "").slice(0, 10)}`,
        hostRefId: input.hostRefId,
        name: label,
        remotePort: input.remotePort,
        defaultPath,
        preferredLocalPort: input.preferredLocalPort ?? 0,
        enabled: true,
      };
      this.#config.forwards.push(cfg);
    }
    this.#saveConfig();

    const opened = await this.#clientNode.openForward(cfg);
    const state = this.getState();
    this.#emitNow();
    return {
      forward: opened.state,
      launchUrl: opened.launchUrl,
      displayUrl: opened.displayUrl,
      reused: opened.reused,
      state,
    };
  }

  async stopForward(id: string): Promise<PortalFullState> {
    const cfg = (this.#config.forwards ?? []).find((f) => f.id === id);
    if (cfg) {
      cfg.enabled = false;
      this.#saveConfig();
    }
    await this.#clientNode.stopForward(id);
    this.#emitNow();
    return this.getState();
  }

  async removeForward(id: string): Promise<PortalFullState> {
    await this.#clientNode.stopForward(id);
    this.#config.forwards = (this.#config.forwards ?? []).filter((f) => f.id !== id);
    this.#saveConfig();
    this.#emitNow();
    return this.getState();
  }

  setRemoteSharingEnabled(enabled: boolean): PortalFullState {
    this.#config.sharingEnabled = enabled;
    this.#saveConfig();
    if (enabled) {
      this.#remoteNode.start();
    } else {
      this.#remoteNode.stop();
    }
    this.#emitNow();
    return this.getState();
  }

  createPairingOffer(input: {
    label?: string;
    authorizePorts?: Array<{ port: number; label?: string; defaultPath?: string }>;
  }): { pairingId: string; pairingCode: string; state: PortalFullState } {
    if (!this.#config.sharingEnabled) {
      this.#config.sharingEnabled = true;
      this.#remoteNode.start();
    }
    const identity = this.#ensureIdentity();
    const settings = this.#getSettings();

    if (input.authorizePorts) {
      for (const spec of input.authorizePorts) {
        this.authorizeService({
          port: spec.port,
          targetHost: "127.0.0.1",
          label: spec.label ?? `Port ${spec.port}`,
          defaultPath: spec.defaultPath ?? "/",
        });
      }
    }

    const pairingId = `pair_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const pairingToken = generatePairingToken();
    if (!this.#config.pairings) this.#config.pairings = [];
    this.#config.pairings.push({
      id: pairingId,
      label: input.label?.trim() || "Mac Desktop",
      tokenHash: hashPairingToken(pairingToken),
      createdAt: new Date().toISOString(),
      lastSeenAt: null,
      revokedAt: null,
    });
    this.#saveConfig();

    const suggestedServices = (this.#config.authorizedServices ?? [])
      .filter((s) => s.enabled)
      .map((s) => ({
        port: s.port,
        defaultPath: s.defaultPath,
        label: s.label,
      }));

    const pairingCode = formatPairingCode({
      v: 1,
      relayEndpoint: settings.relayEndpoint,
      relayUseTls: settings.relayUseTls,
      routeId: identity.routeId,
      publicKeyB64: identity.publicKeyB64,
      hostId: this.#config.hostId!,
      hostLabel: this.#hostLabel,
      pairingId,
      pairingToken,
      suggestedServices,
    });

    this.#emitNow();
    return { pairingId, pairingCode, state: this.getState() };
  }

  revokePairing(pairingId: string): PortalFullState {
    const record = (this.#config.pairings ?? []).find((p) => p.id === pairingId);
    if (record && !record.revokedAt) {
      record.revokedAt = new Date().toISOString();
      this.#saveConfig();
      this.#remoteNode.revokePairing(pairingId);
    }
    this.#emitNow();
    return this.getState();
  }

  rotateRemoteIdentity(): PortalFullState {
    this.#config.identity = createRemoteIdentity();
    this.#config.pairings = (this.#config.pairings ?? []).map((p) => ({
      ...p,
      revokedAt: p.revokedAt ?? new Date().toISOString(),
    }));
    this.#saveConfig();
    if (this.#config.sharingEnabled) {
      this.#remoteNode.restart();
    }
    this.#emitNow();
    return this.getState();
  }

  authorizeService(input: {
    port: number;
    targetHost?: "127.0.0.1" | "::1";
    label?: string;
    defaultPath?: string;
    source?: AuthorizedService["source"];
    workspaceId?: string;
    staticRoot?: string;
  }): PortalFullState {
    const existing = (this.#config.authorizedServices ?? []).find(
      (s) => s.port === input.port && s.source !== "static-preview",
    );
    const service: AuthorizedService = {
      id: existing?.id ?? `svc_${randomUUID().replace(/-/g, "").slice(0, 10)}`,
      port: input.port,
      targetHost: input.targetHost ?? "127.0.0.1",
      label: input.label?.trim() || `Port ${input.port}`,
      defaultPath: normalizeOriginPath(input.defaultPath),
      enabled: true,
      source: input.source ?? "manual",
      workspaceId: input.workspaceId,
      staticRoot: input.staticRoot,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    this.#upsertAuthorizedService(service);
    this.#saveConfig();
    this.#remoteNode.broadcastServicesSnapshot();
    this.#emitNow();
    return this.getState();
  }

  updateAuthorizedService(input: {
    id: string;
    label?: string;
    defaultPath?: string;
    enabled?: boolean;
  }): PortalFullState {
    const svc = (this.#config.authorizedServices ?? []).find((s) => s.id === input.id);
    if (!svc) return this.getState();
    if (input.label !== undefined) svc.label = input.label.trim() || svc.label;
    if (input.defaultPath !== undefined) svc.defaultPath = normalizeOriginPath(input.defaultPath);
    if (input.enabled !== undefined) svc.enabled = input.enabled;
    this.#saveConfig();
    this.#remoteNode.broadcastServicesSnapshot();
    this.#emitNow();
    return this.getState();
  }

  revokeAuthorizedService(id: string): PortalFullState {
    this.#config.authorizedServices = (this.#config.authorizedServices ?? []).filter(
      (s) => s.id !== id,
    );
    this.#saveConfig();
    this.#remoteNode.broadcastServicesSnapshot();
    this.#emitNow();
    return this.getState();
  }

  registerAgentPreview(input: {
    workspaceId: string;
    workspaceCwd: string;
    agentId: string;
    port: number;
    path: string;
    title: string;
    description?: string;
  }): AgentPreviewCandidate {
    if (!this.#config.pendingAgentPreviews) this.#config.pendingAgentPreviews = [];
    const existing = this.#config.pendingAgentPreviews.find(
      (p) => p.workspaceId === input.workspaceId && p.port === input.port,
    );
    const candidate: AgentPreviewCandidate = {
      id: existing?.id ?? `prev_${randomUUID().replace(/-/g, "").slice(0, 10)}`,
      workspaceId: input.workspaceId,
      workspaceCwd: input.workspaceCwd,
      agentId: input.agentId,
      port: input.port,
      path: normalizeOriginPath(input.path),
      title: input.title.trim() || `Preview :${input.port}`,
      description: input.description?.trim() || undefined,
      createdAt: new Date().toISOString(),
      status: "pending",
    };
    if (existing) {
      const idx = this.#config.pendingAgentPreviews.findIndex((p) => p.id === existing.id);
      this.#config.pendingAgentPreviews[idx] = candidate;
    } else {
      this.#config.pendingAgentPreviews.push(candidate);
    }
    this.#saveConfig();
    this.#emitNow();
    return candidate;
  }

  unregisterAgentPreview(workspaceId: string, port: number): boolean {
    const before = (this.#config.pendingAgentPreviews ?? []).length;
    this.#config.pendingAgentPreviews = (this.#config.pendingAgentPreviews ?? []).filter(
      (p) => !(p.workspaceId === workspaceId && p.port === port),
    );
    this.#config.authorizedServices = (this.#config.authorizedServices ?? []).filter(
      (s) => !(s.workspaceId === workspaceId && s.port === port && s.source === "agent"),
    );
    this.#saveConfig();
    this.#remoteNode.broadcastServicesSnapshot();
    this.#emitNow();
    return (this.#config.pendingAgentPreviews ?? []).length < before;
  }

  decideAgentPreview(id: string, decision: "approve" | "reject"): {
    candidate: AgentPreviewCandidate | null;
    state: PortalFullState;
  } {
    const candidate = (this.#config.pendingAgentPreviews ?? []).find((p) => p.id === id) ?? null;
    if (!candidate) return { candidate: null, state: this.getState() };
    candidate.status = decision === "approve" ? "approved" : "rejected";
    if (decision === "approve") {
      this.authorizeService({
        port: candidate.port,
        targetHost: "127.0.0.1",
        label: candidate.title,
        defaultPath: candidate.path,
        source: "agent",
        workspaceId: candidate.workspaceId,
      });
    } else {
      this.#saveConfig();
      this.#emitNow();
    }
    return { candidate, state: this.getState() };
  }

  async startStaticPreview(input: {
    rootDir: string;
    label?: string;
    workspaceId?: string;
  }): Promise<{ port: number; state: PortalFullState }> {
    const staticServer = new SafeStaticServer(input.rootDir);
    const port = await staticServer.start();
    const id = randomUUID().replace(/-/g, "").slice(0, 10);
    const createdAt = new Date().toISOString();
    const label = input.label?.trim() || `Static (${staticServer.rootDir.split("/").pop() || "site"})`;
    const serviceId = `svc_static_${id}`;
    this.#staticServers.set(id, { server: staticServer, serviceId });

    if (!this.#config.staticPreviews) this.#config.staticPreviews = [];
    this.#config.staticPreviews.push({
      id,
      label,
      rootDir: staticServer.rootDir,
      workspaceId: input.workspaceId,
      createdAt,
    });
    this.#upsertAuthorizedService({
      id: serviceId,
      port,
      targetHost: "127.0.0.1",
      label,
      defaultPath: "/",
      enabled: true,
      source: "static-preview",
      workspaceId: input.workspaceId,
      staticRoot: staticServer.rootDir,
      createdAt,
    });
    this.#saveConfig();
    this.#remoteNode.broadcastServicesSnapshot();
    this.#emitNow();
    return { port, state: this.getState() };
  }

  async stopStaticPreview(id: string): Promise<PortalFullState> {
    const entry = this.#staticServers.get(id);
    if (entry) {
      this.#staticServers.delete(id);
      await entry.server.stop();
      this.#config.authorizedServices = (this.#config.authorizedServices ?? []).filter(
        (s) => s.id !== entry.serviceId,
      );
    }
    this.#config.staticPreviews = (this.#config.staticPreviews ?? []).filter((p) => p.id !== id);
    this.#saveConfig();
    this.#remoteNode.broadcastServicesSnapshot();
    this.#emitNow();
    return this.getState();
  }

  getWorkspaceActiveResources(workspaceId: string): {
    services: AuthorizedService[];
    staticPreviews: StaticPreviewSummary[];
  } {
    const services = (this.#config.authorizedServices ?? []).filter(
      (s) => s.workspaceId === workspaceId && s.enabled,
    );
    const staticPreviews = (this.#config.staticPreviews ?? [])
      .filter((p) => p.workspaceId === workspaceId)
      .map((p) => ({
        ...p,
        port: this.#staticServers.get(p.id)?.server.port ?? 0,
      }))
      .filter((p) => p.port > 0);
    return { services, staticPreviews };
  }

  async cleanupWorkspace(workspaceId: string): Promise<void> {
    const previews = (this.#config.staticPreviews ?? []).filter((p) => p.workspaceId === workspaceId);
    for (const p of previews) {
      await this.stopStaticPreview(p.id);
    }
    this.#config.authorizedServices = (this.#config.authorizedServices ?? []).filter(
      (s) => s.workspaceId !== workspaceId,
    );
    this.#config.pendingAgentPreviews = (this.#config.pendingAgentPreviews ?? []).filter(
      (p) => p.workspaceId !== workspaceId,
    );
    this.#saveConfig();
    this.#remoteNode.broadcastServicesSnapshot();
    this.#emitNow();
  }

  getWorkspacePreviewsForMetadata(workspaceId: string): Array<{
    id: string;
    port: number;
    path: string;
    title: string;
    description?: string;
    status: "pending" | "approved" | "rejected";
    hostId: string;
    updatedAt: string;
  }> {
    return (this.#config.pendingAgentPreviews ?? [])
      .filter((p) => p.workspaceId === workspaceId)
      .map((p) => ({
        id: p.id,
        port: p.port,
        path: p.path,
        title: p.title,
        description: p.description,
        status: p.status,
        hostId: this.#config.hostId!,
        updatedAt: p.createdAt,
      }));
  }

  getForwardAccessTokenForTesting(forwardId: string): string | null {
    return this.#clientNode.getForwardAccessTokenForTesting(forwardId);
  }

  getFaultSummary(code: Parameters<typeof createPortalFault>[0], msg: string) {
    return createPortalFault(code, msg);
  }

  #getSettings(): PortalHostSettings {
    return (
      this.#config.settings ?? {
        relayEndpoint: this.#defaultRelayEndpoint,
        relayUseTls: this.#defaultRelayUseTls,
        requireLocalAuth: true,
        defaultAutoOpen: true,
      }
    );
  }

  #ensureIdentity() {
    if (!this.#config.identity) {
      this.#config.identity = createRemoteIdentity();
      this.#saveConfig();
    }
    return this.#config.identity;
  }

  #upsertAuthorizedService(service: AuthorizedService): void {
    if (!this.#config.authorizedServices) this.#config.authorizedServices = [];
    const idx = this.#config.authorizedServices.findIndex((s) => s.id === service.id);
    if (idx >= 0) {
      this.#config.authorizedServices[idx] = service;
    } else {
      this.#config.authorizedServices.push(service);
    }
  }

  #saveConfig(): void {
    this.#storage.save(this.#config);
  }

  #scheduleEmit(): void {
    if (this.#emitScheduled || this.#listeners.size === 0) return;
    this.#emitScheduled = true;
    queueMicrotask(() => {
      this.#emitScheduled = false;
      this.#emitNow();
    });
  }

  #emitNow(): void {
    if (this.#listeners.size === 0) return;
    const snapshot = this.getState();
    for (const listener of this.#listeners) {
      try {
        listener(snapshot);
      } catch {
        // Ignore subscriber callback errors.
      }
    }
  }
}
