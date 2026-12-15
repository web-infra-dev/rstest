import type { Envelope } from '../../../pool/protocol';
import { createDeferred, type Deferred, toError } from '../../../utils/helper';
import { BaseChannel } from './baseChannel';

type ForkProcess = NodeJS.EventEmitter &
  Pick<NodeJS.Process, 'send' | 'connected'>;

type PendingWrite = {
  done?: Deferred;
};

export class ForksChannel extends BaseChannel {
  protected readonly source: ForkProcess;
  private readonly processSend: typeof process.send;
  private readonly pendingWrites = new Set<PendingWrite>();
  onLostWrite?: (error: Error) => void;

  constructor(source: ForkProcess = process) {
    super();
    this.source = source;
    this.processSend = source.send?.bind(source);
  }

  override waitForPendingWrites(): Promise<void> {
    // Only async leak detection waits for writes. Overlapping waits share
    // the promise for each write pending at the time of the call.
    const promises = [...this.pendingWrites].map((write) => {
      write.done ??= createDeferred();
      return write.done.promise;
    });
    return Promise.all(promises).then(() => undefined);
  }

  protected post(envelope: Envelope): void {
    if (!this.processSend) return;

    const pendingWrite: PendingWrite = {};
    this.pendingWrites.add(pendingWrite);
    if (this.pendingWrites.size === 1) {
      this.source.once('disconnect', this.settlePendingWrites);
    }

    const onWriteDone = (error?: Error | null): void => {
      this.settleWrite(pendingWrite);
      if (error && this.source.connected) this.onLostWrite?.(toError(error));
    };
    try {
      this.processSend(envelope, onWriteDone);
    } catch (error) {
      onWriteDone(toError(error));
    }
  }

  private settleWrite(write: PendingWrite): void {
    if (!this.pendingWrites.delete(write)) return;

    write.done?.resolve();
    if (this.pendingWrites.size === 0) {
      this.source.off('disconnect', this.settlePendingWrites);
    }
  }

  private readonly settlePendingWrites = (): void => {
    for (const write of this.pendingWrites) {
      this.settleWrite(write);
    }
  };
}
