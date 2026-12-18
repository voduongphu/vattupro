import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import { normUserKey } from './src/utils/additiveMerge.ts';
import { createSyncBackend } from './src/server/syncBackend.ts';

function resolveServerPort(): number {
  const portArgIdx = process.argv.indexOf('--port');
  if (portArgIdx !== -1 && process.argv[portArgIdx + 1]) {
    const cliPort = Number(process.argv[portArgIdx + 1]);
    if (Number.isFinite(cliPort) && cliPort > 0) return cliPort;
  }
  const envPort = Number(process.env.PORT);
  if (Number.isFinite(envPort) && envPort > 0) return envPort;
  return 3000;
}

const PORT = resolveServerPort();

async function startServer() {
  const wss = new WebSocketServer({ noServer: true });

  const broadcastRaw = (payload: Record<string, unknown>) => {
    const msg = JSON.stringify(payload);
    wss.clients.forEach((client) => {
      if (client.readyState === WebSocket.OPEN) {
        client.send(msg);
      }
    });
  };

  const backend = createSyncBackend({
    isServerless: false,
    onBroadcastRaw: broadcastRaw
  });

  const app = backend.app;
  const store = backend.store;
  const httpServer = http.createServer(app);

  wss.on('connection', (socket) => {
    socket.send(
      JSON.stringify({
        type: 'sync:hello',
        serverRevision: store.serverRevision,
        materialsRevision: store.materialsRevision,
        activeSessions: store.activeSessions
      })
    );

    socket.on('message', (raw) => {
      try {
        const msg = JSON.parse(String(raw));
        if (msg && msg.type === 'auth:check') {
          const key = normUserKey(String(msg.userKey || ''));
          const token = String(msg.sessionToken || '').trim();
          if (!key || !token) return;

          const check = backend.validateSession({
            userKey: key,
            sessionToken: token,
            deviceId: msg.deviceId ? String(msg.deviceId) : undefined,
            deviceLabel: msg.deviceLabel ? String(msg.deviceLabel) : undefined,
            loginAt: msg.loginAt ? String(msg.loginAt) : undefined
          });

          if (!check.valid) {
            if (check.reason === 'disabled') {
              socket.send(JSON.stringify({ type: 'auth:user_disabled', userKey: key }));
            } else if (check.reason === 'replaced' && check.replacedBy) {
              const user = store.users.find((u) => normUserKey(u.username) === key);
              socket.send(
                JSON.stringify({
                  type: 'auth:session_replaced',
                  userKey: key,
                  userId: check.replacedBy.userId,
                  username: user?.username || check.replacedBy.username,
                  fullName: user?.fullName,
                  activeSessionToken: check.replacedBy.sessionToken,
                  issuedAtMs: check.replacedBy.issuedAtMs,
                  deviceId: check.replacedBy.deviceId,
                  deviceLabel: check.replacedBy.deviceLabel,
                  loginAt: check.replacedBy.loginAt
                })
              );
            } else if (check.reason === 'force_logout') {
              socket.send(
                JSON.stringify({
                  type: 'auth:session_force_logout',
                  userKey: key,
                  expiredSessionToken: token,
                  deviceLabel: check.forceLogoutBy?.deviceLabel,
                  at: check.forceLogoutBy?.at
                })
              );
            } else {
              socket.send(
                JSON.stringify({
                  type: 'auth:session_expired',
                  userKey: key,
                  expiredSessionToken: token
                })
              );
            }
          }
        }
      } catch {
        // ignore malformed ws client message
      }
    });
  });

  const currentDir =
    typeof import.meta.dirname === 'string'
      ? import.meta.dirname
      : path.dirname(fileURLToPath(import.meta.url));
  const distCandidates = [
    path.join(process.cwd(), 'dist'),
    path.resolve(currentDir, 'dist')
  ];
  const distPath =
    distCandidates.find((dir) => fs.existsSync(path.join(dir, 'index.html'))) || distCandidates[0];
  const hasBuiltDist = fs.existsSync(path.join(distPath, 'index.html'));
  const isCloudRun = Boolean(
    process.env.K_SERVICE ||
      process.env.K_REVISION ||
      process.env.CLOUD_RUN_JOB ||
      process.env.GOOGLE_CLOUD_PROJECT
  );

  const isDev =
    !isCloudRun &&
    (process.env.DEV_SERVER === 'true' ||
      (process.env.NODE_ENV !== 'production' && !hasBuiltDist));

  httpServer.on('upgrade', (req, socket, head) => {
    const pathname = (req.url || '').split('?')[0];
    if (pathname === '/api/ws-sync') {
      wss.handleUpgrade(req, socket, head, (wsClient) => {
        wss.emit('connection', wsClient, req);
      });
      return;
    }

    // Trong môi trường dev, nhường các kết nối WebSocket của Vite (vite-hmr) cho Vite server xử lý trên cùng cổng 3000
    const protocol = String(req.headers['sec-websocket-protocol'] || '');
    if (isDev && protocol.includes('vite-hmr')) {
      return;
    }

    if (!isDev) {
      socket.destroy();
    }
  });

  if (isDev) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        ws: { server: httpServer }
      },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  } else {
    const assetsPath = path.join(distPath, 'assets');
    if (fs.existsSync(assetsPath)) {
      app.use(
        '/assets',
        express.static(assetsPath, {
          maxAge: '365d',
          immutable: true,
          etag: true
        })
      );
    }
    app.use(
      express.static(distPath, {
        maxAge: '1h',
        etag: true,
        setHeaders: (res, filePath) => {
          if (filePath.endsWith(`${path.sep}index.html`) || filePath.endsWith('/index.html')) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          }
        }
      })
    );
    app.use((req, res, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        next();
        return;
      }
      const indexHtml = path.join(distPath, 'index.html');
      if (fs.existsSync(indexHtml)) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.sendFile(indexHtml);
      } else {
        res.status(200).send('OK');
      }
    });
  }

  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 66_000;

  let isListening = false;
  httpServer.on('error', (err) => {
    console.error('HTTP server error:', err);
    if (!isListening) {
      process.exit(1);
    }
  });

  httpServer.listen(PORT, '0.0.0.0', () => {
    isListening = true;
    console.log(
      `Inventory Sync Server listening on http://0.0.0.0:${PORT} (node=${process.version}, cloudRun=${isCloudRun}, dev=${isDev}, dist=${hasBuiltDist})`
    );
  });

  const shutdown = (signal: string) => {
    console.log(`Received ${signal}, shutting down gracefully...`);
    wss.clients.forEach((client) => {
      try {
        client.terminate();
      } catch {
        // ignore
      }
    });
    wss.close();
    httpServer.close(() => {
      process.exit(0);
    });
    setTimeout(() => {
      process.exit(0);
    }, 5000).unref();
  };

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));

  void backend.ensureInitialized().catch((err) => {
    console.error('Background store initialization error:', err);
  });
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
