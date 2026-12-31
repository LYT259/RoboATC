/**
 * httpClient — 基于 Node 原生 node:http / node:https 的零依赖局域网直连客户端。
 *
 * 为什么不用全局 fetch/undici：
 *  1. Clash-Neo 等代理工具或环境变量可能劫持 fetch；node:http 默认完全直连不走代理；
 *  2. 支持 `localAddress` 绑定到刚挂载的有线口临时别名 IP（绕过 utun* 路由）；
 *  3. 支持 CookieJar（Cudy LuCI `sysauth` 会话）、multipart 流式固件上传进度与 AbortSignal。
 */
import http from 'node:http';
import https from 'node:https';
import { createReadStream, statSync } from 'node:fs';
import { basename } from 'node:path';
import { randomBytes } from 'node:crypto';
import net from 'node:net';

export interface HttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  location?: string;
}

export interface HttpRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  headers?: Record<string, string>;
  body?: string | Buffer;
  timeoutMs?: number;
  localAddress?: string;
  signal?: AbortSignal;
  cookies?: CookieJar;
  followRedirects?: number;
}

export class CookieJar {
  private readonly store = new Map<string, string>();

  capture(setCookieHeader: string | string[] | undefined): void {
    if (!setCookieHeader) return;
    const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
    for (const raw of list) {
      const first = raw.split(';')[0]?.trim();
      if (!first) continue;
      const eq = first.indexOf('=');
      if (eq <= 0) continue;
      const name = first.slice(0, eq).trim();
      const val = first.slice(eq + 1).trim();
      if (val === '' || val === 'deleted') {
        this.store.delete(name);
      } else {
        this.store.set(name, val);
      }
    }
  }

  header(): string | undefined {
    if (this.store.size === 0) return undefined;
    return [...this.store.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  has(namePrefix: string): boolean {
    for (const k of this.store.keys()) {
      if (k === namePrefix || k.startsWith(namePrefix)) return true;
    }
    return false;
  }

  size(): number {
    return this.store.size;
  }
}

export function httpRequest(urlStr: string, opts: HttpRequestOptions = {}): Promise<HttpResponse> {
  const maxRedirects = opts.followRedirects ?? 0;
  return doRequest(urlStr, opts, maxRedirects);
}

function doRequest(
  urlStr: string,
  opts: HttpRequestOptions,
  redirectsLeft: number,
): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    let parsed: URL;
    try {
      parsed = new URL(urlStr);
    } catch (e) {
      reject(new Error(`无效 URL: ${urlStr} (${e instanceof Error ? e.message : String(e)})`));
      return;
    }

    const isHttps = parsed.protocol === 'https:';
    const mod = isHttps ? https : http;
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    const cookieHeader = opts.cookies?.header();
    if (cookieHeader && !headers['Cookie'] && !headers['cookie']) {
      headers['Cookie'] = cookieHeader;
    }
    const bodyBuf =
      opts.body === undefined
        ? undefined
        : Buffer.isBuffer(opts.body)
          ? opts.body
          : Buffer.from(opts.body, 'utf8');
    if (bodyBuf !== undefined && !headers['Content-Length'] && !headers['content-length']) {
      headers['Content-Length'] = String(bodyBuf.length);
    }

    const reqOpts: http.RequestOptions = {
      method: opts.method ?? 'GET',
      hostname: parsed.hostname,
      port: parsed.port ? Number(parsed.port) : isHttps ? 443 : 80,
      path: `${parsed.pathname}${parsed.search}`,
      headers,
      timeout: opts.timeoutMs ?? 6000,
    };
    if (opts.localAddress && parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
      reqOpts.localAddress = opts.localAddress;
    }
    if (isHttps) {
      (reqOpts as https.RequestOptions).rejectUnauthorized = false;
    }

    const req = mod.request(reqOpts, (res) => {
      opts.cookies?.capture(res.headers['set-cookie']);
      const chunks: Buffer[] = [];
      let total = 0;
      const MAX_BODY = 2 * 1024 * 1024;
      res.on('data', (chunk: Buffer) => {
        if (total < MAX_BODY) {
          chunks.push(chunk);
          total += chunk.length;
        }
      });
      res.on('end', () => {
        const status = res.statusCode ?? 0;
        const location = typeof res.headers.location === 'string' ? res.headers.location : undefined;
        if (redirectsLeft > 0 && location && [301, 302, 303, 307, 308].includes(status)) {
          const nextUrl = new URL(location, parsed).toString();
          const nextMethod = status === 303 || status === 302 || status === 301 ? 'GET' : (opts.method ?? 'GET');
          const nextBody = nextMethod === 'GET' ? undefined : opts.body;
          doRequest(
            nextUrl,
            { ...opts, method: nextMethod, body: nextBody },
            redirectsLeft - 1,
          ).then(resolve, reject);
          return;
        }
        resolve({
          status,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
          location,
        });
      });
    });

    const onAbort = () => {
      req.destroy(new Error('操作已取消'));
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        req.destroy(new Error('操作已取消'));
        reject(new Error('操作已取消'));
        return;
      }
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('timeout', () => {
      req.destroy(new Error(`请求超时 (${opts.timeoutMs ?? 6000}ms): ${parsed.host}${parsed.pathname}`));
    });
    req.on('error', (err) => {
      opts.signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    req.on('close', () => {
      opts.signal?.removeEventListener('abort', onAbort);
    });

    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

/** Multipart/form-data 流式固件上传（支持实时字节进度与 SHA-256 伴随字段） */
export function uploadMultipartFile(params: {
  url: string;
  fileFieldName: string;
  filePath: string;
  fields?: Record<string, string>;
  timeoutMs?: number;
  localAddress?: string;
  cookies?: CookieJar;
  signal?: AbortSignal;
  onProgress?: (sentBytes: number, totalBytes: number) => void;
}): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    let parsed: URL;
    try {
      parsed = new URL(params.url);
    } catch (e) {
      reject(new Error(`无效上传 URL: ${params.url}`));
      return;
    }

    const fileSize = statSync(params.filePath).size;
    const fileName = basename(params.filePath).replace(/["\r\n]/g, '_');
    const boundary = `----RoboAtcRadio${randomBytes(12).toString('hex')}`;

    const preParts: Buffer[] = [];
    for (const [key, val] of Object.entries(params.fields ?? {})) {
      preParts.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${val}\r\n`,
          'utf8',
        ),
      );
    }
    preParts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${params.fileFieldName}"; filename="${fileName}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
        'utf8',
      ),
    );
    const preamble = Buffer.concat(preParts);
    const epilogue = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const totalLength = preamble.length + fileSize + epilogue.length;

    const isHttps = parsed.protocol === 'https:';
    const mod = isHttps ? https : http;
    const headers: Record<string, string> = {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': String(totalLength),
    };
    const cookieHeader = params.cookies?.header();
    if (cookieHeader) headers['Cookie'] = cookieHeader;

    const reqOpts: http.RequestOptions = {
      method: 'POST',
      hostname: parsed.hostname,
      port: parsed.port ? Number(parsed.port) : isHttps ? 443 : 80,
      path: `${parsed.pathname}${parsed.search}`,
      headers,
      timeout: params.timeoutMs ?? 120_000,
    };
    if (params.localAddress && parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
      reqOpts.localAddress = params.localAddress;
    }
    if (isHttps) {
      (reqOpts as https.RequestOptions).rejectUnauthorized = false;
    }

    const req = mod.request(reqOpts, (res) => {
      params.cookies?.capture(res.headers['set-cookie']);
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
          location: typeof res.headers.location === 'string' ? res.headers.location : undefined,
        });
      });
    });

    const stream = createReadStream(params.filePath);
    const onAbort = () => {
      stream.destroy();
      req.destroy(new Error('固件上传已取消'));
    };
    if (params.signal) {
      if (params.signal.aborted) {
        stream.destroy();
        req.destroy(new Error('固件上传已取消'));
        reject(new Error('固件上传已取消'));
        return;
      }
      params.signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('timeout', () => {
      stream.destroy();
      req.destroy(new Error(`固件上传超时 (${params.timeoutMs ?? 120_000}ms)`));
    });
    req.on('error', (err) => {
      stream.destroy();
      params.signal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    req.on('close', () => {
      params.signal?.removeEventListener('abort', onAbort);
    });

    let sent = 0;
    req.write(preamble);
    stream.on('data', (chunk: string | Buffer) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      sent += buf.length;
      params.onProgress?.(sent, fileSize);
    });
    stream.on('error', (err) => {
      req.destroy(err);
    });
    stream.on('end', () => {
      req.end(epilogue);
    });
    stream.pipe(req, { end: false });
  });
}

/** 快速 TCP 端口连通探测（用于检验 roboRIO 5810 / SSH 22 / HTTP 80 是否可达） */
export function tcpProbe(
  host: string,
  port: number,
  timeoutMs = 1500,
  localAddress?: string,
): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    const connectOpts: net.TcpSocketConnectOpts = { host, port };
    if (localAddress && host !== '127.0.0.1' && host !== 'localhost') {
      connectOpts.localAddress = localAddress;
    }
    sock.connect(connectOpts);
  });
}
