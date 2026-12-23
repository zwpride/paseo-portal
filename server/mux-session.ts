import type { SecureChannel } from "@getpaseo/relay/e2ee";
import {
  FrameType,
  INITIAL_STREAM_CREDITS,
  STREAM_CREDIT_REPLENISH_THRESHOLD,
  decodeMuxFrame,
  encodeMuxFrame,
  isControlFrame,
  type FrameTypeValue,
  type MuxFrame,
  type PingPongMeta,
  type WindowUpdateMeta,
} from "./protocol.js";
import type { SafeLogger } from "./redact.js";

export interface QueuedFrame {
  type: FrameTypeValue;
  streamId: number;
  data: ArrayBuffer;
  onSent?: () => void;
}

export interface PortalMuxSessionOptions {
  channel: SecureChannel;
  logger: SafeLogger;
  label: string;
  heartbeatIntervalMs?: number;
  idleTimeoutMs?: number;
  onFrame: (frame: MuxFrame, ackConsumed: (bytes: number) => void) => void;
  onClose: (reason: string) => void;
  onBytes?: (direction: "in" | "out", bytes: number) => void;
}

export class PortalMuxSession {
  readonly #channel: SecureChannel;
  readonly #logger: SafeLogger;
  readonly #label: string;
  readonly #onFrame: PortalMuxSessionOptions["onFrame"];
  readonly #onClose: PortalMuxSessionOptions["onClose"];
  readonly #onBytes?: PortalMuxSessionOptions["onBytes"];
  readonly #heartbeatIntervalMs: number;
  readonly #idleTimeoutMs: number;

  #closed = false;
  #closeNotified = false;
  #controlQueue: QueuedFrame[] = [];
  #dataQueues = new Map<number, QueuedFrame[]>();
  #dataOrder: number[] = [];
  #dataOrderSet = new Set<number>();
  #draining = false;

  #sendCredits = new Map<number, number>();
  #creditWaiters = new Map<number, Set<() => void>>();
  #closedStreams = new Set<number>();
  #unackedConsumed = new Map<number, number>();

  #lastInboundAt = Date.now();
  #heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: PortalMuxSessionOptions) {
    this.#channel = options.channel;
    this.#logger = options.logger;
    this.#label = options.label;
    this.#onFrame = options.onFrame;
    this.#onClose = options.onClose;
    this.#onBytes = options.onBytes;
    this.#heartbeatIntervalMs = options.heartbeatIntervalMs ?? 20_000;
    this.#idleTimeoutMs = options.idleTimeoutMs ?? 55_000;

    this.#channel.onClose(() => {
      this.#handleClose("channel closed");
    });

    if (this.#heartbeatIntervalMs > 0) {
      this.#heartbeatTimer = setInterval(() => {
        if (this.#closed) return;
        const idleMs = Date.now() - this.#lastInboundAt;
        if (idleMs > this.#idleTimeoutMs) {
          this.#logger.warn(`${this.#label}: heartbeat timeout (${idleMs}ms)`);
          this.close(1001, "heartbeat timeout");
          return;
        }
        if (this.#channel.isOpen()) {
          const meta: PingPongMeta = { ts: Date.now() };
          this.sendControl(FrameType.PING, 0, { meta });
        }
      }, this.#heartbeatIntervalMs);
      this.#heartbeatTimer.unref?.();
    }
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  get isOpen(): boolean {
    return !this.#closed && this.#channel.isOpen();
  }

  markInboundAlive(): void {
    this.#lastInboundAt = Date.now();
  }

  handleRawMessage(data: string | ArrayBuffer): void {
    if (this.#closed) return;
    this.#lastInboundAt = Date.now();
    if (typeof data === "string") {
      this.#logger.warn(`${this.#label}: unexpected text frame on mux session`);
      this.close(1003, "expected binary mux frame");
      return;
    }
    this.#onBytes?.("in", data.byteLength);

    let frame: MuxFrame;
    try {
      frame = decodeMuxFrame(data);
    } catch (err) {
      this.#logger.error(`${this.#label}: invalid mux frame`, err);
      this.close(1002, "invalid mux frame");
      return;
    }

    if (frame.type === FrameType.PING) {
      const meta = (frame.meta as PingPongMeta | null) ?? { ts: Date.now() };
      this.sendControl(FrameType.PONG, 0, { meta });
      return;
    }
    if (frame.type === FrameType.PONG) {
      return;
    }
    if (frame.type === FrameType.STREAM_WINDOW_UPDATE) {
      const meta = frame.meta as WindowUpdateMeta | null;
      if (meta && Number.isInteger(meta.delta) && meta.delta > 0) {
        this.#addSendCredits(frame.streamId, meta.delta);
      }
      return;
    }
    if (frame.type === FrameType.STREAM_RESET) {
      this.releaseStream(frame.streamId, { dropQueued: true });
    }

    const ackConsumed = (bytes: number) => {
      if (this.#closed || bytes <= 0 || frame.streamId === 0) return;
      const total = (this.#unackedConsumed.get(frame.streamId) ?? 0) + bytes;
      if (total >= STREAM_CREDIT_REPLENISH_THRESHOLD) {
        this.#unackedConsumed.set(frame.streamId, 0);
        this.sendControl(FrameType.STREAM_WINDOW_UPDATE, frame.streamId, {
          meta: { delta: total } satisfies WindowUpdateMeta,
        });
      } else {
        this.#unackedConsumed.set(frame.streamId, total);
      }
    };

    try {
      this.#onFrame(frame, ackConsumed);
    } catch (err) {
      this.#logger.error(`${this.#label}: frame handler error`, err);
    }
  }

  sendControl(
    type: FrameTypeValue,
    streamId: number,
    options: { flags?: number; meta?: unknown; payload?: Uint8Array } = {},
  ): boolean {
    if (this.#closed) return false;
    const data = encodeMuxFrame(type, streamId, options);
    const queued: QueuedFrame = { type, streamId, data };
    if (isControlFrame(type)) {
      this.#controlQueue.push(queued);
    } else {
      this.#enqueueData(queued);
    }
    this.#scheduleDrain();
    return true;
  }

  initStream(streamId: number): void {
    this.#closedStreams.delete(streamId);
    if (!this.#sendCredits.has(streamId)) {
      this.#sendCredits.set(streamId, INITIAL_STREAM_CREDITS);
    }
  }

  releaseStream(streamId: number, options: { dropQueued?: boolean } = {}): void {
    this.#closedStreams.add(streamId);
    this.#sendCredits.delete(streamId);
    this.#unackedConsumed.delete(streamId);
    if (options.dropQueued) {
      this.#dataQueues.delete(streamId);
      this.#dataOrderSet.delete(streamId);
    }
    const waiters = this.#creditWaiters.get(streamId);
    if (waiters) {
      this.#creditWaiters.delete(streamId);
      for (const wake of waiters) wake();
    }
    if (this.#closedStreams.size > 4096) {
      const oldest = this.#closedStreams.values().next().value;
      if (oldest !== undefined) this.#closedStreams.delete(oldest);
    }
  }

  async sendDataWithCredits(
    streamId: number,
    type: FrameTypeValue,
    payload: Uint8Array,
    options: { flags?: number; meta?: unknown } = {},
  ): Promise<boolean> {
    if (this.#closed || this.#closedStreams.has(streamId)) return false;
    if (!this.#sendCredits.has(streamId)) {
      this.#sendCredits.set(streamId, INITIAL_STREAM_CREDITS);
    }

    const needed = payload.byteLength;
    while (!this.#closed && !this.#closedStreams.has(streamId)) {
      const available = this.#sendCredits.get(streamId) ?? 0;
      if (available >= needed || available > 0) {
        this.#sendCredits.set(streamId, available - needed);
        break;
      }
      await new Promise<void>((resolve) => {
        let set = this.#creditWaiters.get(streamId);
        if (!set) {
          set = new Set();
          this.#creditWaiters.set(streamId, set);
        }
        set.add(resolve);
      });
    }

    if (this.#closed || this.#closedStreams.has(streamId)) return false;
    const data = encodeMuxFrame(type, streamId, {
      flags: options.flags,
      meta: options.meta,
      payload,
    });
    this.#enqueueData({ type, streamId, data });
    this.#scheduleDrain();
    return true;
  }

  flushAck(streamId: number): void {
    const remaining = this.#unackedConsumed.get(streamId) ?? 0;
    if (remaining > 0 && !this.#closed) {
      this.#unackedConsumed.set(streamId, 0);
      this.sendControl(FrameType.STREAM_WINDOW_UPDATE, streamId, {
        meta: { delta: remaining } satisfies WindowUpdateMeta,
      });
    }
  }

  close(code = 1000, reason = "portal closed"): void {
    if (this.#closed) return;
    this.#handleClose(reason);
    try {
      this.#channel.close(code, reason);
    } catch {
      // Ignore already-closed channel.
    }
  }

  #addSendCredits(streamId: number, delta: number): void {
    if (this.#closedStreams.has(streamId)) return;
    const next = (this.#sendCredits.get(streamId) ?? INITIAL_STREAM_CREDITS) + delta;
    this.#sendCredits.set(streamId, next);
    const waiters = this.#creditWaiters.get(streamId);
    if (waiters && next > 0) {
      this.#creditWaiters.delete(streamId);
      for (const wake of waiters) wake();
    }
  }

  #enqueueData(frame: QueuedFrame): void {
    let queue = this.#dataQueues.get(frame.streamId);
    if (!queue) {
      queue = [];
      this.#dataQueues.set(frame.streamId, queue);
    }
    queue.push(frame);
    if (!this.#dataOrderSet.has(frame.streamId)) {
      this.#dataOrderSet.add(frame.streamId);
      this.#dataOrder.push(frame.streamId);
    }
  }

  #dequeueNext(): QueuedFrame | undefined {
    const ctrl = this.#controlQueue.shift();
    if (ctrl) return ctrl;

    while (this.#dataOrder.length > 0) {
      const streamId = this.#dataOrder.shift()!;
      const queue = this.#dataQueues.get(streamId);
      if (!queue || queue.length === 0) {
        this.#dataQueues.delete(streamId);
        this.#dataOrderSet.delete(streamId);
        continue;
      }
      const frame = queue.shift()!;
      if (queue.length > 0) {
        this.#dataOrder.push(streamId);
      } else {
        this.#dataQueues.delete(streamId);
        this.#dataOrderSet.delete(streamId);
      }
      return frame;
    }
    return undefined;
  }

  #scheduleDrain(): void {
    if (this.#draining || this.#closed) return;
    this.#draining = true;
    void this.#drainLoop();
  }

  async #drainLoop(): Promise<void> {
    try {
      while (!this.#closed && this.#channel.isOpen()) {
        const next = this.#dequeueNext();
        if (!next) break;
        this.#onBytes?.("out", next.data.byteLength);
        await this.#channel.send(next.data);
        next.onSent?.();
      }
    } catch (err) {
      if (!this.#closed) {
        this.#logger.debug(`${this.#label}: send loop terminated`);
        this.#handleClose("send failed");
      }
    } finally {
      this.#draining = false;
      if (!this.#closed && this.#channel.isOpen() && (this.#controlQueue.length > 0 || this.#dataOrder.length > 0)) {
        this.#scheduleDrain();
      }
    }
  }

  #handleClose(reason: string): void {
    if (this.#closeNotified) return;
    this.#closed = true;
    this.#closeNotified = true;
    if (this.#heartbeatTimer) {
      clearInterval(this.#heartbeatTimer);
      this.#heartbeatTimer = null;
    }
    this.#controlQueue = [];
    this.#dataQueues.clear();
    this.#dataOrder = [];
    this.#dataOrderSet.clear();
    this.#sendCredits.clear();
    this.#closedStreams.clear();
    this.#unackedConsumed.clear();
    for (const waiters of this.#creditWaiters.values()) {
      for (const wake of waiters) wake();
    }
    this.#creditWaiters.clear();
    this.#onClose(reason);
  }
}
