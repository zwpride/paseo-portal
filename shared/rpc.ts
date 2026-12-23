import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import {
  AutoConnectBundleSchema,
  ForwardEntryStateSchema,
  LoopbackHostSchema,
  OptionalLocalPortSchema,
  OriginPathSchema,
  PairedRemoteHostSchema,
  PortalFullStateSchema,
  PortSchema,
  PortVisibilitySchema,
  SelfInstallBundleSchema,
  UpdatePortalSettingsInputSchema,
  WebOpenPageInputSchema,
  WebPageSnapshotSchema,
  WebProxyFetchInputSchema,
  WebProxyFetchOutputSchema,
  WebSseEventSchema,
  WebSseSubscribeInputSchema,
  WebWsCloseInputSchema,
  WebWsSendInputSchema,
  WebWsServerEventSchema,
  WebWsSubscribeInputSchema,
} from "./types.js";

export const getPortalState = defineRpc({
  name: "portal.state.get",
  input: z.object({}),
  output: PortalFullStateSchema,
});

export const subscribePortalState = defineSubscription({
  name: "portal.state.subscribe",
  input: z.object({}),
  event: PortalFullStateSchema,
});

export const updatePortalSettings = defineRpc({
  name: "portal.settings.update",
  input: UpdatePortalSettingsInputSchema,
  output: PortalFullStateSchema,
});

export const addPairedHost = defineRpc({
  name: "portal.hosts.add",
  input: z.object({
    pairingCode: z.string().min(1).max(16_384),
    labelOverride: z.string().min(1).max(120).optional(),
  }),
  output: z.object({
    host: PairedRemoteHostSchema,
    state: PortalFullStateSchema,
  }),
});

export const removePairedHost = defineRpc({
  name: "portal.hosts.remove",
  input: z.object({ hostRefId: z.string().min(1) }),
  output: PortalFullStateSchema,
});

export const reconnectHost = defineRpc({
  name: "portal.hosts.reconnect",
  input: z.object({ hostRefId: z.string().min(1) }),
  output: PortalFullStateSchema,
});

export const refreshPairedHost = defineRpc({
  name: "portal.hosts.refresh",
  input: z.object({ hostRefId: z.string().min(1) }),
  output: PortalFullStateSchema,
});

export const openForward = defineRpc({
  name: "portal.forwards.open",
  input: z.object({
    hostRefId: z.string().min(1),
    remotePort: PortSchema,
    path: OriginPathSchema.default("/"),
    name: z.string().max(120).optional(),
    preferredLocalPort: OptionalLocalPortSchema.default(0),
    visibility: PortVisibilitySchema.default("private"),
  }),
  output: z.object({
    forward: ForwardEntryStateSchema,
    launchUrl: z.string().nullable(),
    displayUrl: z.string().nullable(),
    reused: z.boolean(),
    state: PortalFullStateSchema,
  }),
});

export const updateForward = defineRpc({
  name: "portal.forwards.update",
  input: z.object({
    id: z.string().min(1),
    preferredLocalPort: OptionalLocalPortSchema.optional(),
    visibility: PortVisibilitySchema.optional(),
    path: OriginPathSchema.optional(),
    name: z.string().max(120).optional(),
  }),
  output: z.object({
    forward: ForwardEntryStateSchema,
    launchUrl: z.string().nullable(),
    displayUrl: z.string().nullable(),
    state: PortalFullStateSchema,
  }),
});

export const setPortAttribute = defineRpc({
  name: "portal.ports.set-attribute",
  input: z.object({
    hostKey: z.string().min(1).max(160).default("self"),
    port: PortSchema,
    label: z.string().max(120).nullable().optional(),
    defaultPath: OriginPathSchema.nullable().optional(),
    autoForward: z.boolean().optional(),
    ignored: z.boolean().optional(),
  }),
  output: PortalFullStateSchema,
});

export const stopForward = defineRpc({
  name: "portal.forwards.stop",
  input: z.object({ id: z.string().min(1) }),
  output: PortalFullStateSchema,
});

export const removeForward = defineRpc({
  name: "portal.forwards.remove",
  input: z.object({ id: z.string().min(1) }),
  output: PortalFullStateSchema,
});

export const setRemoteSharingEnabled = defineRpc({
  name: "portal.sharing.set-enabled",
  input: z.object({ enabled: z.boolean() }),
  output: PortalFullStateSchema,
});

export const createPairingOffer = defineRpc({
  name: "portal.sharing.create-pairing",
  input: z.object({
    label: z.string().min(1).max(120).default("Mac Desktop"),
    authorizePorts: z
      .array(
        z.object({
          port: PortSchema,
          label: z.string().min(1).max(120).optional(),
          defaultPath: OriginPathSchema.default("/"),
        }),
      )
      .max(32)
      .optional(),
  }),
  output: z.object({
    pairingId: z.string().min(1),
    pairingCode: z.string().min(1),
    state: PortalFullStateSchema,
  }),
});

export const revokePairing = defineRpc({
  name: "portal.sharing.revoke-pairing",
  input: z.object({ pairingId: z.string().min(1) }),
  output: PortalFullStateSchema,
});

export const rotateRemoteIdentity = defineRpc({
  name: "portal.sharing.rotate-identity",
  input: z.object({}),
  output: PortalFullStateSchema,
});

export const authorizeService = defineRpc({
  name: "portal.sharing.authorize-service",
  input: z.object({
    port: PortSchema,
    targetHost: LoopbackHostSchema.default("127.0.0.1"),
    label: z.string().min(1).max(120).optional(),
    defaultPath: OriginPathSchema.default("/"),
    workspaceId: z.string().min(1).optional(),
  }),
  output: PortalFullStateSchema,
});

export const updateAuthorizedService = defineRpc({
  name: "portal.sharing.update-service",
  input: z.object({
    id: z.string().min(1),
    label: z.string().min(1).max(120).optional(),
    defaultPath: OriginPathSchema.optional(),
    enabled: z.boolean().optional(),
  }),
  output: PortalFullStateSchema,
});

export const revokeAuthorizedService = defineRpc({
  name: "portal.sharing.revoke-service",
  input: z.object({ id: z.string().min(1) }),
  output: PortalFullStateSchema,
});

export const decideAgentPreview = defineRpc({
  name: "portal.sharing.decide-preview",
  input: z.object({
    id: z.string().min(1),
    decision: z.enum(["approve", "reject"]),
  }),
  output: PortalFullStateSchema,
});

export const startStaticPreview = defineRpc({
  name: "portal.sharing.start-static-preview",
  input: z.object({
    rootDir: z.string().min(1).max(1024),
    label: z.string().min(1).max(120).optional(),
    workspaceId: z.string().min(1).optional(),
  }),
  output: z.object({
    port: PortSchema,
    state: PortalFullStateSchema,
  }),
});

export const stopStaticPreview = defineRpc({
  name: "portal.sharing.stop-static-preview",
  input: z.object({ id: z.string().min(1) }),
  output: PortalFullStateSchema,
});

export const getAutoConnectBundle = defineRpc({
  name: "portal.auto.bundle",
  input: z.object({}),
  output: AutoConnectBundleSchema,
});

export const syncRemoteBundle = defineRpc({
  name: "portal.hosts.sync-bundle",
  input: z.object({
    bundle: AutoConnectBundleSchema.optional(),
    bundles: z.array(AutoConnectBundleSchema).max(64).optional(),
    sshTargetOverrides: z.record(z.string(), z.string().nullable()).optional(),
  }),
  output: z.object({
    hosts: z.array(PairedRemoteHostSchema),
    state: PortalFullStateSchema,
  }),
});

export const scanListeningPorts = defineRpc({
  name: "portal.ports.scan",
  input: z.object({}),
  output: PortalFullStateSchema,
});

export const bridgeOpen = defineRpc({
  name: "portal.bridge.open",
  input: z.object({
    sessionId: z.string().min(1).max(128),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const bridgeSend = defineRpc({
  name: "portal.bridge.send",
  input: z.instanceof(Uint8Array),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const bridgeSubscribe = defineSubscription({
  name: "portal.bridge.subscribe",
  input: z.object({
    sessionId: z.string().min(1).max(128),
  }),
  event: z.instanceof(Uint8Array),
});

export const bridgeClose = defineRpc({
  name: "portal.bridge.close",
  input: z.object({
    sessionId: z.string().min(1).max(128),
  }),
  output: z.object({
    ok: z.boolean(),
  }),
});

export const webOpenPage = defineRpc({
  name: "portal.web.open",
  input: WebOpenPageInputSchema,
  output: WebPageSnapshotSchema,
});

export const webProxyFetch = defineRpc({
  name: "portal.web.fetch",
  input: WebProxyFetchInputSchema,
  output: WebProxyFetchOutputSchema,
});

export const webSubscribeSse = defineSubscription({
  name: "portal.web.sse",
  input: WebSseSubscribeInputSchema,
  event: WebSseEventSchema,
});

export const webWsSubscribe = defineSubscription({
  name: "portal.web.ws.subscribe",
  input: WebWsSubscribeInputSchema,
  event: WebWsServerEventSchema,
});

export const webWsSend = defineRpc({
  name: "portal.web.ws.send",
  input: WebWsSendInputSchema,
  output: z.object({
    ok: z.boolean(),
  }),
});

export const webWsClose = defineRpc({
  name: "portal.web.ws.close",
  input: WebWsCloseInputSchema,
  output: z.object({
    ok: z.boolean(),
  }),
});

export const getSelfInstallBundle = defineRpc({
  name: "portal.self.bundle",
  input: z.object({}),
  output: SelfInstallBundleSchema,
});
