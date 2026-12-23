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
import { useCallback, useEffect, useState } from "react";
import { View } from "react-native";
import * as Rpc from "../shared/rpc.js";
import { messages } from "./messages.js";
import { formatErrorMessage } from "./portal-helpers.js";

export function PortalSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const getState = useRpc(Rpc.getPortalState);
  const updateSettings = useRpc(Rpc.updatePortalSettings);

  const [endpoint, setEndpoint] = useState("relay.paseo.sh:443");
  const [endpointError, setEndpointError] = useState<string | null>(null);
  const [useTls, setUseTls] = useState(true);
  const [requireAuth, setRequireAuth] = useState(true);
  const [autoOpen, setAutoOpen] = useState(true);
  const [autoForwardNewPorts, setAutoForwardNewPorts] = useState(false);
  const [notifyOnNewPort, setNotifyOnNewPort] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void getState({})
      .then((state) => {
        if (cancelled) return;
        setEndpoint(state.settings.relayEndpoint);
        setUseTls(state.settings.relayUseTls);
        setRequireAuth(state.settings.requireLocalAuth);
        setAutoOpen(state.settings.defaultAutoOpen);
        setAutoForwardNewPorts(Boolean(state.settings.autoForwardNewPorts));
        setNotifyOnNewPort(state.settings.notifyOnNewPort ?? true);
        setEndpointError(null);
        setLoaded(true);
      })
      .catch((err) => {
        if (cancelled) return;
        toast.error(formatErrorMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, [getState, toast]);

  const handleSave = useCallback(async () => {
    const trimmed = endpoint.trim();
    if (!trimmed) {
      const msg = t("settings.relayEndpointRequired");
      setEndpointError(msg);
      toast.error(msg);
      return;
    }
    setEndpointError(null);
    setSaving(true);
    try {
      const updated = await updateSettings({
        relayEndpoint: trimmed,
        relayUseTls: useTls,
        requireLocalAuth: requireAuth,
        defaultAutoOpen: autoOpen,
        autoForwardNewPorts,
        notifyOnNewPort,
      });
      setEndpoint(updated.settings.relayEndpoint);
      setUseTls(updated.settings.relayUseTls);
      setRequireAuth(updated.settings.requireLocalAuth);
      setAutoOpen(updated.settings.defaultAutoOpen);
      setAutoForwardNewPorts(Boolean(updated.settings.autoForwardNewPorts));
      setNotifyOnNewPort(updated.settings.notifyOnNewPort ?? true);
      toast.show(t("settings.saved"), { variant: "success" });
    } catch (err) {
      toast.error(formatErrorMessage(err));
    } finally {
      setSaving(false);
    }
  }, [
    autoForwardNewPorts,
    autoOpen,
    endpoint,
    notifyOnNewPort,
    requireAuth,
    t,
    toast,
    updateSettings,
    useTls,
  ]);

  return (
    <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }}>
      <ScrollView contentContainerStyle={{ padding: layout.compact ? 14 : 24, gap: 16 }}>
        <SettingsSection title={t("settings.relaySection")}>
          <SettingsCard>
            <SettingsInput
              key={loaded ? "loaded-ep" : "init-ep"}
              label={t("settings.relayEndpoint")}
              hint={t("settings.relayEndpointHint")}
              error={endpointError}
              initialValue={endpoint}
              onChangeText={(text) => {
                setEndpoint(text);
                if (endpointError && text.trim()) {
                  setEndpointError(null);
                }
              }}
              placeholder="relay.paseo.sh:443"
            />
            <SettingsSwitch
              label={t("settings.relayTls")}
              value={useTls}
              onValueChange={setUseTls}
              disabled={!loaded || saving}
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
              disabled={!loaded || saving}
            />
            <SettingsSwitch
              label={t("settings.autoOpen")}
              hint={t("settings.autoOpenHint")}
              value={autoOpen}
              onValueChange={setAutoOpen}
              disabled={!loaded || saving}
            />
            <SettingsSwitch
              label={t("settings.autoForwardNewPorts")}
              hint={t("settings.autoForwardNewPortsHint")}
              value={autoForwardNewPorts}
              onValueChange={setAutoForwardNewPorts}
              disabled={!loaded || saving}
            />
            <SettingsSwitch
              label={t("settings.notifyOnNewPort")}
              hint={t("settings.notifyOnNewPortHint")}
              value={notifyOnNewPort}
              onValueChange={setNotifyOnNewPort}
              disabled={!loaded || saving}
            />
            <SettingsAction
              label={t("settings.save")}
              actionLabel={saving ? t("settings.saving") : t("settings.save")}
              disabled={!loaded || saving}
              onPress={() => void handleSave()}
            />
          </SettingsCard>
        </SettingsSection>
      </ScrollView>
    </View>
  );
}
