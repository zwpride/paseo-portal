import type { PaseoApi } from "@getpaseo/client";
import { PORTAL_AUTO_DISCOVERY_METADATA_KEY } from "../shared/types.js";
import type { PortalService } from "./portal-service.js";

/**
 * Best-effort sync of this host's AutoConnectBundle onto its active Paseo workspace metadata
 * and discovery of configured SSH host targets via `paseo.hosts.list()`.
 * Uses only documented `PaseoApi` methods provided to RPC/subscription/hook handlers.
 */
export class PaseoMetadataSync {
  #lastDigest = "";
  #inFlight = false;
  #lastPaseo: PaseoApi | null = null;

  rememberApi(paseo: PaseoApi | undefined): void {
    if (paseo) this.#lastPaseo = paseo;
  }

  async sync(service: PortalService, paseo?: PaseoApi): Promise<void> {
    const api = paseo ?? this.#lastPaseo;
    if (paseo) this.#lastPaseo = paseo;
    if (!api || this.#inFlight) return;

    this.#inFlight = true;
    try {
      // 1. Collect SSH targets from connected host directory if available.
      try {
        const directory = await api.hosts.list();
        const sshOverrides: Record<string, string | null> = {};
        for (const host of directory.hosts) {
          if (host.serverId && host.targetDescription?.startsWith("ssh://")) {
            sshOverrides[host.serverId] = host.targetDescription;
          }
        }
        if (Object.keys(sshOverrides).length > 0) {
          service.applySshTargetOverrides(sshOverrides);
        }
      } catch {
        // Older daemon or disconnected hosts feature — ignore silently.
      }

      // 2. Publish auto-discovery bundle onto active workspace metadata so peer hosts
      //    can discover this host & its listening ports automatically from `Portal · Mac`.
      const bundle = service.getAutoConnectBundle();
      const digest = JSON.stringify({
        directEndpoints: bundle.directEndpoints,
        relayEndpoint: bundle.relayEndpoint,
        routeId: bundle.routeId,
        detectedPorts: bundle.detectedPorts.map((p) => `${p.port}:${p.label}:${p.defaultPath}:${p.source}`),
      });
      if (digest === this.#lastDigest) return;

      const list = await api.workspaces.list();
      const firstWs = list.entries.find((w) => w.status === "running") ?? list.entries[0];
      if (!firstWs) return;

      await api.workspaces.ref(firstWs.id).setMetadata({
        [PORTAL_AUTO_DISCOVERY_METADATA_KEY]: bundle,
      });
      this.#lastDigest = digest;
    } catch {
      // Hosts without entityMetadata or during shutdown safely ignore sync errors.
    } finally {
      this.#inFlight = false;
    }
  }
}
