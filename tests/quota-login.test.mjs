import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { lanHttp } from '../mods/router-quota/lan-http.js';

function nodeConnect(host, port) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host, port });
    const chunks = [];
    const waiters = [];
    let connected = false;
    let ended = false;
    let err = null;

    const drainOne = (maxBytes) => {
      const head = chunks[0];
      if (head.length <= maxBytes) {
        chunks.shift();
        return new Uint8Array(head.buffer, head.byteOffset, head.byteLength);
      }
      const slice = head.subarray(0, maxBytes);
      chunks[0] = head.subarray(maxBytes);
      return new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength);
    };

    const wake = () => {
      while (waiters.length > 0 && (chunks.length > 0 || ended || err)) {
        const w = waiters.shift();
        if (err) {
          w.reject(err);
        } else if (chunks.length > 0) {
          w.resolve(drainOne(w.maxBytes));
        } else {
          w.resolve(null);
        }
      }
    };

    sock.once('connect', () => {
      connected = true;
      resolve({
        write(data) {
          return new Promise((res, rej) => {
            sock.write(data, 'utf8', (e) => (e ? rej(e) : res()));
          });
        },
        read(maxBytes = 65536) {
          if (chunks.length > 0) return Promise.resolve(drainOne(maxBytes));
          if (err) return Promise.reject(err);
          if (ended) return Promise.resolve(null);
          return new Promise((res, rej) => {
            waiters.push({ resolve: res, reject: rej, maxBytes });
          });
        },
        close() {
          sock.destroy();
        },
      });
    });

    sock.on('data', (chunk) => {
      chunks.push(chunk);
      wake();
    });
    sock.on('end', () => {
      ended = true;
      wake();
    });
    sock.on('error', (e) => {
      err = e;
      wake();
      if (!connected) reject(e);
    });
  });
}

function parseRawHttpRequest(raw) {
  const headEnd = raw.indexOf('\r\n\r\n');
  if (headEnd === -1) return null;
  const head = raw.slice(0, headEnd);
  const lines = head.split('\r\n');
  const [method, path] = lines[0].split(' ');
  const headers = {};
  for (const line of lines.slice(1)) {
    const idx = line.indexOf(':');
    if (idx > 0) {
      headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
    }
  }
  const contentLength = Number.parseInt(headers['content-length'] ?? '0', 10) || 0;
  const rest = raw.slice(headEnd + 4);
  if (Buffer.byteLength(rest, 'utf8') < contentLength) return null;
  return { method, path, headers, body: rest.slice(0, contentLength) };
}

async function withLoopbackServer(handler, fn) {
  const requests = [];
  const server = net.createServer((socket) => {
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const req = parseRawHttpRequest(buffer);
      if (!req) return;
      buffer = '';
      requests.push(req);
      handler(req, socket);
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn({ baseUrl, requests });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('lanHttp allows private LAN / loopback HTTP and rejects public plain HTTP', () => {
  assert.throws(() =>
    lanHttp({
      connect: nodeConnect,
      baseUrl: 'http://example.com',
    }),
  );
  assert.throws(() =>
    lanHttp({
      connect: nodeConnect,
      baseUrl: 'http://8.8.8.8:20128',
    }),
  );
  assert.throws(() =>
    lanHttp({
      connect: nodeConnect,
      baseUrl: 'http://localhost:20128',
    }),
  );
  assert.doesNotThrow(() =>
    lanHttp({
      connect: nodeConnect,
      baseUrl: 'http://192.168.100.10:20128',
    }),
  );
  assert.doesNotThrow(() =>
    lanHttp({
      connect: nodeConnect,
      baseUrl: 'http://10.0.0.5:20128',
    }),
  );
});

test('lanHttp posts password to /api/auth/login, captures auth_token cookie only, and sends it only to allowed GET endpoints', async () => {
  await withLoopbackServer(
    (req, socket) => {
      if (req.method === 'POST' && req.path === '/api/auth/login') {
        const body = JSON.stringify({ success: true });
        socket.end(
          [
            'HTTP/1.1 200 OK',
            'Content-Type: application/json',
            'Set-Cookie: unrelated=ignore_me; Path=/',
            'Set-Cookie: auth_token=tok_fixture_abc123; HttpOnly; Path=/; SameSite=Lax',
            'Set-Cookie: extra_cookie=nope; Path=/',
            `Content-Length: ${Buffer.byteLength(body)}`,
            'Connection: close',
            '',
            body,
          ].join('\r\n'),
        );
        return;
      }
      if (req.method === 'GET' && req.path === '/api/settings') {
        const body = JSON.stringify({ quotaVisibility: { codex: { hidden: ['Weekly'] } } });
        socket.end(
          [
            'HTTP/1.1 200 OK',
            'Content-Type: application/json',
            `Content-Length: ${Buffer.byteLength(body)}`,
            'Connection: close',
            '',
            body,
          ].join('\r\n'),
        );
        return;
      }
      socket.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    },
    async ({ baseUrl, requests }) => {
      const client = lanHttp({ connect: nodeConnect, baseUrl });
      const loginResult = await client.login('test-fixture-password');
      assert.equal(JSON.stringify(loginResult ?? {}).includes('tok_fixture_abc123'), false);

      const settings = await client.get('/api/settings');
      assert.deepEqual(settings, { quotaVisibility: { codex: { hidden: ['Weekly'] } } });

      // Disallowed / unrelated endpoints must reject locally without sending the auth cookie.
      await assert.rejects(() => client.get('/api/chat/completions'));
      await assert.rejects(() => client.get('/api/providers/client?force=1'));
      await assert.rejects(() => client.get('/unrelated'));

      assert.equal(requests.length, 2);
      assert.equal(requests[0].method, 'POST');
      assert.equal(requests[0].path, '/api/auth/login');
      assert.deepEqual(JSON.parse(requests[0].body), { password: 'test-fixture-password' });

      assert.equal(requests[1].method, 'GET');
      assert.equal(requests[1].path, '/api/settings');
      assert.equal(requests[1].headers.cookie, 'auth_token=tok_fixture_abc123');
    },
  );
});

test('lanHttp login requires success=true and valid non-empty auth_token Set-Cookie', async () => {
  await withLoopbackServer(
    (_req, socket) => {
      const body = JSON.stringify({ success: true });
      socket.end(
        [
          'HTTP/1.1 200 OK',
          'Content-Type: application/json',
          'Set-Cookie: other_cookie=123; Path=/',
          `Content-Length: ${Buffer.byteLength(body)}`,
          'Connection: close',
          '',
          body,
        ].join('\r\n'),
      );
    },
    async ({ baseUrl }) => {
      const client = lanHttp({ connect: nodeConnect, baseUrl });
      await assert.rejects(() => client.login('test-fixture-password'));
    },
  );

  await withLoopbackServer(
    (_req, socket) => {
      const body = JSON.stringify({ success: false });
      socket.end(
        [
          'HTTP/1.1 200 OK',
          'Content-Type: application/json',
          'Set-Cookie: auth_token=tok_should_reject; HttpOnly; Path=/',
          `Content-Length: ${Buffer.byteLength(body)}`,
          'Connection: close',
          '',
          body,
        ].join('\r\n'),
      );
    },
    async ({ baseUrl }) => {
      const client = lanHttp({ connect: nodeConnect, baseUrl });
      await assert.rejects(() => client.login('test-fixture-password'));
    },
  );
});

test('lanHttp does not retry on 401/403/429 and rejects redirects without forwarding cookies', async () => {
  for (const status of [401, 403, 429, 302]) {
    await withLoopbackServer(
      (_req, socket) => {
        const body = JSON.stringify({ error: `status ${status}` });
        const lines = [
          `HTTP/1.1 ${status} Error`,
          'Content-Type: application/json',
          ...(status === 302 ? ['Location: http://127.0.0.1:9/steal'] : []),
          `Content-Length: ${Buffer.byteLength(body)}`,
          'Connection: close',
          '',
          body,
        ];
        socket.end(lines.join('\r\n'));
      },
      async ({ baseUrl, requests }) => {
        const client = lanHttp({ connect: nodeConnect, baseUrl });
        await assert.rejects(
          () => client.login('test-fixture-password'),
          (err) => err?.status === status,
        );
        assert.equal(requests.length, 1);

        await assert.rejects(
          () => client.get('/api/settings'),
          (err) => err?.status === status,
        );
        assert.equal(requests.length, 2);
      },
    );
  }
});

test('lanHttp parses split Content-Length and split Transfer-Encoding chunked responses', async () => {
  const payload = {
    connections: [{ id: 'conn-codex-1', provider: 'codex', isActive: true }],
    pagination: { page: 1, pageSize: 100, total: 1, totalPages: 1 },
  };
  const json = JSON.stringify(payload);

  // 1. Split Content-Length response across small writes.
  await withLoopbackServer(
    (_req, socket) => {
      const raw = [
        'HTTP/1.1 200 OK',
        'Content-Type: application/json',
        `Content-Length: ${Buffer.byteLength(json)}`,
        'Connection: close',
        '',
        json,
      ].join('\r\n');
      const mid = Math.floor(raw.length / 2);
      socket.write(raw.slice(0, 18));
      setTimeout(() => socket.write(raw.slice(18, mid)), 5);
      setTimeout(() => socket.end(raw.slice(mid)), 10);
    },
    async ({ baseUrl }) => {
      const client = lanHttp({ connect: nodeConnect, baseUrl });
      const res = await client.get('/api/providers/client?page=1&pageSize=100&accountStatus=active&sort=priority');
      assert.deepEqual(res, payload);
    },
  );

  // 2. Split Transfer-Encoding: chunked response across chunk boundaries.
  await withLoopbackServer(
    (_req, socket) => {
      const part1 = json.slice(0, 29);
      const part2 = json.slice(29);
      const chunk1 = `${Buffer.byteLength(part1).toString(16)}\r\n${part1}\r\n`;
      const chunk2 = `${Buffer.byteLength(part2).toString(16)}\r\n${part2}\r\n0\r\n\r\n`;
      const head = [
        'HTTP/1.1 200 OK',
        'Content-Type: application/json',
        'Transfer-Encoding: chunked',
        'Connection: close',
        '',
        '',
      ].join('\r\n');
      socket.write(head + chunk1.slice(0, 4));
      setTimeout(() => socket.write(chunk1.slice(4) + chunk2.slice(0, 6)), 5);
      setTimeout(() => socket.end(chunk2.slice(6)), 10);
    },
    async ({ baseUrl }) => {
      const client = lanHttp({ connect: nodeConnect, baseUrl });
      const res = await client.get('/api/providers/client?page=1&pageSize=100&accountStatus=active&sort=priority');
      assert.deepEqual(res, payload);
    },
  );
});

test('lanHttp uses per-operation sleepFn, rejects Secure cookies over HTTP, enforces header limit, and handles prototype header names', async () => {
  await withLoopbackServer(
    (req, socket) => {
      if (req.method === 'POST' && req.path === '/api/auth/login') {
        const body = JSON.stringify({ success: true });
        socket.end(
          [
            'HTTP/1.1 200 OK',
            'Content-Type: application/json',
            'Set-Cookie: auth_token=tok_secure_bad; Secure; HttpOnly; Path=/',
            `Content-Length: ${Buffer.byteLength(body)}`,
            'Connection: close',
            '',
            body,
          ].join('\r\n'),
        );
        return;
      }
      if (req.method === 'GET' && req.path === '/api/settings') {
        const body = JSON.stringify({ quotaVisibility: {} });
        socket.end(
          [
            'HTTP/1.1 200 OK',
            'Constructor: ignore',
            'ToString: ignore',
            'Content-Type: application/json',
            `Content-Length: ${Buffer.byteLength(body)}`,
            'Connection: close',
            '',
            body,
          ].join('\r\n'),
        );
      }
    },
    async ({ baseUrl }) => {
      let loginSleepCalls = 0;
      let getSleepCalls = 0;
      const client = lanHttp({ connect: nodeConnect, baseUrl });

      await assert.rejects(() =>
        client.login('test-fixture-password', {
          sleepFn: (ms) => {
            loginSleepCalls += 1;
            return new Promise((resolve) => {
              const t = setTimeout(resolve, ms);
              t.unref?.();
            });
          },
        }),
      );
      assert.ok(loginSleepCalls >= 1);

      const prevLoginCalls = loginSleepCalls;
      const settings = await client.get('/api/settings', {
        sleepFn: (ms) => {
          getSleepCalls += 1;
          return new Promise((resolve) => {
            const t = setTimeout(resolve, ms);
            t.unref?.();
          });
        },
      });
      assert.deepEqual(settings, { quotaVisibility: {} });
      assert.equal(loginSleepCalls, prevLoginCalls);
      assert.ok(getSleepCalls >= 1);
    },
  );

  // Oversized headers arriving in a single chunk must still be rejected.
  await withLoopbackServer(
    (_req, socket) => {
      const bigHeader = `X-Big: ${'a'.repeat(35 * 1024)}`;
      socket.end(`HTTP/1.1 200 OK\r\n${bigHeader}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`);
    },
    async ({ baseUrl }) => {
      const client = lanHttp({ connect: nodeConnect, baseUrl });
      await assert.rejects(() => client.get('/api/settings'));
    },
  );
});
