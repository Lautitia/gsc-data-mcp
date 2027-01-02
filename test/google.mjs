// Synthetic OAuth and Search Console over an actual HTTPS CONNECT tunnel.
// No fixture imports production code or forwards requests to the public internet.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, verify } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const domains = ['oauth2.googleapis.com', 'www.googleapis.com', 'searchconsole.googleapis.com'];
const guard = fileURLToPath(new URL('./loopback.cjs', import.meta.url));
export const readonly = 'https://www.googleapis.com/auth/webmasters.readonly';
export const email = 'offline-principal@example.invalid';
export const token = 'offline-access-token-canary';

async function credentials(dir) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const file = join(dir, 'offline-credentials.json');
  await writeFile(file, JSON.stringify({
    type: 'service_account',
    client_email: email,
    private_key_id: 'offline-key-id-canary',
    private_key: privateKey.export({ format: 'pem', type: 'pkcs8' }),
    token_uri: 'https://oauth2.googleapis.com/token',
    project_id: 'offline-project',
  }), { mode: 0o600 });

  const config = join(dir, 'openssl.cnf');
  const key = join(dir, 'tls.key');
  const cert = join(dir, 'tls.crt');
  await writeFile(config, `[req]
prompt=no
distinguished_name=subject
x509_extensions=extensions
[subject]
CN=Offline Test
[extensions]
subjectAltName=${domains.map(host => 'DNS:' + host).join(',')}
`);
  execFileSync('openssl', ['req', '-new', '-newkey', 'rsa:2048', '-x509', '-nodes',
    '-days', '1', '-config', config, '-keyout', key, '-out', cert], { stdio: 'pipe' });
  return { file, publicKey, cert, tls: { key: await readFile(key), cert: await readFile(cert) } };
}

// https://developers.google.com/identity/protocols/oauth2/service-account
function readScope(raw, publicKey) {
  const form = new URLSearchParams(raw);
  assert.equal(form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
  const [head, payload, signature] = form.get('assertion').split('.');
  assert.ok(verify('RSA-SHA256', Buffer.from(head + '.' + payload), publicKey, Buffer.from(signature, 'base64url')));
  const claims = JSON.parse(Buffer.from(payload, 'base64url'));
  assert.equal(claims.iss, email);
  assert.equal(claims.scope, readonly);
  return claims.scope;
}

export async function startGoogle() {
  const dir = await mkdtemp(join(tmpdir(), 'gsc-offline-'));
  const sockets = new Set();
  const proxy = http.createServer();
  const requests = [], auth = [], tunnels = [], replies = [], violations = [];
  const authFailures = [];

  async function close() {
    for (const socket of sockets) socket.destroy();
    if (proxy.listening) await new Promise(resolve => proxy.close(resolve));
    if (existsSync(join(dir, 'blocked'))) violations.push('unexpected outbound connection');
    await rm(dir, { recursive: true, force: true });
    assert.deepEqual(violations, []);
  }

  try {
    const { file, publicKey, cert, tls } = await credentials(dir);
    async function respond(host, req, res) {
      const { method, url: path } = req;
      assert.equal(req.headers.host, host);
      req.setEncoding('utf8');
      let raw = '';
      for await (const chunk of req) raw += chunk;
      res.setHeader('Content-Type', 'application/json');
      if (host === 'oauth2.googleapis.com') {
        assert.equal(method, 'POST');
        assert.equal(path, '/token');
        auth.push({ host, method, path, scope: readScope(raw, publicKey) });
        const failure = authFailures.shift();
        if (failure?.disconnect) return req.socket.destroy();
        if (failure) return res.writeHead(failure.status).end(JSON.stringify(failure.body));
        res.end(JSON.stringify({ access_token: token, token_type: 'Bearer', expires_in: 3600 }));
        return;
      }
      requests.push({ host, method, path, body: raw ? JSON.parse(raw) : null });
      assert.equal(req.headers.authorization, 'Bearer ' + token);
      const reply = replies.shift();
      assert.ok(reply, 'Unexpected data request');
      if (reply.delay) await delay(reply.delay);
      if (reply.disconnect) return req.socket.destroy();
      if (reply.hang) return;
      res.statusCode = reply.status ?? 200;
      if (reply.truncate) {
        res.setHeader('Content-Length', '100');
        return res.write('{"partial":', () => req.socket.destroy());
      }
      res.end(reply.raw ? reply.body : JSON.stringify(reply.body));
    }

    const upstreams = new Map(domains.map(host => [
      host + ':443',
      https.createServer(tls, (req, res) => {
        respond(host, req, res).catch(() => {
          violations.push('invalid ' + host + ' request');
          res.writeHead(400).end();
        });
      }),
    ]));
    proxy.on('connection', socket => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    proxy.on('request', (_req, res) => {
      violations.push('request outside TLS tunnel');
      res.writeHead(400).end();
    });
    proxy.on('connect', (req, socket, head) => {
      tunnels.push(req.url);
      const upstream = upstreams.get(req.url);
      if (!upstream) {
        violations.push('unexpected tunnel');
        return socket.destroy();
      }
      if (req.url === 'www.googleapis.com:443' && replies[0]?.tunnel) {
        return replies.shift().tunnel === 'reset' ? socket.resetAndDestroy() : socket.end();
      }
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) socket.unshift(head);
      upstream.emit('connection', socket);
    });
    await new Promise((resolve, reject) => {
      proxy.once('error', reject);
      proxy.listen(0, '127.0.0.1', resolve);
    });
    const endpoint = 'http://127.0.0.1:' + proxy.address().port;
    return {
      env: {
        HOME: dir,
        PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter),
        GOOGLE_APPLICATION_CREDENTIALS: file,
        HTTPS_PROXY: endpoint, https_proxy: endpoint, NO_PROXY: '', no_proxy: '',
        NODE_EXTRA_CA_CERTS: cert,
        NODE_OPTIONS: '--require=' + JSON.stringify(guard),
      },
      failAuth(failure) { authFailures.push(failure); },
      reply(body, options = {}) { replies.push({ body, ...options }); },
      requests, auth, tunnels, close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
