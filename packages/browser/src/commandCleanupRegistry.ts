import type { MaybePromise } from '@rstest/core';

type CommandCleanupFn = () => MaybePromise<void>;

export type CommandInvocationHandle = {
  readonly ownerKey: string;
  readonly scopeId: string;
  retired: boolean;
  lateCleanups: CommandCleanupFn[];
};

const throwCollectedErrors = (errors: unknown[]): void => {
  if (errors.length === 1) {
    throw errors[0];
  }
  if (errors.length > 1) {
    throw new AggregateError(
      errors,
      `${errors.length} browser command cleanup callbacks failed.`,
    );
  }
};

const runLifo = async (
  callbacks: readonly CommandCleanupFn[],
  errors: unknown[],
): Promise<void> => {
  for (let index = callbacks.length - 1; index >= 0; index--) {
    try {
      await callbacks[index]!();
    } catch (error) {
      errors.push(error);
    }
  }
};

/**
 * Tracks `ctx.onCleanup()` callbacks per browser execution owner
 * (`session:<id>` in headless, `run:<runId>` in headed) and test/suite/file
 * scope, running callbacks strictly in LIFO order.
 */
export class CommandCleanupRegistry {
  private readonly owners = new Map<string, Map<string, CommandCleanupFn[]>>();
  private readonly activeInvocationsByOwner = new Map<
    string,
    Set<CommandInvocationHandle>
  >();

  beginInvocation(ownerKey: string, scopeId: string): CommandInvocationHandle {
    const handle: CommandInvocationHandle = {
      ownerKey,
      scopeId,
      retired: false,
      lateCleanups: [],
    };
    let active = this.activeInvocationsByOwner.get(ownerKey);
    if (!active) {
      active = new Set();
      this.activeInvocationsByOwner.set(ownerKey, active);
    }
    active.add(handle);
    return handle;
  }

  registerForInvocation(
    invocation: CommandInvocationHandle,
    fn: CommandCleanupFn,
  ): void {
    if (typeof fn !== 'function') {
      throw new TypeError('ctx.onCleanup() expects a function.');
    }
    if (invocation.retired) {
      invocation.lateCleanups.push(fn);
      return;
    }
    this.register(invocation.ownerKey, invocation.scopeId, fn);
  }

  async finishInvocation(invocation: CommandInvocationHandle): Promise<void> {
    const active = this.activeInvocationsByOwner.get(invocation.ownerKey);
    if (active) {
      active.delete(invocation);
      if (active.size === 0) {
        this.activeInvocationsByOwner.delete(invocation.ownerKey);
      }
    }
    if (invocation.lateCleanups.length === 0) {
      return;
    }
    const late = invocation.lateCleanups;
    invocation.lateCleanups = [];
    const errors: unknown[] = [];
    await runLifo(late, errors);
    throwCollectedErrors(errors);
  }

  register(ownerKey: string, scopeId: string, fn: CommandCleanupFn): void {
    if (typeof fn !== 'function') {
      throw new TypeError('ctx.onCleanup() expects a function.');
    }
    let scopes = this.owners.get(ownerKey);
    if (!scopes) {
      scopes = new Map();
      this.owners.set(ownerKey, scopes);
    }
    let stack = scopes.get(scopeId);
    if (!stack) {
      stack = [];
      scopes.set(scopeId, stack);
    }
    stack.push(fn);
  }

  hasOwner(ownerKey: string): boolean {
    const scopes = this.owners.get(ownerKey);
    return scopes !== undefined && scopes.size > 0;
  }

  async drainScopes(
    ownerKey: string,
    scopeIds: readonly string[],
  ): Promise<void> {
    if (scopeIds.length === 0) {
      return;
    }
    const active = this.activeInvocationsByOwner.get(ownerKey);
    if (active) {
      const drainedScopeSet = new Set(scopeIds);
      for (const invocation of active) {
        if (drainedScopeSet.has(invocation.scopeId)) {
          invocation.retired = true;
        }
      }
    }

    const scopes = this.owners.get(ownerKey);
    if (!scopes) {
      return;
    }

    const errors: unknown[] = [];
    for (let index = scopeIds.length - 1; index >= 0; index--) {
      const scopeId = scopeIds[index]!;
      const stack = scopes.get(scopeId);
      if (!stack) {
        continue;
      }
      scopes.delete(scopeId);
      await runLifo(stack, errors);
    }
    if (scopes.size === 0) {
      this.owners.delete(ownerKey);
    }
    throwCollectedErrors(errors);
  }

  async drainOwner(ownerKey: string): Promise<void> {
    const active = this.activeInvocationsByOwner.get(ownerKey);
    if (active) {
      for (const invocation of active) {
        invocation.retired = true;
      }
    }

    const scopes = this.owners.get(ownerKey);
    if (!scopes) {
      return;
    }
    this.owners.delete(ownerKey);

    const stacks = Array.from(scopes.values());
    const errors: unknown[] = [];
    for (let index = stacks.length - 1; index >= 0; index--) {
      await runLifo(stacks[index]!, errors);
    }
    throwCollectedErrors(errors);
  }
}
