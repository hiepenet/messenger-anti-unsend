import { describe, it, expect } from 'vitest';
import { TabActionLock } from '../../src/core/tab-action-lock.js';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('TabActionLock', () => {
  it('executes overlapping calls on the same threadId strictly in FIFO order without overlap', async () => {
    const lock = new TabActionLock();
    const events: string[] = [];
    let activeInThread = 0;
    let maxConcurrentInThread = 0;

    const p1 = lock.runExclusive('g1', async () => {
      activeInThread++;
      maxConcurrentInThread = Math.max(maxConcurrentInThread, activeInThread);
      events.push('start-1');
      await delay(40);
      events.push('end-1');
      activeInThread--;
      return 'r1';
    });

    const p2 = lock.runExclusive('g1', async () => {
      activeInThread++;
      maxConcurrentInThread = Math.max(maxConcurrentInThread, activeInThread);
      events.push('start-2');
      await delay(15);
      events.push('end-2');
      activeInThread--;
      return 'r2';
    });

    const p3 = lock.runExclusive('g1', async () => {
      activeInThread++;
      maxConcurrentInThread = Math.max(maxConcurrentInThread, activeInThread);
      events.push('start-3');
      await delay(5);
      events.push('end-3');
      activeInThread--;
      return 'r3';
    });

    const results = await Promise.all([p1, p2, p3]);
    expect(results).toEqual(['r1', 'r2', 'r3']);
    expect(maxConcurrentInThread).toBe(1);
    expect(events).toEqual(['start-1', 'end-1', 'start-2', 'end-2', 'start-3', 'end-3']);
  });

  it('recovers cleanly if an earlier fn rejects or throws so subsequent calls on the same threadId still run', async () => {
    const lock = new TabActionLock();
    const events: string[] = [];

    const p1 = lock.runExclusive('g1', async () => {
      events.push('start-1');
      await delay(20);
      events.push('fail-1');
      throw new Error('network timeout');
    });

    const p2 = lock.runExclusive('g1', async () => {
      events.push('start-2');
      await delay(10);
      events.push('end-2');
      return 42;
    });

    await expect(p1).rejects.toThrow('network timeout');
    await expect(p2).resolves.toBe(42);
    expect(events).toEqual(['start-1', 'fail-1', 'start-2', 'end-2']);
  });

  it('runs calls on different threadIds concurrently without blocking each other', async () => {
    const lock = new TabActionLock();
    const events: string[] = [];
    let activeGlobal = 0;
    let maxConcurrentGlobal = 0;

    const pG1 = lock.runExclusive('g1', async () => {
      activeGlobal++;
      maxConcurrentGlobal = Math.max(maxConcurrentGlobal, activeGlobal);
      events.push('g1-start');
      await delay(60);
      events.push('g1-end');
      activeGlobal--;
      return 'g1-done';
    });

    const pG2 = lock.runExclusive('g2', async () => {
      activeGlobal++;
      maxConcurrentGlobal = Math.max(maxConcurrentGlobal, activeGlobal);
      events.push('g2-start');
      await delay(15);
      events.push('g2-end');
      activeGlobal--;
      return 'g2-done';
    });

    const [r1, r2] = await Promise.all([pG1, pG2]);
    expect(r1).toBe('g1-done');
    expect(r2).toBe('g2-done');
    expect(maxConcurrentGlobal).toBe(2);
    expect(events.indexOf('g2-end')).toBeLessThan(events.indexOf('g1-end'));
  });
});
