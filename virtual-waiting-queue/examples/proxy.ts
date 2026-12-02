import http from 'node:http';

/**
 * A tiny round-robin proxy: request 1 goes to instance A, request 2 to B, request 3 to C, then A again.
 * It does not remember visitors. Any instance can get any request, which is exactly what a real
 * load balancer without sticky sessions does. The waiting room still works because the state is in Redis.
 */
export function startProxy(port: number, targets: number[]): Promise<http.Server> {
  let next = 0;
  const server = http.createServer((req, res) => {
    const target = targets[next++ % targets.length];
    const upstream = http.request(
      { host: '127.0.0.1', port: target, path: req.url, method: req.method, headers: req.headers },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    upstream.on('error', () => {
      res.statusCode = 502;
      res.end('bad gateway');
    });
    req.pipe(upstream);
  });
  return new Promise((resolve) => server.listen(port, () => resolve(server)));
}