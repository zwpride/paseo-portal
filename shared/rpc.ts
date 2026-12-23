import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import {
  ForwardEntryStateSchema,
  LoopbackHostSchema,
  OptionalLocalPortSchema,
  OriginPathSchema,
  PairedRemoteHostSchema,
  PortalFullStateSchema,
  PortSchema,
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
  input: z.object({
    relayEndpoint: z.string().min(1).max(255).optional(),
    relayUseTls: z.boolean().optional(),
    requireLocalAuth: z.boolean().optional(),
    defaultAutoOpen: z.boolean().optional(),
  }),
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
  }),
  output: z.object({
    forward: ForwardEntryStateSchema,
    launchUrl: z.string().nullable(),
    displayUrl: z.string().nullable(),
    reused: z.boolean(),
    state: PortalFullStateSchema,
  }),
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
