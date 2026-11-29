import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';

// A small HTTP server on a free local port, standing in for an AI service
// in the provider tests, so a test never reaches a real one and needs no real
// key. It remembers every request it got.

export interface SeenRequest {
  method: string;
  path: string;
  headers: IncomingMessage['headers'];
  // The JSON body, or undefined when there was none.
  body: unknown;
}

export interface FakeServer {
  // Where it listens, e.g. http://127.0.0.1:41233 (no trailing slash).
  url: string;
  seen: SeenRequest[];
  close: () => Promise<void>;
}

export async function startFakeServer(
  handler: (request: SeenRequest, response: ServerResponse) => unknown,
): Promise<FakeServer> {
  const seen: SeenRequest[] = [];
  const sockets = new Set<import('node:net').Socket>();
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString();
      const request: SeenRequest = {
        method: req.method ?? '',
        path: (req.url ?? '').split('?')[0]!,
        headers: req.headers,
        body: text ? (JSON.parse(text) as unknown) : undefined,
      };
      seen.push(request);
      void Promise.resolve(handler(request, res)).catch(() => res.destroy());
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

// Writes one server-sent event: `event: <name>` (when given) and `data: <json>`.
export function sse(
  response: ServerResponse,
  data: unknown,
  event?: string,
): void {
  if (event) response.write(`event: ${event}\n`);
  response.write(
    `data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`,
  );
}

export function startSse(response: ServerResponse): void {
  response.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
  });
}

export function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
