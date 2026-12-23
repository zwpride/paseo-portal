import { useRpc } from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import * as Rpc from "../shared/rpc.js";
import type { DetectedPortService, PortalFullState } from "../shared/types.js";

type StateListener = (state: PortalFullState | null) => void;
type StateFetcher = () => Promise<PortalFullState>;

interface SharedBucket {
  state: PortalFullState | null;
  listeners: Set<StateListener>;
  fetchers: Map<StateListener, StateFetcher>;
  timer: ReturnType<typeof setInterval> | null;
  fetcher: StateFetcher | null;
  inFlight: boolean;
}

const buckets = new Map<string, SharedBucket>();

function getBucket(hostId: string): SharedBucket {
  let bucket = buckets.get(hostId);
  if (!bucket) {
    bucket = {
      state: null,
      listeners: new Set(),
      fetchers: new Map(),
      timer: null,
      fetcher: null,
      inFlight: false,
    };
    buckets.set(hostId, bucket);
  }
  return bucket;
}

async function pollBucket(hostId: string, bucket: SharedBucket): Promise<void> {
  if (!bucket.fetcher || bucket.inFlight) return;
  bucket.inFlight = true;
  try {
    const next = await bucket.fetcher();
    if (buckets.get(hostId) !== bucket) return;
    bucket.state = next;
    for (const listener of bucket.listeners) {
      listener(next);
    }
  } catch {
    // Keep last known state on transient failures.
  } finally {
    if (buckets.get(hostId) === bucket) {
      bucket.inFlight = false;
    }
  }
}

export function clearSharedPortalStateForTesting(): void {
  for (const bucket of buckets.values()) {
    if (bucket.timer) {
      clearInterval(bucket.timer);
      bucket.timer = null;
    }
    bucket.listeners.clear();
    bucket.fetchers.clear();
    bucket.fetcher = null;
    bucket.state = null;
    bucket.inFlight = false;
  }
  buckets.clear();
}

export function useSharedPortalState(hostId: string): PortalFullState | null {
  const getState = useRpc(Rpc.getPortalState);
  const [state, setState] = useState<PortalFullState | null>(
    () => buckets.get(hostId)?.state ?? null,
  );

  useEffect(() => {
    const bucket = getBucket(hostId);
    const nextFetcher: StateFetcher = () => getState({});
    bucket.fetchers.set(setState, nextFetcher);
    bucket.fetcher = nextFetcher;
    bucket.listeners.add(setState);
    setState(bucket.state);
    void pollBucket(hostId, bucket);

    if (!bucket.timer) {
      bucket.timer = setInterval(() => {
        void pollBucket(hostId, bucket);
      }, 4_000);
    }

    return () => {
      bucket.listeners.delete(setState);
      bucket.fetchers.delete(setState);
      if (bucket.listeners.size === 0) {
        if (bucket.timer) {
          clearInterval(bucket.timer);
          bucket.timer = null;
        }
        bucket.fetcher = null;
      } else if (bucket.fetcher === nextFetcher) {
        bucket.fetcher = bucket.fetchers.values().next().value ?? null;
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
