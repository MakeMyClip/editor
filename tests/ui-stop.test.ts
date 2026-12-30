import { once } from 'node:events';
import { connect } from 'node:net';
import { expect, it } from 'vitest';
import { startUiServer } from '../src/ui/server.js';

it('stops while a page still holds a connection open', async () => {
  const server = await startUiServer({ openBrowser: false });
  const page = connect(server.port, '127.0.0.1');
  page.on('error', () => undefined);
  await once(page, 'connect');
  // A request the page hasn't finished sending keeps the connection busy.
  page.write('GET /api/workspace HTTP/1.1\r\nHost: 127.0.0.1\r\n');
  await new Promise((resolve) => setTimeout(resolve, 50));

  await server.stop();

  if (!page.closed) await once(page, 'close');
  expect(page.destroyed).toBe(true);
}, 5_000);
