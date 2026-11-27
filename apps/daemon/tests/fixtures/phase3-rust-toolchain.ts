import { deepStrictEqual, ok } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';

const [action, ...args] = process.argv.slice(2);
const wasm = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]);

if (action === 'serve') {
  const port = Number(args[5]);
  ok(port > 0);
  const base = '/' + args[7] + '/';
  ok(args[7]?.startsWith('api/projects/'));
  deepStrictEqual(args, ['--platform', 'web', '--addr', '127.0.0.1', '--port', String(port), '--base-path', args[7]]);
  const app = createServer((req, res) => {
    const pathname = req.url?.split('?')[0];
    if (pathname === base + 'wasm/app_bg.wasm') return res.writeHead(200, { 'Content-Type': 'application/octet-stream' }).end(wasm);
    if (pathname !== base) return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(
      '<!doctype html><html><head><link rel="preload" href="' + base + 'wasm/app_bg.wasm"></head><body>Live Studio</body></html>',
    );
  });
  app.on('upgrade', (req, socket) => {
    if (req.url !== '/_dioxus' || !req.headers['sec-websocket-key']) return socket.destroy();
    const accept = createHash('sha1')
      .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(Buffer.concat([
      Buffer.from('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n'
        + 'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'),
      Buffer.from([0x81, 0x02, 0x68, 0x69]), // A text frame containing "hi".
    ]));
    return;
  });
  app.listen(port, '127.0.0.1');
} else if (action === 'build') {
  const release = args.includes('--release');
  deepStrictEqual(args, ['--platform', 'web', ...(release ? ['--release'] : [])]);
  const artifact = await readFile('src/artifact.rs', 'utf8');
  ok(artifact.includes(release ? 'Phase 3 card release' : 'Phase 3 card'));
  deepStrictEqual(process.env.CARGO_TARGET_DIR, path.join(process.cwd(), 'target'));
  if (artifact.includes('hold-for-shutdown')) {
    console.log('Build waiting for shutdown');
    await new Promise<void>(() => setInterval(() => {}, 60_000));
  }
  const output = path.join('target', 'dx', 'od_dioxus_sandbox', release ? 'release' : 'debug', 'web', 'public');
  await mkdir(path.join(output, 'wasm'), { recursive: true });
  await writeFile(path.join(output, 'index.html'),
    '<!doctype html><head><link rel="preload" href="/wasm/app_bg.wasm"></head><body><script type="module">import("/wasm/app.js");</script></body>');
  await writeFile(path.join(output, 'wasm', 'app_bg.wasm'), wasm);
  await writeFile(path.join(output, 'wasm', 'app.js'), 'export const boot = true;');
} else if (action === 'run') {
  const output = process.env.OD_SNAPSHOT_OUT;
  ok(output);
  deepStrictEqual(args, ['--quiet', '--example', 'demo', '--', '--od-snapshot-out', output]);
  deepStrictEqual(path.dirname(path.dirname(output)), path.join(process.cwd(), '.od', 'previews'));
  await writeFile(output, Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nEVwAAAAASUVORK5CYII=', 'base64',
  ));
} else {
  throw new Error('Unexpected tool invocation: ' + action);
}
