import { useRpc, useTranslation, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsSection,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { View } from "react-native";
import * as Rpc from "../shared/rpc.js";
import { messages } from "./messages.js";

export function PortalSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const getState = useRpc(Rpc.getPortalState);
  const updateSettings = useRpc(Rpc.updatePortalSettings);

  const [endpoint, setEndpoint] = useState("relay.paseo.sh:443");
  const [useTls, setUseTls] = useState(true);
  const [requireAuth, setRequireAuth] = useState(true);
  const [autoOpen, setAutoOpen] = useState(true);
  const [autoForwardNewPorts, setAutoForwardNewPorts] = useState(false);
  const [notifyOnNewPort, setNotifyOnNewPort] = useState(true);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    void getState({})
      .then((state) => {
        setEndpoint(state.settings.relayEndpoint);
        setUseTls(state.settings.relayUseTls);
        setRequireAuth(state.settings.requireLocalAuth);
        setAutoOpen(state.settings.defaultAutoOpen);
        setAutoForwardNewPorts(Boolean(state.settings.autoForwardNewPorts));
        setNotifyOnNewPort(state.settings.notifyOnNewPort ?? true);
        setLoaded(true);
      })
      .catch((err) => toast.error(err instanceof Error ? err.message : String(err)));
  }, [getState, toast]);

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <ScrollView contentContainerStyle={{ padding: layout.compact ? 14 : 24, gap: 16 }}>
        <SettingsSection title={t("settings.relaySection")}>
          <SettingsCard>
            <SettingsInput
              key={loaded ? "loaded-ep" : "init-ep"}
              label={t("settings.relayEndpoint")}
              hint={t("settings.relayEndpointHint")}
              initialValue={endpoint}
              onChangeText={setEndpoint}
              placeholder="relay.paseo.sh:443"
            />
            <SettingsSwitch
              label={t("settings.relayTls")}
              value={useTls}
              onValueChange={setUseTls}
            />
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title={t("settings.securitySection")}>
          <SettingsCard>
            <SettingsSwitch
              label={t("settings.requireAuth")}
              hint={t("settings.requireAuthHint")}
              value={requireAuth}
              onValueChange={setRequireAuth}
            />
            <SettingsSwitch
              label={t("settings.autoOpen")}
              hint={t("settings.autoOpenHint")}
              value={autoOpen}
              onValueChange={setAutoOpen}
            />
            <SettingsSwitch
              label={t("settings.autoForwardNewPorts")}
              hint={t("settings.autoForwardNewPortsHint")}
              value={autoForwardNewPorts}
              onValueChange={setAutoForwardNewPorts}
            />
            <SettingsSwitch
              label={t("settings.notifyOnNewPort")}
              hint={t("settings.notifyOnNewPortHint")}
              value={notifyOnNewPort}
              onValueChange={setNotifyOnNewPort}
            />
            <SettingsAction
              label={t("settings.save")}
              actionLabel={t("settings.save")}
              onPress={() => {
                void updateSettings({
                  relayEndpoint: endpoint.trim(),
                  relayUseTls: useTls,
                  requireLocalAuth: requireAuth,
                  defaultAutoOpen: autoOpen,
                  autoForwardNewPorts,
                  notifyOnNewPort,
                })
                  .then(() => toast.show(t("settings.saved"), { variant: "success" }))
                  .catch((err) => toast.error(err instanceof Error ? err.message : String(err)));
              }}
            />
          </SettingsCard>
        </SettingsSection>
      </ScrollView>
    </View>
  );
}
