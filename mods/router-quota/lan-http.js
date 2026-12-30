import { normalizeApiPath, normalizeBaseUrl } from './config.js';
import { assertSafeApiPath, throwForStatus } from './source.js';

const MAX_HEADER_BYTES = 32 * 1024;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 8000;

function isPrivateOrLoopbackIpLiteral(hostname) {
  if (!hostname) return false;
  const bare = hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
  if (bare === '::1') return true;

  const parts = bare.split('.');
  if (parts.length !== 4) return false;
  const octets = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return false;
    const n = Number.parseInt(part, 10);
    if (n < 0 || n > 255) return false;
    octets.push(n);
  }
  const [a, b] = octets;
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  return false;
}

export function isPrivateLanHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const clean = normalizeBaseUrl(rawUrl);
    const parsed = new URL(clean);
    return parsed.protocol === 'http:' && isPrivateOrLoopbackIpLiteral(parsed.hostname);
  } catch {
    return false;
  }
}

function encodeJsonAscii(value) {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, (c) =>
    `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

function decodeAscii(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

function decodeUtf8(bytes) {
  if (typeof TextDecoder === 'function') {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
  let out = '';
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i++];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
    } else if ((b0 & 0xe0) === 0xc0 && i < bytes.length) {
      const b1 = bytes[i++] & 0x3f;
      out += String.fromCharCode(((b0 & 0x1f) << 6) | b1);
    } else if ((b0 & 0xf0) === 0xe0 && i + 1 < bytes.length) {
      const b1 = bytes[i++] & 0x3f;
      const b2 = bytes[i++] & 0x3f;
      out += String.fromCharCode(((b0 & 0x0f) << 12) | (b1 << 6) | b2);
    } else if ((b0 & 0xf8) === 0xf0 && i + 2 < bytes.length) {
      const b1 = bytes[i++] & 0x3f;
      const b2 = bytes[i++] & 0x3f;
      const b3 = bytes[i++] & 0x3f;
      const cp = (((b0 & 0x07) << 18) | (b1 << 12) | (b2 << 6) | b3) - 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    } else {
      out += '\ufffd';
    }
  }
  return out;
}

function concatBytes(a, b) {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const merged = new Uint8Array(a.length + b.length);
  merged.set(a, 0);
  merged.set(b, a.length);
  return merged;
}

function indexOfCrlfCrlf(bytes) {
  for (let i = 0; i + 3 < bytes.length; i += 1) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) {
      return i;
    }
  }
  return -1;
}

function indexOfCrlf(bytes, start = 0) {
  for (let i = start; i + 1 < bytes.length; i += 1) {
    if (bytes[i] === 13 && bytes[i + 1] === 10) {
      return i;
    }
  }
  return -1;
}

function parseHttpHeaders(headerBytes) {
  const text = decodeAscii(headerBytes);
  const lines = text.split('\r\n');
  const statusLine = lines[0] ?? '';
  const match = /^HTTP\/1\.[01]\s+(\d{3})(?:\s|$)/.exec(statusLine);
  if (!match) {
    throw new Error('Malformed HTTP status line');
  }
  const status = Number.parseInt(match[1], 10);
  const headers = Object.create(null);
  const setCookies = [];

  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (name === 'set-cookie') {
      setCookies.push(value);
    } else if (!Object.prototype.hasOwnProperty.call(headers, name)) {
      headers[name] = value;
    } else {
      headers[name] = `${headers[name]}, ${value}`;
    }
  }

  return { status, headers, setCookies };
}

function extractAuthTokenCookie(setCookies) {
  let found = null;
  for (const header of setCookies) {
    const segments = header.split(';');
    const pair = (segments[0] ?? '').trim();
    const eq = pair.indexOf('=');
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    if (name !== 'auth_token') continue;
    const hasSecureAttr = segments.slice(1).some((attr) => attr.trim().toLowerCase() === 'secure');
    if (hasSecureAttr) {
      continue;
    }
    const value = pair.slice(eq + 1).trim();
    if (!value || /[\r\n\x00-\x1f\x7f;\s]/.test(value)) {
      return null;
    }
    found = value;
  }
  return found;
}

async function readWithDeadline(socket, deadline, sleepFn) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    throw new Error('9Router LAN HTTP request timed out');
  }
  const readPromise = socket.read(65536);
  if (typeof sleepFn !== 'function') {
    const chunk = await readPromise;
    if (Date.now() > deadline) {
      throw new Error('9Router LAN HTTP request timed out');
    }
    return chunk;
  }
  return Promise.race([
    readPromise,
    sleepFn(remaining).then(() => {
      throw new Error('9Router LAN HTTP request timed out');
    }),
  ]);
}

async function sendLanRequest({ connect, host, port, hostHeader, method, path, cookie, body, timeoutMs, sleepFn }) {
  const deadline = Date.now() + timeoutMs;
  const socket = await connect(host, port);
  try {
    const headerLines = [
      `${method} ${path} HTTP/1.1`,
      `Host: ${hostHeader}`,
      'Accept: application/json',
      ...(cookie ? [`Cookie: auth_token=${cookie}`] : []),
      ...(body !== undefined ? ['Content-Type: application/json', `Content-Length: ${body.length}`] : []),
      'Connection: close',
      '',
      '',
    ];
    await socket.write(headerLines.join('\r\n') + (body ?? ''));

    let buf = new Uint8Array(0);
    let headerEnd = -1;
    while ((headerEnd = indexOfCrlfCrlf(buf)) === -1) {
      if (buf.length > MAX_HEADER_BYTES) {
        throw new Error('9Router HTTP response headers exceeded limit');
      }
      const chunk = await readWithDeadline(socket, deadline, sleepFn);
      if (chunk === null) {
        throw new Error('Unexpected EOF before HTTP headers completed');
      }
      buf = concatBytes(buf, chunk);
    }
    if (headerEnd > MAX_HEADER_BYTES) {
      throw new Error('9Router HTTP response headers exceeded limit');
    }

    const { status, headers, setCookies } = parseHttpHeaders(buf.subarray(0, headerEnd));
    let bodyBuf = buf.subarray(headerEnd + 4);
    if (bodyBuf.length > MAX_RESPONSE_BYTES) {
      throw new Error('9Router HTTP response exceeded maximum size');
    }

    const transferEncoding = String(headers['transfer-encoding'] ?? '').toLowerCase();
    let decodedBodyBytes;

    if (transferEncoding.includes('chunked')) {
      const chunks = [];
      let totalDecoded = 0;
      let cursor = 0;

      for (;;) {
        let lineEnd = indexOfCrlf(bodyBuf, cursor);
        while (lineEnd === -1) {
          const more = await readWithDeadline(socket, deadline, sleepFn);
          if (more === null) throw new Error('Unexpected EOF in chunked HTTP response');
          if (bodyBuf.length - cursor + more.length > MAX_RESPONSE_BYTES) {
            throw new Error('9Router HTTP response exceeded maximum size');
          }
          bodyBuf = concatBytes(bodyBuf.subarray(cursor), more);
          cursor = 0;
          lineEnd = indexOfCrlf(bodyBuf, 0);
        }

        const sizeLine = decodeAscii(bodyBuf.subarray(cursor, lineEnd));
        const semi = sizeLine.indexOf(';');
        const hexSize = (semi >= 0 ? sizeLine.slice(0, semi) : sizeLine).trim();
        if (!/^[0-9a-fA-F]+$/.test(hexSize)) {
          throw new Error('Malformed HTTP chunk size');
        }
        const chunkSize = Number.parseInt(hexSize, 16);
        cursor = lineEnd + 2;

        if (chunkSize === 0) break;
        if (totalDecoded + chunkSize > MAX_RESPONSE_BYTES) {
          throw new Error('9Router HTTP response exceeded maximum size');
        }

        while (bodyBuf.length - cursor < chunkSize + 2) {
          const more = await readWithDeadline(socket, deadline, sleepFn);
          if (more === null) throw new Error('Unexpected EOF inside HTTP chunk');
          if (bodyBuf.length - cursor + more.length > MAX_RESPONSE_BYTES) {
            throw new Error('9Router HTTP response exceeded maximum size');
          }
          bodyBuf = concatBytes(bodyBuf.subarray(cursor), more);
          cursor = 0;
        }

        chunks.push(bodyBuf.subarray(cursor, cursor + chunkSize));
        totalDecoded += chunkSize;
        cursor += chunkSize;
        if (bodyBuf[cursor] !== 13 || bodyBuf[cursor + 1] !== 10) {
          throw new Error('Malformed HTTP chunk terminator');
        }
        cursor += 2;
      }

      decodedBodyBytes = new Uint8Array(totalDecoded);
      let offset = 0;
      for (const c of chunks) {
        decodedBodyBytes.set(c, offset);
        offset += c.length;
      }
    } else if (headers['content-length'] !== undefined) {
      const clStr = String(headers['content-length']).trim();
      if (!/^\d+$/.test(clStr)) {
        throw new Error('Invalid HTTP Content-Length header');
      }
      const expectedLen = Number.parseInt(clStr, 10);
      if (expectedLen > MAX_RESPONSE_BYTES) {
        throw new Error('9Router HTTP response exceeded maximum size');
      }
      while (bodyBuf.length < expectedLen) {
        const more = await readWithDeadline(socket, deadline, sleepFn);
        if (more === null) {
          throw new Error('Truncated HTTP response body');
        }
        if (bodyBuf.length + more.length > MAX_RESPONSE_BYTES) {
          throw new Error('9Router HTTP response exceeded maximum size');
        }
        bodyBuf = concatBytes(bodyBuf, more);
      }
      decodedBodyBytes = bodyBuf.subarray(0, expectedLen);
    } else {
      for (;;) {
        const more = await readWithDeadline(socket, deadline, sleepFn);
        if (more === null) break;
        if (bodyBuf.length + more.length > MAX_RESPONSE_BYTES) {
          throw new Error('9Router HTTP response exceeded maximum size');
        }
        bodyBuf = concatBytes(bodyBuf, more);
      }
      decodedBodyBytes = bodyBuf;
    }

    return { status, headers, setCookies, bodyText: decodeUtf8(decodedBodyBytes) };
  } finally {
    try { socket.close(); } catch {}
  }
}

export function lanHttp({ connect, baseUrl, apiPath = '/api', timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (typeof connect !== 'function') {
    throw new Error('net.connect adapter is required for LAN HTTP');
  }
  const cleanBase = normalizeBaseUrl(baseUrl);
  const cleanApiPath = normalizeApiPath(apiPath);
  const parsed = new URL(cleanBase);

  if (parsed.protocol !== 'http:' || !isPrivateOrLoopbackIpLiteral(parsed.hostname)) {
    throw new Error('LAN password login is allowed only for literal private IPv4 or loopback HTTP addresses');
  }

  const host = parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
    ? parsed.hostname.slice(1, -1)
    : parsed.hostname;
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 80;
  const hostHeader = parsed.host;
  const basePrefix = parsed.pathname === '/' ? '' : parsed.pathname;

  let authToken = null;

  return {
    async login(password, opOptions = {}) {
      if (typeof password !== 'string' || password.length === 0) {
        throw new Error('Password is required');
      }
      const loginPath = `${basePrefix}${cleanApiPath}/auth/login`;
      const payload = encodeJsonAscii({ password });
      const res = await sendLanRequest({
        connect,
        host,
        port,
        hostHeader,
        method: 'POST',
        path: loginPath,
        body: payload,
        timeoutMs: opOptions?.timeoutMs ?? timeoutMs,
        sleepFn: opOptions?.sleepFn,
      });

      throwForStatus(res.status);

      let data;
      try {
        data = JSON.parse(res.bodyText);
      } catch {
        throw new Error('Invalid JSON response from 9Router login');
      }
      if (!data || data.success !== true) {
        throw new Error('9Router login did not return success=true');
      }

      const token = extractAuthTokenCookie(res.setCookies);
      if (!token) {
        throw new Error('9Router login response lacked a valid auth_token cookie');
      }
      authToken = token;
      return { ok: true };
    },

    async get(logicalPath, opOptions = {}) {
      assertSafeApiPath(logicalPath);
      const targetPath = `${basePrefix}${cleanApiPath}${logicalPath.slice('/api'.length)}`;
      const res = await sendLanRequest({
        connect,
        host,
        port,
        hostHeader,
        method: 'GET',
        path: targetPath,
        cookie: authToken,
        timeoutMs: opOptions?.timeoutMs ?? timeoutMs,
        sleepFn: opOptions?.sleepFn,
      });

      if (res.status === 401 || res.status === 403) {
        authToken = null;
      }
      throwForStatus(res.status);

      try {
        return JSON.parse(res.bodyText);
      } catch {
        throw new Error('Invalid JSON response from 9Router quota API');
      }
    },

    clearCookie() {
      authToken = null;
    },
  };
}
