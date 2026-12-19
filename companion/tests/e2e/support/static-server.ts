// 测试内 HTTPS 静态源：托管 vite build 产物 target/companion-dist/（应用壳 + sw.js + build-info.json），
// 另在 /__e2e__/ 下托管测试专用的页内驱动包（只由 E2E 注入，从不进入产品构建，也不在 SW 预缓存清单中）。
// - TLS 身份为运行期生成（与网关同一 SPKI），Chromium 以 --ignore-certificate-errors-spki-list 信任，
//   主机名经 --host-resolver-rules 映射到回环；
// - 只服务 GET / HEAD，路径严格限制在根目录内；不设置任何会被 SW 误用的缓存头。

import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { RP_ID } from './paths';
import type { TlsPem } from './tls';

const TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

export interface StaticServer {
  /** https://pwa-preview.example.com:<port>（无尾斜杠）。 */
  readonly origin: string;
  readonly port: number;
  /** 收到过的请求路径（不含查询串），供「非壳请求」与缓存负例核对。 */
  readonly requested: ReadonlySet<string>;
  close(): Promise<void>;
}

function within(root: string, relative: string): string | null {
  const full = resolve(root, `.${sep}${normalize(relative)}`);
  return full === root || full.startsWith(`${root}${sep}`) ? full : null;
}

export async function startStaticServer(pem: TlsPem, roots: { readonly dist: string; readonly harness: string }): Promise<StaticServer> {
  const dist = resolve(roots.dist);
  const harness = resolve(roots.harness);
  if (!existsSync(join(dist, 'index.html')) || !existsSync(join(dist, 'sw.js'))) {
    throw new Error('PWA build output is missing (target/companion-dist)');
  }
  const requested = new Set<string>();
  const server: Server = createServer({ cert: pem.cert, key: pem.key }, (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end();
      return;
    }
    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(req.url ?? '/', 'https://localhost').pathname);
    } catch {
      res.writeHead(400).end();
      return;
    }
    requested.add(pathname);
    const [root, relative] = pathname.startsWith('/__e2e__/')
      ? [harness, pathname.slice('/__e2e__/'.length)]
      : [dist, pathname === '/' ? 'index.html' : pathname.slice(1)];
    const file = relative.includes('\0') ? null : within(root, relative);
    if (!file || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found');
      return;
    }
    res.writeHead(200, {
      'content-type': TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    createReadStream(file).pipe(res);
  });
  await new Promise<void>((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    origin: `https://${RP_ID}:${port}`,
    port,
    requested,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.closeAllConnections();
        server.close(() => resolveClose());
      }),
  };
}
