/**
 * `pnpm hero [--out docs/hero.png] [--social docs/social-preview.jpg]` rebuilds the
 * README hero card and the social preview from `docs/hero/hero.html` and a capture
 * of the real browser editor. `docs/hero/README.md` says how to set up the demo
 * workspace this reads ($MAKEMYCLIP_WORKSPACE) and what the capture shows.
 *
 * Needs a build (`pnpm build`; it runs the built `clip ui`) and Chrome or Chromium (`$CHROME_PATH` names
 * one). It drives the browser over the DevTools protocol with Node's own
 * WebSocket, so it adds no dependency.
 */
import { spawn } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(fileURLToPath(import.meta.url), '../..');
const CAPTURE_WIDTH = 1000;
const PLAYHEAD_SEC = 1;

const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  'google-chrome',
  'chromium',
];

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

class Cdp {
  private nextId = 0;
  private pending = new Map<number, (value: unknown) => void>();

  private constructor(private socket: WebSocket) {
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data)) as {
        id?: number;
        result?: unknown;
        error?: { message: string };
      };
      if (message.id === undefined) return;
      const done = this.pending.get(message.id);
      this.pending.delete(message.id);
      done?.(message.error ? Promise.reject(new Error(message.error.message)) : message.result);
    });
  }

  static async connect(url: string): Promise<Cdp> {
    const socket = new WebSocket(url);
    await new Promise<void>((ok, fail) => {
      socket.addEventListener('open', () => ok(), { once: true });
      socket.addEventListener('error', () => fail(new Error('DevTools socket failed.')), {
        once: true,
      });
    });
    return new Cdp(socket);
  }

  send<T = Record<string, never>>(method: string, params: object = {}): Promise<T> {
    const id = ++this.nextId;
    return new Promise<T>((ok, fail) => {
      this.pending.set(id, (value) =>
        value instanceof Promise ? value.then(ok, fail) : ok(value as T),
      );
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate<T>(expression: string): Promise<T> {
    const { result, exceptionDetails } = await this.send<{
      result: { value: T };
      exceptionDetails?: { text: string; exception?: { description?: string } };
    }>('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (exceptionDetails) {
      throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    }
    return result.value;
  }

  close(): void {
    this.socket.close();
  }
}

async function launchChrome(profile: string): Promise<{ stop: () => void; port: number }> {
  const candidates = process.env.CHROME_PATH ? [process.env.CHROME_PATH] : CHROME_CANDIDATES;
  for (const bin of candidates) {
    const child = spawn(
      bin,
      [
        '--headless=new',
        '--remote-debugging-port=0',
        `--user-data-dir=${profile}`,
        '--hide-scrollbars',
        'about:blank',
      ],
      { stdio: 'ignore' },
    );
    const failed = new Promise<null>((ok) => child.once('error', () => ok(null)));
    const port = await Promise.race([readDebugPort(profile), failed]);
    if (port) return { stop: () => child.kill(), port };
    child.kill();
  }
  throw new Error('No Chrome found. Install Chrome or Chromium, or set $CHROME_PATH.');
}

async function readDebugPort(profile: string): Promise<number | null> {
  for (let tries = 0; tries < 100; tries++) {
    try {
      const [port] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf-8')).split('\n');
      if (port) return Number(port);
    } catch {
      // Chrome has not written it yet.
    }
    await sleep(100);
  }
  return null;
}

async function openPage(port: number): Promise<Cdp> {
  const response = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' });
  const { webSocketDebuggerUrl } = (await response.json()) as { webSocketDebuggerUrl: string };
  return Cdp.connect(webSocketDebuggerUrl);
}

async function viewport(page: Cdp, width: number, height: number, scale: number): Promise<void> {
  await page.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: scale,
    mobile: false,
  });
}

async function shot(page: Cdp, path: string, format: 'png' | 'jpeg', clip?: Rect): Promise<void> {
  const { data } = await page.send<{ data: string }>('Page.captureScreenshot', {
    format,
    quality: format === 'jpeg' ? 90 : undefined,
    clip: clip && { ...clip, scale: 1 },
  });
  await writeFile(path, Buffer.from(data, 'base64'));
}

async function load(page: Cdp, url: string): Promise<void> {
  await page.send('Page.enable');
  await page.send('Page.navigate', { url });
  await sleep(500);
  await page.evaluate(waitFor(`() => document.readyState === 'complete'`, 'the page to load'));
}

/** Resolves once `check` returns a truthy value in the page; fails with `what` after 30 s. */
const waitFor = (check: string, what: string): string =>
  `new Promise((ok, fail) => { const end = Date.now() + 30000; const t = () => { let v; try { v = (${check})(); } catch (e) { fail(e); return; } if (v) ok(true); else if (Date.now() > end) fail(new Error(${JSON.stringify(`Timed out waiting for ${what}.`)})); else setTimeout(t, 100); }; t(); })`;

const rectOf = (selector: string): string =>
  `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x, y: r.y + scrollY, width: r.width, height: r.height }; })()`;

async function captureEditor(page: Cdp, url: string, dir: string): Promise<void> {
  await viewport(page, CAPTURE_WIDTH, 1200, 2);
  await load(page, url);
  await page.evaluate(
    waitFor(
      `() => document.querySelector('.doc-tl-clip')`,
      'a clip on the timeline (is the demo workspace empty?)',
    ),
  );

  // Click the scrub rail at the playhead time; a range input maps x to its value.
  const rail = await page.evaluate<Rect & { max: number }>(
    `(() => { const el = document.querySelector('.doc-tl-rail'); const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, max: Number(el.max) }; })()`,
  );
  const x = rail.x + (rail.width * PLAYHEAD_SEC) / rail.max;
  const y = rail.y + rail.height / 2;
  await page.evaluate(
    waitFor(
      `() => { window.heroFirstFrame = document.querySelector('.viewer-frame')?.src; return window.heroFirstFrame; }`,
      'the first frame',
    ),
  );
  for (const type of ['mousePressed', 'mouseReleased']) {
    await page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
  }
  // The monitor keeps the previous frame until the next decodes, so wait for the playhead's own.
  await page.evaluate(
    waitFor(
      `() => { const msg = document.querySelector('.viewer-msg'); if (msg && !/Rendering/.test(msg.textContent)) throw new Error(msg.textContent); const img = document.querySelector('.viewer-frame'); return img && img.complete && img.src !== window.heroFirstFrame && img.alt.includes('at ${PLAYHEAD_SEC.toFixed(2)} seconds'); }`,
      `the frame at ${PLAYHEAD_SEC} s`,
    ),
  );
  await page.evaluate(
    waitFor(
      `() => [...document.querySelectorAll('.doc-tl-clip img')].every((img) => img.complete)`,
      'the filmstrip thumbnails',
    ),
  );

  await shot(page, join(dir, 'monitor.png'), 'png', await page.evaluate<Rect>(rectOf('.viewer')));
  await shot(
    page,
    join(dir, 'timeline.png'),
    'png',
    await page.evaluate<Rect>(rectOf('.doc-timeline')),
  );
}

/** Runs the built `clip ui`: the tsx-run server serves the Vite source page, not the bundle. */
async function startUi(): Promise<{ url: string; stop: () => Promise<void> }> {
  const cli = resolve(ROOT, 'dist/cli.js');
  const child = spawn(process.execPath, [cli, 'ui'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const url = await new Promise<string>((ok, fail) => {
    child.once('error', fail);
    child.once('exit', () => fail(new Error('`clip ui` stopped. Run `pnpm build` first.')));
    let seen = '';
    child.stdout.on('data', (chunk: Buffer) => {
      seen += chunk.toString();
      const match = /(http:\/\/\S+)/.exec(seen);
      if (match) ok(match[1]);
    });
  });
  return { url, stop: async () => void child.kill() };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flag = (name: string, fallback: string): string => {
    const at = args.indexOf(name);
    return at >= 0 && args[at + 1] ? resolve(args[at + 1]) : resolve(ROOT, fallback);
  };
  const out = flag('--out', 'docs/hero.png');
  const social = flag('--social', 'docs/social-preview.jpg');

  if (!process.env.MAKEMYCLIP_WORKSPACE) {
    throw new Error('Set MAKEMYCLIP_WORKSPACE to the demo workspace; see docs/hero/README.md.');
  }
  const work = await mkdtemp(join(tmpdir(), 'makemyclip-hero-'));
  let server: Awaited<ReturnType<typeof startUi>> | undefined;
  let chrome: Awaited<ReturnType<typeof launchChrome>> | undefined;
  try {
    server = await startUi();
    chrome = await launchChrome(join(work, 'profile'));
    const page = await openPage(chrome.port);
    await captureEditor(page, server.url, work);

    const card = join(work, 'hero.html');
    await copyFile(resolve(ROOT, 'docs/hero/hero.html'), card);
    await viewport(page, 1600, 800, 1);
    await load(page, pathToFileURL(card).href);
    await shot(page, out, 'png');
    await viewport(page, 1600, 800, 1.6);
    await shot(page, social, 'jpeg');
    page.close();
    process.stdout.write(`Wrote ${out} and ${social}\n`);
  } finally {
    chrome?.stop();
    await server?.stop();
    await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
