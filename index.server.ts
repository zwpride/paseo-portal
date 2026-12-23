import type { PluginServerContext } from "@getpaseo/plugin/server";
import { decodeBridgePacket } from "./shared/bridge-codec.js";
import * as Rpc from "./shared/rpc.js";
import { PORTAL_WORKSPACE_METADATA_KEY } from "./shared/types.js";
import { PortalService } from "./server/portal-service.js";
import { PaseoMetadataSync } from "./server/paseo-sync.js";
import { registerPortalAgentHooks } from "./server/agent-hooks.js";

export default function contribute(server: PluginServerContext) {
  const service = new PortalService();
  const paseoSync = new PaseoMetadataSync();
  const ready = service.start();
  void ready.catch(() => {
    console.error("[portal] failed to initialize Portal service");
  });

  const stopDiscoverySync = service.onDiscoveryChange(() => {
    void paseoSync.sync(service);
  });
  const hookCleanups = registerPortalAgentHooks(server, service);

  server.handle(Rpc.getPortalState, async (_input, { paseo }) => {
    await ready;
    void paseoSync.sync(service, paseo);
    return service.getState();
  });

  server.handle(Rpc.subscribePortalState, async (_input, context) => {
    await ready;
    paseoSync.rememberApi(context.paseo);
    void paseoSync.sync(service, context.paseo);
    const unsubscribe = service.subscribe((snapshot) => {
      if (context.signal.aborted) return;
      void context.push(snapshot).catch(() => undefined);
    });
    return () => {
      unsubscribe();
    };
  });

  server.handle(Rpc.getAutoConnectBundle, async (_input, { paseo }) => {
    await ready;
    void paseoSync.sync(service, paseo);
    return service.getAutoConnectBundle();
  });

  server.handle(Rpc.syncRemoteBundle, async (input, { paseo }) => {
    await ready;
    paseoSync.rememberApi(paseo);
    const bundles = [
      ...(input.bundle ? [input.bundle] : []),
      ...(input.bundles ?? []),
    ];
    const hosts = await service.syncRemoteBundles(bundles, input.sshTargetOverrides);
    return { hosts, state: service.getState() };
  });

  server.handle(Rpc.scanListeningPorts, async (_input, { paseo }) => {
    await ready;
    const state = await service.scanListeningPorts();
    void paseoSync.sync(service, paseo);
    return state;
  });

  server.handle(Rpc.bridgeOpen, async (input) => {
    await ready;
    return { ok: Boolean(input.sessionId) };
  });

  server.handle(Rpc.bridgeSend, async (input) => {
    await ready;
    const decoded = decodeBridgePacket(input);
    if (!decoded) return { ok: false };
    service.handleRpcBridgeData(decoded.sessionId, decoded.payload);
    return { ok: true };
  });

  server.handle(Rpc.bridgeSubscribe, async (input, context) => {
    await ready;
    service.openRpcBridgeSession(input.sessionId, (bytes) => {
      if (context.signal.aborted) return;
      void context.push(bytes).catch(() => undefined);
    });
    return () => {
      service.closeRpcBridgeSession(input.sessionId);
    };
  });

  server.handle(Rpc.bridgeClose, async (input) => {
    await ready;
    service.closeRpcBridgeSession(input.sessionId);
    return { ok: true };
  });

  server.handle(Rpc.updatePortalSettings, async (input) => {
    await ready;
    return service.updateSettings(input);
  });

  server.handle(Rpc.addPairedHost, async (input) => {
    await ready;
    return service.addPairedHost(input.pairingCode, input.labelOverride);
  });

  server.handle(Rpc.removePairedHost, async (input) => {
    await ready;
    return service.removePairedHost(input.hostRefId);
  });

  server.handle(Rpc.reconnectHost, async (input) => {
    await ready;
    return service.reconnectHost(input.hostRefId);
  });

  server.handle(Rpc.refreshPairedHost, async (input) => {
    await ready;
    return service.refreshPairedHost(input.hostRefId);
  });

  server.handle(Rpc.openForward, async (input) => {
    await ready;
    return service.openForward(input);
  });

  server.handle(Rpc.updateForward, async (input) => {
    await ready;
    return service.updateForward(input);
  });

  server.handle(Rpc.setPortAttribute, async (input) => {
    await ready;
    return service.setPortAttribute(input);
  });

  server.handle(Rpc.stopForward, async (input) => {
    await ready;
    return service.stopForward(input.id);
  });

  server.handle(Rpc.removeForward, async (input) => {
    await ready;
    return service.removeForward(input.id);
  });

  server.handle(Rpc.setRemoteSharingEnabled, async (input) => {
    await ready;
    return service.setRemoteSharingEnabled(input.enabled);
  });

  server.handle(Rpc.createPairingOffer, async (input) => {
    await ready;
    return service.createPairingOffer(input);
  });

  server.handle(Rpc.revokePairing, async (input) => {
    await ready;
    return service.revokePairing(input.pairingId);
  });

  server.handle(Rpc.rotateRemoteIdentity, async () => {
    await ready;
    return service.rotateRemoteIdentity();
  });

  server.handle(Rpc.authorizeService, async (input) => {
    await ready;
    return service.authorizeService(input);
  });

  server.handle(Rpc.updateAuthorizedService, async (input) => {
    await ready;
    return service.updateAuthorizedService(input);
  });

  server.handle(Rpc.revokeAuthorizedService, async (input) => {
    await ready;
    return service.revokeAuthorizedService(input.id);
  });

  server.handle(Rpc.decideAgentPreview, async (input, { paseo }) => {
    await ready;
    const result = service.decideAgentPreview(input.id, input.decision);
    if (result.candidate) {
      try {
        const previews = service.getWorkspacePreviewsForMetadata(result.candidate.workspaceId);
        await paseo.workspaces.ref(result.candidate.workspaceId).setMetadata({
          [PORTAL_WORKSPACE_METADATA_KEY]: previews.length > 0 ? previews : null,
        });
      } catch {
        // Ignore on hosts without entityMetadata.
      }
    }
    return result.state;
  });

  server.handle(Rpc.startStaticPreview, async (input) => {
    await ready;
    return service.startStaticPreview(input);
  });

  server.handle(Rpc.stopStaticPreview, async (input) => {
    await ready;
    return service.stopStaticPreview(input.id);
  });

  server.handle(Rpc.webOpenPage, async (input) => {
    await ready;
    return await service.openWebPage(input.port, input.path);
  });

  server.handle(Rpc.webProxyFetch, async (input) => {
    await ready;
    return await service.proxyWebFetch(input);
  });

  server.handle(Rpc.webSubscribeSse, async (input, context) => {
    await ready;
    return service.subscribeWebSse(
      input.port,
      input.path,
      (event) => {
        if (context.signal.aborted) return;
        void context.push(event).catch(() => undefined);
      },
      context.signal,
    );
  });

  server.handle(Rpc.webWsSubscribe, async (input, context) => {
    await ready;
    return service.subscribeWebWs(
      input,
      (event) => {
        if (context.signal.aborted) return;
        void context.push(event).catch(() => undefined);
      },
      context.signal,
    );
  });

  server.handle(Rpc.webWsSend, async (input) => {
    await ready;
    return { ok: service.sendWebWs(input) };
  });

  server.handle(Rpc.webWsClose, async (input) => {
    await ready;
    return { ok: service.closeWebWs(input) };
  });

  server.handle(Rpc.getSelfInstallBundle, async () => {
    await ready;
    return service.getSelfInstallBundle();
  });

  return async () => {
    stopDiscoverySync();
    for (const cleanup of hookCleanups) {
      try {
        cleanup();
      } catch {
        // Ignore hook cleanup failure.
      }
    }
    await service.stop();
  };
}
