import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { z } from "zod";
import { messages } from "./client/messages.js";
import { parsePortsSlashArgs } from "./client/portal-helpers.js";
import { PortalScreen } from "./client/portal-screen.js";
import { PortalSettingsScreen } from "./client/settings-screen.js";
import {
  PortalComposerPill,
  PortalWebWorkspacePanel,
  PortalWorkspaceBadge,
  PortalWorkspacePanel,
} from "./client/workspace-surfaces.js";

const PortsPanelParamsSchema = z.object({
  port: z.number().int().min(1).max(65535).optional(),
  path: z.string().max(2048).optional(),
});

const WebPanelParamsSchema = z.object({
  port: z.number().int().min(1).max(65535),
  path: z.string().max(2048).optional(),
  title: z.string().max(160).optional(),
});

function PortalSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Waypoints"
      active={currentScreen?.screenId === "portal"}
      onPress={() => openScreen({ screenId: "portal" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const removeScreen = client.addScreen({
    id: "portal",
    title: messages.message("nav.title"),
    Component: PortalScreen,
  });
  const removeSidebar = client.addSidebarHeaderItem({
    id: "portal",
    title: messages.message("nav.title"),
    Component: PortalSidebarItem,
  });
  const removeWorkspacePanel = client.addWorkspacePanel({
    id: "ports",
    title: messages.message("nav.panelTitle"),
    icon: "Waypoints",
    locations: ["workspace", "explorer"],
    minWidth: 280,
    params: PortsPanelParamsSchema,
    Component: PortalWorkspacePanel,
  });
  const removeWebPanel = client.addWorkspacePanel({
    id: "portal-web",
    title: messages.message("nav.webPanelTitle"),
    icon: "Globe",
    locations: ["workspace", "explorer"],
    minWidth: 320,
    params: WebPanelParamsSchema,
    Component: PortalWebWorkspacePanel,
  });
  const removeWorkspaceBadge = client.addWorkspaceRowBadgeItem({
    id: "portal-ports-badge",
    title: messages.message("nav.badgeTitle"),
    icon: "Waypoints",
    Component: PortalWorkspaceBadge,
  });
  const removeComposerPill = client.addComposerPillItem({
    id: "portal-ports-pill",
    title: messages.message("nav.pillTitle"),
    Component: PortalComposerPill,
  });
  const removeSlash = client.addSlashCommand({
    name: "ports",
    description: messages.message("nav.slashDescription"),
    argumentHint: "[port] [path]",
    context: "workspace",
    async onSubmit(context) {
      const parsed = parsePortsSlashArgs(context.args);
      if (parsed.port !== undefined) {
        context.workspaceLayout.open(
          {
            panelId: "portal-web",
            params: { port: parsed.port, path: parsed.path ?? "/" },
          },
          { placement: { type: "beside" } },
        );
        return;
      }
      context.workspaceLayout.open(
        { panelId: "ports" },
        { placement: { type: "beside" } },
      );
    },
  });
  const removeSettings = client.addSettingsScreen({
    id: "portal-settings",
    title: messages.message("settings.title"),
    icon: "Waypoints",
    Component: PortalSettingsScreen,
  });
  const removeCommand = client.addCommandCenterItem({
    id: "open-portal",
    title: messages.message("nav.command"),
    icon: "Waypoints",
    keywords: ["portal", "port", "forward", "web", "preview", "dashboard", "ports"],
    context: "global",
    onSelect(context) {
      context.openScreen({ screenId: "portal" });
    },
  });

  return () => {
    removeCommand();
    removeSettings();
    removeSlash();
    removeComposerPill();
    removeWorkspaceBadge();
    removeWebPanel();
    removeWorkspacePanel();
    removeSidebar();
    removeScreen();
  };
}
