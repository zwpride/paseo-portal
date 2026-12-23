import type { PluginServerContext } from "@getpaseo/plugin/server";
import * as Rpc from "./shared/rpc.js";
import { PORTAL_WORKSPACE_METADATA_KEY } from "./shared/types.js";
import { PortalService } from "./server/portal-service.js";
import { registerPortalAgentHooks } from "./server/agent-hooks.js";

export default function contribute(server: PluginServerContext) {
  const service = new PortalService();
  const ready = service.start();
  void ready.catch(() => {
    console.error("[portal] failed to initialize Portal service");
  });

  const hookCleanups = registerPortalAgentHooks(server, service);

  server.handle(Rpc.getPortalState, async () => {
    await ready;
    return service.getState();
  });

  server.handle(Rpc.subscribePortalState, async (_input, context) => {
    await ready;
    const unsubscribe = service.subscribe((snapshot) => {
      if (context.signal.aborted) return;
      void context.push(snapshot).catch(() => undefined);
    });
    return () => {
      unsubscribe();
    };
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

  return async () => {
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
