import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import { onProcessInterrupt } from './interrupt.js';

function setup() {
  const source = new EventEmitter();
  const handler = vi.fn();
  const quit = vi.fn();
  let time = 0;
  const release = onProcessInterrupt(handler, { source, quit, now: () => time });
  return { source, handler, quit, release, wait: (ms: number) => (time += ms) };
}

describe('Ctrl-C during a run', () => {
  it('asks once, and quits when asked again', () => {
    const { source, handler, quit, wait } = setup();
    source.emit('SIGINT');
    wait(2_000);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(quit).not.toHaveBeenCalled();
    source.emit('SIGINT');
    expect(quit).toHaveBeenCalledTimes(1);
  });

  it('takes the copy npm passes on for the same Ctrl-C', () => {
    const { source, handler, quit, wait } = setup();
    source.emit('SIGINT');
    wait(20);
    source.emit('SIGINT');
    expect(handler).toHaveBeenCalledTimes(1);
    expect(quit).not.toHaveBeenCalled();
  });

  it.each(['SIGTERM', 'SIGBREAK'])('treats %s the same way', (name) => {
    const { source, handler } = setup();
    source.emit(name);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('gives interruptions back when the run is over', () => {
    const { source, release } = setup();
    release();
    expect(source.eventNames()).toEqual([]);
  });
});
