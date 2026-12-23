import { z } from "zod";
import {
  defineAgentTool,
  type PluginArchiveWarning,
  type PluginServerContext,
} from "@getpaseo/plugin/server";
import {
  OriginPathSchema,
  PORTAL_WORKSPACE_METADATA_KEY,
  PortSchema,
} from "../shared/types.js";
import type { PortalService } from "./portal-service.js";

export function registerPortalAgentHooks(
  server: PluginServerContext,
  service: PortalService,
): Array<() => void> {
  const registerPreviewTool = defineAgentTool({
    name: "portal_register_preview",
    title: "Register Portal Web Preview",
    description:
      "Register a loopback-only web service (127.0.0.1:<port>) in this workspace so the user can approve and open it locally through Paseo Portal over encrypted Paseo Relay. Does not expose the port until the user approves it.",
    input: z.object({
      port: PortSchema.describe("Loopback port the web server is listening on (1-65535)."),
      path: OriginPathSchema.default("/").describe("Relative origin-form path, e.g. '/report/'."),
      title: z.string().min(1).max(120).describe("Short display title for the dashboard or preview."),
      description: z.string().max(400).optional().describe("Optional brief description."),
    }),
    async execute(input, { agent, paseo, notifications }) {
      const workspaceId = agent.workspaceId ?? `cwd:${agent.cwd}`;
      const candidate = service.registerAgentPreview({
        workspaceId,
        workspaceCwd: agent.cwd,
        agentId: agent.id,
        port: input.port,
        path: input.path,
        title: input.title,
        description: input.description,
      });

      // Best-effort sync non-secret preview descriptor onto workspace metadata.
      if (agent.workspaceId) {
        try {
          const previews = service.getWorkspacePreviewsForMetadata(agent.workspaceId);
          await paseo.workspaces.ref(agent.workspaceId).setMetadata({
            [PORTAL_WORKSPACE_METADATA_KEY]: previews,
          });
        } catch {
          // Older daemons without entityMetadata still keep the preview inside Portal state.
        }
      }

      try {
        await notifications.send({
          title: `Portal 预览待确认: ${candidate.title}`,
          body: `端口 ${candidate.port} 路径 ${candidate.path}（请在 Portal 中确认授权后打开）`,
        });
      } catch {
        // Ignore notification errors in headless contexts.
      }

      return {
        text: `Registered pending preview "${candidate.title}" on 127.0.0.1:${candidate.port}${candidate.path}. Waiting for user approval in Paseo Portal.`,
        structuredContent: candidate,
      };
    },
  });

  const unregisterPreviewTool = defineAgentTool({
    name: "portal_unregister_preview",
    title: "Unregister Portal Web Preview",
    description:
      "Remove a previously registered web preview and revoke its agent-scoped authorization in Paseo Portal.",
    input: z.object({
      port: PortSchema.describe("Loopback port to unregister."),
    }),
    async execute(input, { agent, paseo }) {
      const workspaceId = agent.workspaceId ?? `cwd:${agent.cwd}`;
      const removed = service.unregisterAgentPreview(workspaceId, input.port);
      if (agent.workspaceId) {
        try {
          const previews = service.getWorkspacePreviewsForMetadata(agent.workspaceId);
          await paseo.workspaces.ref(agent.workspaceId).setMetadata({
            [PORTAL_WORKSPACE_METADATA_KEY]: previews.length > 0 ? previews : null,
          });
        } catch {
          // Ignore if host lacks metadata API.
        }
      }
      return {
        text: removed
          ? `Unregistered Portal preview on port ${input.port}.`
          : `No Portal preview found on port ${input.port} for this workspace.`,
        structuredContent: { removed, port: input.port },
      };
    },
  });

  const cleanups: Array<() => void> = [];

  cleanups.push(
    server.addHook("agent.open.before", async ({ request }) => {
      if (request.purpose === "history") return;
      return {
        ...request,
        tools: [...request.tools, registerPreviewTool, unregisterPreviewTool],
      };
    }),
  );

  cleanups.push(
    server.addHook("workspace.archive.before", async ({ workspace }) => {
      const active = service.getWorkspaceActiveResources(workspace.id);
      if (active.services.length === 0 && active.staticPreviews.length === 0) {
        return undefined;
      }
      const warnings: PluginArchiveWarning[] = [];
      if (active.services.length > 0) {
        const ports = active.services.map((s) => `${s.label} (:${s.port})`).join(", ");
        warnings.push({
          code: "portal.active_preview",
          message: `Portal 仍有已授权预览服务: ${ports}。归档工作区将撤销授权并清理静态预览。`,
        });
      }
      if (active.staticPreviews.length > 0) {
        warnings.push({
          code: "portal.static_preview",
          message: `Portal 正在运行 ${active.staticPreviews.length} 个静态目录预览服务，归档后将自动停止。`,
        });
      }
      return { warnings };
    }),
  );

  cleanups.push(
    server.addHook("workspace.archive.after", async ({ workspace }) => {
      await service.cleanupWorkspace(workspace.id);
    }),
  );

  return cleanups;
}
