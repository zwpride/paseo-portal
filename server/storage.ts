import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomBytes, createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { z } from "zod";
import { defaultLogger } from "./redact.js";
import {
  exportPublicKey,
  exportSecretKey,
  generateKeyPair,
} from "@getpaseo/relay/e2ee";
import {
  deriveRelayRouteId,
  generateRelayRouteSecret,
} from "@getpaseo/relay/route-auth";
import {
  AgentPreviewCandidateSchema,
  AuthorizedServiceSchema,
  OptionalLocalPortSchema,
  OriginPathSchema,
  PortAttributeRuleSchema,
  PortSchema,
  PortVisibilitySchema,
  PortalHostSettingsSchema,
} from "../shared/types.js";

export const RemoteIdentitySchema = z.object({
  routeId: z.string().regex(/^rt-[a-z2-7]{52}$/),
  routeSecret: z.string().min(43),
  publicKeyB64: z.string().min(1),
  secretKeyB64: z.string().min(1),
});
export type RemoteIdentity = z.infer<typeof RemoteIdentitySchema>;

export const PersistedPairingSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1).max(120),
  tokenHash: z.string().min(32),
  createdAt: z.string().min(1),
  lastSeenAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
});
export type PersistedPairing = z.infer<typeof PersistedPairingSchema>;

export const PersistedPairedHostSchema = z.object({
  id: z.string().min(1),
  hostId: z.string().min(1),
  paseoServerId: z.string().nullable().optional(),
  label: z.string().min(1).max(120),
  directEndpoints: z.array(z.string()).optional(),
  sshTarget: z.string().nullable().optional(),
  relayEndpoint: z.string().min(1),
  relayUseTls: z.boolean(),
  routeId: z.string().regex(/^rt-[a-z2-7]{52}$/),
  publicKeyB64: z.string().min(1),
  pairingId: z.string().min(1),
  pairingToken: z.string().min(20),
  lastConnectedAt: z.string().nullable(),
});
export type PersistedPairedHost = z.infer<typeof PersistedPairedHostSchema>;

export const PersistedForwardSchema = z.object({
  id: z.string().min(1),
  hostRefId: z.string().min(1),
  name: z.string().min(1).max(120),
  remotePort: PortSchema,
  defaultPath: OriginPathSchema.default("/"),
  preferredLocalPort: OptionalLocalPortSchema.default(0),
  visibility: PortVisibilitySchema.default("private"),
  enabled: z.boolean(),
});
export type PersistedForward = z.infer<typeof PersistedForwardSchema>;

export const PersistedStaticPreviewSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1).max(120),
  rootDir: z.string().min(1),
  workspaceId: z.string().optional(),
  createdAt: z.string().min(1),
});
export type PersistedStaticPreview = z.infer<typeof PersistedStaticPreviewSchema>;

export const PersistedPortalConfigSchema = z.object({
  version: z.literal(1).default(1),
  hostId: z.string().min(1).optional(),
  settings: PortalHostSettingsSchema.optional(),
  sharingEnabled: z.boolean().optional(),
  zeroConfigMigrated: z.boolean().optional(),
  identity: RemoteIdentitySchema.optional(),
  autoPairingId: z.string().min(1).optional(),
  autoPairingToken: z.string().min(20).optional(),
  pairings: z.array(PersistedPairingSchema).optional(),
  authorizedServices: z.array(AuthorizedServiceSchema).optional(),
  pendingAgentPreviews: z.array(AgentPreviewCandidateSchema).optional(),
  staticPreviews: z.array(PersistedStaticPreviewSchema).optional(),
  pairedHosts: z.array(PersistedPairedHostSchema).optional(),
  forwards: z.array(PersistedForwardSchema).optional(),
  portAttributes: z.array(PortAttributeRuleSchema).optional(),
});
export type PersistedPortalConfig = z.infer<typeof PersistedPortalConfigSchema>;

export function hashPairingToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function generatePairingToken(): string {
  return `ptok_${randomBytes(32).toString("base64url")}`;
}

export function createRemoteIdentity(): RemoteIdentity {
  const keyPair = generateKeyPair();
  const routeSecret = generateRelayRouteSecret();
  const routeId = deriveRelayRouteId(routeSecret);
  return {
    routeId,
    routeSecret,
    publicKeyB64: exportPublicKey(keyPair.publicKey),
    secretKeyB64: exportSecretKey(keyPair.secretKey),
  };
}

export interface PortalStorage {
  load(): PersistedPortalConfig;
  save(config: PersistedPortalConfig): void;
}

export function defaultPortalStoragePath(): string {
  const paseoHome = process.env.PASEO_HOME || join(homedir(), ".paseo");
  return join(paseoHome, "portal", "config.json");
}

let tmpSaveSeq = 0;

export class FilePortalStorage implements PortalStorage {
  constructor(readonly filePath = defaultPortalStoragePath()) {}

  load(): PersistedPortalConfig {
    if (!existsSync(this.filePath)) {
      return { version: 1 };
    }
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = PersistedPortalConfigSchema.parse(JSON.parse(raw));
      try {
        chmodSync(this.filePath, 0o600);
      } catch {
        // Ignore on filesystems that do not support POSIX chmod.
      }
      return parsed;
    } catch {
      // Never include Zod issues or raw config content in logs (may contain secrets).
      defaultLogger.warn(
        "Failed to parse portal config file; falling back to safe default config.",
      );
      return { version: 1 };
    }
  }

  save(config: PersistedPortalConfig): void {
    const validated = PersistedPortalConfigSchema.safeParse(config);
    if (!validated.success) {
      throw new Error("Invalid portal configuration");
    }
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Ignore on filesystems that do not support POSIX chmod.
    }
    let tmp = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    let fd: number;
    try {
      fd = openSync(tmp, "wx", 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      tmp = `${this.filePath}.tmp.${process.pid}.${Date.now()}.${++tmpSaveSeq}`;
      fd = openSync(tmp, "wx", 0o600);
    }
    let renamed = false;
    try {
      try {
        writeFileSync(fd, `${JSON.stringify(validated.data, null, 2)}\n`, "utf8");
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      try {
        chmodSync(tmp, 0o600);
      } catch {
        // Ignore on filesystems that do not support POSIX chmod.
      }
      renameSync(tmp, this.filePath);
      renamed = true;
    } finally {
      if (!renamed) {
        try {
          unlinkSync(tmp);
        } catch {
          // Ignore cleanup errors.
        }
      }
    }
  }
}

export class MemoryPortalStorage implements PortalStorage {
  #config: PersistedPortalConfig;

  constructor(initial: PersistedPortalConfig = { version: 1 }) {
    this.#config = structuredClone(initial);
  }

  load(): PersistedPortalConfig {
    return structuredClone(this.#config);
  }

  save(config: PersistedPortalConfig): void {
    this.#config = structuredClone(PersistedPortalConfigSchema.parse(config));
  }
}
