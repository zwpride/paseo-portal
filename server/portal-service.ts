import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { Transport } from "@getpaseo/relay/e2ee";
import {
  createPortalFault,
  PortalCodedError,
} from "../shared/errors.js";
import {
  formatPairingCode,
  parsePairingCode,
} from "../shared/pairing-code.js";
import {
  type AgentPreviewCandidate,
  type AuthorizedService,
  type AutoConnectBundle,
  type DetectedPortService,
  type PairedRemoteHost,
  type PortAttributeRule,
  type PortalFullState,
  type PortalHostSettings,
  type PortVisibility,
  type SelfInstallBundle,
  type StaticPreviewSummary,
  type WebPageSnapshot,
  type WebProxyFetchInput,
  type WebProxyFetchOutput,
  type WebSseEvent,
  type WebWsCloseInput,
  type WebWsSendInput,
  type WebWsServerEvent,
  normalizeOriginPath,
  previewRouteId,
} from "../shared/types.js";
import { PortalClientNode } from "./client-node.js";
import { LocalControllerServer } from "./local-controller.js";
import {
  detectTailscaleIp,
  discoverDirectEndpoints,
  readPaseoServerId,
} from "./net-discovery.js";
import { areDetectedPortsEqual, PortScanner } from "./port-scanner.js";
import { PortalRemoteNode } from "./remote-node.js";
import { SafeLogger, defaultLogger } from "./redact.js";
import { normalizeRelayEndpoint } from "./relay-url.js";
import { SafeStaticServer } from "./safe-static.js";
import { loadSelfInstallBundle } from "./self-bundle.js";
import { PortalWebViewerService } from "./web-viewer.js";
import {
  createRemoteIdentity,
  FilePortalStorage,
  generatePairingToken,
  hashPairingToken,
  type PersistedPairedHost,
  type PersistedPortalConfig,
  type PortalStorage,
} from "./storage.js";

const PLUGIN_VERSION = "0.4.0";

export interface PortalServiceOptions {
  storage?: PortalStorage;
  logger?: SafeLogger;
  hostLabel?: string;
  paseoServerId?: string | null;
  defaultRelayEndpoint?: string;
  defaultRelayUseTls?: boolean;
  restrictToAuthorizedPorts?: boolean;
  enableDirect?: boolean;
  enableRelay?: boolean;
  directBindHost?: string;
  enableLocalController?: boolean;
  localControllerPort?: number;
  portScanIntervalMs?: number;
  disableDirectDial?: boolean;
  disableSshDial?: boolean;
  disableRelayDial?: boolean;
}

export class PortalService {
  readonly #storage: PortalStorage;
  readonly #logger: SafeLogger;
  readonly #hostLabel: string;
  readonly #paseoServerId: string | null;
  readonly #defaultRelayEndpoint: string;
  readonly #defaultRelayUseTls: boolean;
  readonly #portScanIntervalMs: number;

  #config: PersistedPortalConfig;
  #remoteNode: PortalRemoteNode;
  #clientNode: PortalClientNode;
  #localController: LocalControllerServer;
  #webViewer: PortalWebViewerService;
  #portScanner = new PortScanner();
  #scanTimer: ReturnType<typeof setInterval> | null = null;
  #staticServers = new Map<string, { server: SafeStaticServer; serviceId: string }>();
  #listeners = new Set<(state: PortalFullState) => void>();
  #discoveryListeners = new Set<() => void>();
  #sshTargetOverrides = new Map<string, string | null>();
  #started = false;
  #stopPromise: Promise<void> | null = null;
  #emitScheduled = false;

  constructor(options: PortalServiceOptions = {}) {
    this.#storage = options.storage ?? new FilePortalStorage();
    this.#logger = options.logger ?? defaultLogger;
    this.#hostLabel = options.hostLabel ?? hostname();
    this.#paseoServerId =
      options.paseoServerId !== undefined ? options.paseoServerId : readPaseoServerId();
    this.#defaultRelayEndpoint =
      options.defaultRelayEndpoint ??
      process.env.PASEO_PORTAL_RELAY_ENDPOINT ??
      "relay.paseo.sh:443";
    this.#defaultRelayUseTls =
      options.defaultRelayUseTls ??
      process.env.PASEO_PORTAL_RELAY_TLS !== "0";
    this.#portScanIntervalMs = options.portScanIntervalMs ?? 3_000;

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
        autoForwardNewPorts: false,
        notifyOnNewPort: true,
      };
      dirty = true;
    }
    if (!this.#config.identity) {
      this.#config.identity = createRemoteIdentity();
      dirty = true;
    }
    // Zero-config default (including one-time migration from v0.1.0 configs with sharingEnabled: false).
    if (!this.#config.zeroConfigMigrated) {
      this.#config.sharingEnabled = true;
      this.#config.zeroConfigMigrated = true;
      dirty = true;
    }
    if (this.#ensureAutoPairingInternal()) {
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
        getBlockedPorts: () => this.#getExcludedPorts(),
        onStatusChange: () => {
          this.#scheduleEmit();
          this.#notifyDiscoveryListeners();
        },
      },
      this.#logger,
      {
        enableDirect: options.enableDirect ?? true,
        enableRelay: options.enableRelay ?? true,
        directBindHost: options.directBindHost ?? "0.0.0.0",
        restrictToAuthorizedPorts: options.restrictToAuthorizedPorts ?? false,
      },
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
      {
        disableDirect: options.disableDirectDial,
        disableSsh: options.disableSshDial,
        disableRelay: options.disableRelayDial,
      },
    );

    this.#localController = new LocalControllerServer(this, this.#logger, {
      enabled: options.enableLocalController ?? true,
      preferredPort: options.localControllerPort,
    });

    this.#webViewer = new PortalWebViewerService({
      isBlockedPort: (port) => {
        if (this.#remoteNode.directPort === port) return true;
        if (this.#localController.port === port) return true;
        return false;
      },
    });
  }

  get hostId(): string {
    return this.#config.hostId!;
  }

  get paseoServerId(): string | null {
    return this.#paseoServerId;
  }

  get directPort(): number | null {
    return this.#remoteNode.directPort;
  }

  get localControllerPort(): number | null {
    return this.#localController.port;
  }

  async start(): Promise<void> {
    if (this.#started) return;
    this.#started = true;

    for (const host of this.#config.pairedHosts ?? []) {
      this.#clientNode.registerHost(host);
    }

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
      } catch {
        this.#logger.warn(`skipped restoring static preview "${preview.label}"`);
      }
    }
    this.#config.staticPreviews = keptPreviews;
    this.#saveConfig();

    await this.#localController.start();
    if (!this.#started) return;

    if (this.#config.sharingEnabled !== false) {
      this.#remoteNode.start();
      await this.#remoteNode.waitForDirectReady();
      if (!this.#started) return;
    }

    await this.#runPortScan(false);
    if (!this.#started) return;
    if (this.#portScanIntervalMs > 0) {
      this.#scanTimer = setInterval(() => {
        if (!this.#started) return;
        void this.#runPortScan(true);
      }, this.#portScanIntervalMs);
      this.#scanTimer.unref?.();
    }

    for (const fwd of this.#config.forwards ?? []) {
      if (!this.#started) return;
      if (fwd.enabled) {
        try {
          await this.#clientNode.openForward(fwd);
        } catch (err) {
          this.#logger.error(`failed to restore forward "${fwd.name}"`, err);
        }
      }
    }
    this.#notifyDiscoveryListeners();
    this.#scheduleEmit();
  }

  async stop(): Promise<void> {
    if (this.#stopPromise) return await this.#stopPromise;
    this.#started = false;
    this.#stopPromise = (async () => {
      if (this.#scanTimer) {
        clearInterval(this.#scanTimer);
        this.#scanTimer = null;
      }
      this.#webViewer.stop();
      await this.#localController.stop();
      this.#remoteNode.stop();
      await this.#clientNode.stopAll();
      const staticEntries = Array.from(this.#staticServers.values());
      this.#staticServers.clear();
      for (const entry of staticEntries) {
        await entry.server.stop();
      }
      this.#listeners.clear();
      this.#discoveryListeners.clear();
    })().finally(() => {
      this.#stopPromise = null;
    });
    return await this.#stopPromise;
  }

  subscribe(listener: (state: PortalFullState) => void): () => void {
    this.#listeners.add(listener);
    listener(this.getState());
    return () => {
      this.#listeners.delete(listener);
    };
  }

  onDiscoveryChange(listener: () => void): () => void {
    this.#discoveryListeners.add(listener);
    return () => {
      this.#discoveryListeners.delete(listener);
    };
  }

  async scanListeningPorts(): Promise<PortalFullState> {
    await this.#runPortScan(true);
    return this.getState();
  }

  getAutoConnectBundle(): AutoConnectBundle {
    const identity = this.#ensureIdentity();
    const settings = this.#getSettings();
    if (this.#ensureAutoPairingInternal()) {
      this.#saveConfig();
    }
    const directPort = this.#remoteNode.directPort;
    const directEndpoints = directPort ? discoverDirectEndpoints(directPort) : [];
    const sshTarget = this.#paseoServerId
      ? (this.#sshTargetOverrides.get(this.#paseoServerId) ?? null)
      : null;

    return {
      v: 2,
      hostId: this.#config.hostId!,
      paseoServerId: this.#paseoServerId,
      hostLabel: this.#hostLabel,
      tailscaleIp: detectTailscaleIp(),
      directEndpoints,
      sshTarget,
      relayEndpoint: settings.relayEndpoint,
      relayUseTls: settings.relayUseTls,
      routeId: identity.routeId,
      publicKeyB64: identity.publicKeyB64,
      pairingId: this.#config.autoPairingId!,
      pairingToken: this.#config.autoPairingToken!,
      detectedPorts: this.#getFilteredDetectedPorts(),
      updatedAt: new Date().toISOString(),
    };
  }

  applySshTargetOverrides(overrides: Record<string, string | null>): void {
    let changed = false;
    for (const [serverId, target] of Object.entries(overrides)) {
      if (this.#sshTargetOverrides.get(serverId) !== target) {
        this.#sshTargetOverrides.set(serverId, target);
        changed = true;
      }
      const matched = (this.#config.pairedHosts ?? []).find((h) => h.paseoServerId === serverId);
      if (matched && matched.sshTarget !== target) {
        matched.sshTarget = target;
        this.#clientNode.registerHost(matched);
        changed = true;
      }
    }
    if (changed) {
      this.#saveConfig();
      this.#scheduleEmit();
    }
  }

  async syncRemoteBundles(
    bundles: AutoConnectBundle[],
    sshTargetOverrides?: Record<string, string | null>,
  ): Promise<PairedRemoteHost[]> {
    if (sshTargetOverrides) {
      this.applySshTargetOverrides(sshTargetOverrides);
    }

    if (!this.#config.pairedHosts) this.#config.pairedHosts = [];
    const selfIdentity = this.#ensureIdentity();
    const updatedIds: string[] = [];

    for (const bundle of bundles) {
      // Skip self host bundle so a host does not list itself as a remote peer.
      if (
        bundle.hostId === this.#config.hostId ||
        (this.#paseoServerId && bundle.paseoServerId === this.#paseoServerId) ||
        bundle.routeId === selfIdentity.routeId
      ) {
        continue;
      }

      const existing = this.#config.pairedHosts.find(
        (h) =>
          h.hostId === bundle.hostId ||
          (bundle.paseoServerId && h.paseoServerId === bundle.paseoServerId),
      );
      const sshTarget =
        (bundle.paseoServerId ? this.#sshTargetOverrides.get(bundle.paseoServerId) : undefined) ??
        bundle.sshTarget ??
        existing?.sshTarget ??
        null;

      const entry: PersistedPairedHost = {
        id: existing?.id ?? `h_${randomUUID().replace(/-/g, "").slice(0, 10)}`,
        hostId: bundle.hostId,
        paseoServerId: bundle.paseoServerId ?? existing?.paseoServerId ?? null,
        label: bundle.hostLabel,
        directEndpoints: bundle.directEndpoints,
        sshTarget,
        relayEndpoint: bundle.relayEndpoint,
        relayUseTls: bundle.relayUseTls,
        routeId: bundle.routeId,
        publicKeyB64: bundle.publicKeyB64,
        pairingId: bundle.pairingId,
        pairingToken: bundle.pairingToken,
        lastConnectedAt: existing?.lastConnectedAt ?? null,
      };

      if (existing) {
        const idx = this.#config.pairedHosts.findIndex((h) => h.id === existing.id);
        this.#config.pairedHosts[idx] = entry;
      } else {
        this.#config.pairedHosts.push(entry);
      }
      this.#clientNode.registerHost(entry, bundle.detectedPorts);
      this.#clientNode.updateHostDetectedPorts(entry.id, bundle.detectedPorts);
      updatedIds.push(entry.id);
      await this.#maybeAutoForward(entry.id, bundle.hostId, bundle.detectedPorts);
    }

    if (updatedIds.length > 0) {
      this.#saveConfig();
      this.#emitNow();
    }

    const states = this.#clientNode.getPairedHostStates();
    return states.filter((s) => updatedIds.includes(s.id));
  }

  openRpcBridgeSession(
    sessionId: string,
    sendToClient: (bytes: Uint8Array) => void,
    onClosed?: () => void,
  ): void {
    this.#remoteNode.openRpcBridgeSession(sessionId, sendToClient, onClosed);
  }

  handleRpcBridgeData(sessionId: string, bytes: Uint8Array): void {
    this.#remoteNode.handleRpcBridgeData(sessionId, bytes);
  }

  closeRpcBridgeSession(sessionId: string): void {
    this.#remoteNode.closeRpcBridgeSession(sessionId);
  }

  async attachBridgeTransport(
    hostRefId: string,
    transport: Transport,
    cleanup?: () => void,
  ): Promise<boolean> {
    return await this.#clientNode.attachExternalTransport(hostRefId, transport, "paseo-rpc", cleanup);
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
      paseoServerId: this.#paseoServerId,
      tailscaleIp: detectTailscaleIp(),
      localControllerPort: this.#localController.port,
      directPort: this.#remoteNode.directPort,
      detectedPorts: this.#getFilteredDetectedPorts(),
      portAttributes: this.#config.portAttributes ?? [],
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
      autoForwardNewPorts: patch.autoForwardNewPorts ?? current.autoForwardNewPorts ?? false,
      notifyOnNewPort: patch.notifyOnNewPort ?? current.notifyOnNewPort ?? true,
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
    if (
      offer.hostId === this.#config.hostId ||
      offer.routeId === this.#ensureIdentity().routeId
    ) {
      throw new PortalCodedError("AUTH_INVALID", "Cannot pair a host with itself.", false);
    }
    const existing = (this.#config.pairedHosts ?? []).find((h) => h.hostId === offer.hostId);
    const entry: PersistedPairedHost = {
      id: existing?.id ?? `h_${randomUUID().replace(/-/g, "").slice(0, 10)}`,
      hostId: offer.hostId,
      paseoServerId: existing?.paseoServerId ?? null,
      label: labelOverride?.trim() || offer.hostLabel,
      directEndpoints: existing?.directEndpoints,
      sshTarget: existing?.sshTarget ?? null,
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
    visibility?: PortVisibility;
  }): Promise<{
    forward: PortalFullState["forwards"][number];
    launchUrl: string | null;
    displayUrl: string | null;
    reused: boolean;
    state: PortalFullState;
  }> {
    const hostExists = (this.#config.pairedHosts ?? []).some((h) => h.id === input.hostRefId);
    if (!hostExists) {
      throw new PortalCodedError("HOST_UNPAIRED", "Selected remote host is not registered.", false);
    }

    if (!this.#config.forwards) this.#config.forwards = [];
    const defaultPath = normalizeOriginPath(input.path);
    const label = input.name?.trim() || `Port ${input.remotePort}`;
    const visibility = input.visibility ?? "private";
    let cfg = this.#config.forwards.find(
      (f) => f.hostRefId === input.hostRefId && f.remotePort === input.remotePort,
    );
    if (cfg) {
      cfg.defaultPath = defaultPath;
      cfg.name = label;
      cfg.enabled = true;
      cfg.visibility = visibility;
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
        visibility,
        enabled: true,
      };
      this.#config.forwards.push(cfg);
    }
    this.#saveConfig();

    const opened = await this.#clientNode.openForward(cfg);
    if (this.#started) {
      void this.#runPortScan(true);
    }
    const state = this.getState();
    this.#notifyDiscoveryListeners();
    this.#emitNow();
    return {
      forward: opened.state,
      launchUrl: opened.launchUrl,
      displayUrl: opened.displayUrl,
      reused: opened.reused,
      state,
    };
  }

  async updateForward(input: {
    id: string;
    preferredLocalPort?: number;
    visibility?: PortVisibility;
    path?: string;
    name?: string;
  }): Promise<{
    forward: PortalFullState["forwards"][number];
    launchUrl: string | null;
    displayUrl: string | null;
    state: PortalFullState;
  }> {
    const cfg = (this.#config.forwards ?? []).find((f) => f.id === input.id);
    if (!cfg) {
      throw new PortalCodedError("HOST_UNPAIRED", "Forward entry not found.", false);
    }
    if (input.preferredLocalPort !== undefined) cfg.preferredLocalPort = input.preferredLocalPort;
    if (input.visibility !== undefined) cfg.visibility = input.visibility;
    if (input.path !== undefined) cfg.defaultPath = normalizeOriginPath(input.path);
    if (input.name !== undefined && input.name.trim()) cfg.name = input.name.trim();
    cfg.enabled = true;
    this.#saveConfig();

    const updated = await this.#clientNode.updateForward(cfg);
    if (this.#started) {
      void this.#runPortScan(true);
    }
    const state = this.getState();
    this.#notifyDiscoveryListeners();
    this.#emitNow();
    return {
      forward: updated.state,
      launchUrl: updated.launchUrl,
      displayUrl: updated.displayUrl,
      state,
    };
  }

  async setPortAttribute(input: {
    hostKey?: string;
    port: number;
    label?: string | null;
    defaultPath?: string | null;
    autoForward?: boolean;
    ignored?: boolean;
  }): Promise<PortalFullState> {
    const key = input.hostKey?.trim() || "self";
    if (!this.#config.portAttributes) this.#config.portAttributes = [];
    const idx = this.#config.portAttributes.findIndex(
      (r) => r.key === key && r.port === input.port,
    );
    const existing: PortAttributeRule = idx >= 0
      ? { ...this.#config.portAttributes[idx] }
      : { key, port: input.port };

    if (input.label !== undefined) {
      existing.label = input.label?.trim() ? input.label.trim().slice(0, 120) : undefined;
    }
    if (input.defaultPath !== undefined) {
      existing.defaultPath = input.defaultPath ? normalizeOriginPath(input.defaultPath) : undefined;
    }
    if (input.autoForward !== undefined) existing.autoForward = input.autoForward;
    if (input.ignored !== undefined) existing.ignored = input.ignored;

    const isEmpty =
      existing.label === undefined &&
      existing.defaultPath === undefined &&
      existing.autoForward === undefined &&
      existing.ignored === undefined;

    if (idx >= 0) {
      if (isEmpty) this.#config.portAttributes.splice(idx, 1);
      else this.#config.portAttributes[idx] = existing;
    } else if (!isEmpty) {
      this.#config.portAttributes.push(existing);
    }

    this.#saveConfig();
    await this.#runPortScan(true);
    this.#emitNow();
    return this.getState();
  }

  async #maybeAutoForward(
    hostRefId: string,
    remoteHostId: string,
    detectedPorts: DetectedPortService[],
  ): Promise<void> {
    if (remoteHostId === this.#config.hostId) return;
    const settings = this.#getSettings();
    const rules = this.#config.portAttributes ?? [];
    const excludedLocalPorts = this.#getExcludedPorts();
    for (const svc of detectedPorts) {
      if (svc.ignored) continue;
      if (excludedLocalPorts.has(svc.port)) continue;
      const rule =
        rules.find((r) => r.key === remoteHostId && r.port === svc.port) ??
        rules.find((r) => r.key === hostRefId && r.port === svc.port);
      if (rule?.ignored) continue;
      const shouldForward =
        rule?.autoForward === true ||
        svc.autoForward === true ||
        (settings.autoForwardNewPorts && svc.protocol === "http");
      if (!shouldForward) continue;

      const alreadyRunning = (this.#config.forwards ?? []).some(
        (f) => f.hostRefId === hostRefId && f.remotePort === svc.port && f.enabled,
      );
      if (alreadyRunning) continue;
      try {
        const opened = await this.openForward({
          hostRefId,
          remotePort: svc.port,
          path: rule?.defaultPath ?? svc.defaultPath,
          name: rule?.label ?? svc.label,
          visibility: "private",
        });
        if (opened.forward.actualLocalPort) {
          excludedLocalPorts.add(opened.forward.actualLocalPort);
        }
      } catch {
        // Auto-forward is best-effort.
      }
    }
  }

  async stopForward(id: string): Promise<PortalFullState> {
    const cfg = (this.#config.forwards ?? []).find((f) => f.id === id);
    if (cfg) {
      cfg.enabled = false;
      this.#saveConfig();
    }
    await this.#clientNode.stopForward(id);
    if (this.#started) {
      void this.#runPortScan(true);
    }
    this.#notifyDiscoveryListeners();
    this.#emitNow();
    return this.getState();
  }

  async removeForward(id: string): Promise<PortalFullState> {
    await this.#clientNode.stopForward(id);
    this.#config.forwards = (this.#config.forwards ?? []).filter((f) => f.id !== id);
    this.#saveConfig();
    if (this.#started) {
      void this.#runPortScan(true);
    }
    this.#notifyDiscoveryListeners();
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
    this.#config.autoPairingId = undefined;
    this.#config.autoPairingToken = undefined;
    this.#ensureAutoPairingInternal();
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
    autoApprove?: boolean;
  }): AgentPreviewCandidate {
    if (!this.#config.pendingAgentPreviews) this.#config.pendingAgentPreviews = [];
    const existing = this.#config.pendingAgentPreviews.find(
      (p) => p.workspaceId === input.workspaceId && p.port === input.port,
    );
    const status = input.autoApprove === false ? "pending" : "approved";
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
      status,
    };
    if (existing) {
      const idx = this.#config.pendingAgentPreviews.findIndex((p) => p.id === existing.id);
      this.#config.pendingAgentPreviews[idx] = candidate;
    } else {
      this.#config.pendingAgentPreviews.push(candidate);
    }
    if (status === "approved") {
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
    void this.#runPortScan(true);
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
    void this.#runPortScan(true);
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
    void this.#runPortScan(true);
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
    void this.#runPortScan(true);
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

  async openWebPage(port: number, path?: string): Promise<WebPageSnapshot> {
    return await this.#webViewer.openPage(port, path);
  }

  async proxyWebFetch(input: WebProxyFetchInput): Promise<WebProxyFetchOutput> {
    return await this.#webViewer.proxyFetch(input);
  }

  subscribeWebSse(
    port: number,
    path: string,
    push: (event: WebSseEvent) => void,
    signal: AbortSignal,
  ): () => void {
    return this.#webViewer.subscribeSse(port, path, push, signal);
  }

  subscribeWebWs(
    input: { sessionId: string; port: number; path: string; protocols: string[] },
    push: (event: WebWsServerEvent) => void,
    signal: AbortSignal,
  ): () => void {
    return this.#webViewer.subscribeWs(input, push, signal);
  }

  sendWebWs(input: WebWsSendInput): boolean {
    return this.#webViewer.sendWs(input);
  }

  closeWebWs(input: WebWsCloseInput): boolean {
    return this.#webViewer.closeWs(input);
  }

  getSelfInstallBundle(): SelfInstallBundle {
    return loadSelfInstallBundle(PLUGIN_VERSION);
  }

  getForwardAccessTokenForTesting(forwardId: string): string | null {
    return this.#clientNode.getForwardAccessTokenForTesting(forwardId);
  }

  getFaultSummary(code: Parameters<typeof createPortalFault>[0], msg: string) {
    return createPortalFault(code, msg);
  }

  #getExcludedPorts(): Set<number> {
    const excluded = new Set<number>();
    if (this.#remoteNode.directPort) excluded.add(this.#remoteNode.directPort);
    if (this.#localController.port) excluded.add(this.#localController.port);
    for (const port of this.#clientNode.getActiveListenerPorts()) {
      excluded.add(port);
    }
    return excluded;
  }

  #getFilteredDetectedPorts(): DetectedPortService[] {
    const excluded = this.#getExcludedPorts();
    if (excluded.size === 0) return this.#portScanner.lastSnapshot;
    return this.#portScanner.lastSnapshot.filter((svc) => !excluded.has(svc.port));
  }

  async #runPortScan(emitIfChanged: boolean): Promise<DetectedPortService[]> {
    const prev = this.#getFilteredDetectedPorts();
    await this.#portScanner.scanNow(
      this.#getExcludedPorts(),
      this.#config.pendingAgentPreviews ?? [],
      this.#config.portAttributes ?? [],
      this.#config.hostId ?? "self",
    );
    const next = this.#getFilteredDetectedPorts();
    if (this.#started && emitIfChanged && !areDetectedPortsEqual(prev, next)) {
      this.#scheduleEmit();
      this.#notifyDiscoveryListeners();
    }
    return next;
  }

  #getSettings(): PortalHostSettings {
    return (
      this.#config.settings ?? {
        relayEndpoint: this.#defaultRelayEndpoint,
        relayUseTls: this.#defaultRelayUseTls,
        requireLocalAuth: true,
        defaultAutoOpen: true,
        autoForwardNewPorts: false,
        notifyOnNewPort: true,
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

  #ensureAutoPairingInternal(): boolean {
    if (!this.#config.pairings) this.#config.pairings = [];
    if (this.#config.autoPairingId && this.#config.autoPairingToken) {
      const existing = this.#config.pairings.find((p) => p.id === this.#config.autoPairingId);
      if (existing && !existing.revokedAt) {
        return false;
      }
    }
    const pairingId = "pair_paseo_auto";
    const pairingToken = generatePairingToken();
    const record = {
      id: pairingId,
      label: "Paseo Auto-Connect",
      tokenHash: hashPairingToken(pairingToken),
      createdAt: new Date().toISOString(),
      lastSeenAt: null,
      revokedAt: null,
    };
    const idx = this.#config.pairings.findIndex((p) => p.id === pairingId);
    if (idx >= 0) {
      this.#config.pairings[idx] = record;
    } else {
      this.#config.pairings.push(record);
    }
    this.#config.autoPairingId = pairingId;
    this.#config.autoPairingToken = pairingToken;
    return true;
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

  #notifyDiscoveryListeners(): void {
    for (const listener of this.#discoveryListeners) {
      try {
        listener();
      } catch {
        // Ignore listener errors.
      }
    }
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
