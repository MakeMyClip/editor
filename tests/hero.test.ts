import { afterEach, expect, it, vi } from 'vitest';
import { Cdp } from '../scripts/hero.js';

afterEach(() => vi.unstubAllGlobals());

it('matches DevTools replies by numeric ID and rejects malformed results', async () => {
  let socket: EventTarget;
  class TestSocket extends EventTarget {
    constructor() {
      super();
      socket = this;
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    send = vi.fn();
  }
  vi.stubGlobal('WebSocket', TestSocket);
  const page = await Cdp.connect('ws://localhost');
  const reply = (value: unknown) =>
    socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) }));

  const first = page.send('Page.enable');
  const second = page.send('Page.captureScreenshot');
  reply({ method: 'Page.loadEventFired' });
  reply({ id: '1', result: { unexpected: true } });
  reply({ id: 2, result: null });
  reply({ id: 1, result: {} });
  await expect(first).resolves.toEqual({});
  await expect(second).rejects.toThrow();
});
