import { useRpc } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import * as Rpc from "../shared/rpc.js";
import type { DetectedPortService, PortalFullState } from "../shared/types.js";

interface SharedBucket {
  state: PortalFullState | null;
  listeners: Set<(state: PortalFullState | null) => void>;
  timer: ReturnType<typeof setInterval> | null;
  fetcher: (() => Promise<PortalFullState>) | null;
  inFlight: boolean;
}

const buckets = new Map<string, SharedBucket>();

function getBucket(hostId: string): SharedBucket {
  let bucket = buckets.get(hostId);
  if (!bucket) {
    bucket = {
      state: null,
      listeners: new Set(),
      timer: null,
      fetcher: null,
      inFlight: false,
    };
    buckets.set(hostId, bucket);
  }
  return bucket;
}

async function pollBucket(bucket: SharedBucket): Promise<void> {
  if (!bucket.fetcher || bucket.inFlight) return;
  bucket.inFlight = true;
  try {
    const next = await bucket.fetcher();
    bucket.state = next;
    for (const listener of bucket.listeners) {
      listener(next);
    }
  } catch {
    // Keep last known state on transient failures.
  } finally {
    bucket.inFlight = false;
  }
}

export function useSharedPortalState(hostId: string): PortalFullState | null {
  const getState = useRpc(Rpc.getPortalState);
  const [state, setState] = useState<PortalFullState | null>(() => getBucket(hostId).state);

  useEffect(() => {
    const bucket = getBucket(hostId);
    bucket.fetcher = () => getState({});
    bucket.listeners.add(setState);
    if (bucket.state) setState(bucket.state);
    void pollBucket(bucket);

    if (!bucket.timer) {
      bucket.timer = setInterval(() => {
        void pollBucket(bucket);
      }, 4_000);
    }

    return () => {
      bucket.listeners.delete(setState);
      if (bucket.listeners.size === 0 && bucket.timer) {
        clearInterval(bucket.timer);
        bucket.timer = null;
        bucket.fetcher = null;
      }
    };
  }, [getState, hostId]);

  return state;
}

export function matchesWorkspaceDir(
  service: DetectedPortService,
  workspaceDir: string | null | undefined,
): boolean {
  if (!workspaceDir) return false;
  const normWs = workspaceDir.replace(/\/+$/, "");
  if (!normWs) return false;
  if (service.cwd) {
    const normCwd = service.cwd.replace(/\/+$/, "");
    if (normCwd === normWs || normCwd.startsWith(`${normWs}/`)) {
      return true;
    }
  }
  return false;
}
