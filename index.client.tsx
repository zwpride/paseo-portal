import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { messages } from "./client/messages.js";
import { PortalScreen } from "./client/portal-screen.js";
import { PortalSettingsScreen } from "./client/settings-screen.js";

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
    keywords: ["portal", "port", "forward", "relay", "preview", "dashboard"],
    context: "global",
    onSelect(context) {
      context.openScreen({ screenId: "portal" });
    },
  });

  return () => {
    removeCommand();
    removeSettings();
    removeSidebar();
    removeScreen();
  };
}
