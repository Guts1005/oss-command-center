import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import helmet from 'helmet';
import compression from 'compression';
import { globalApiLimiter } from './middleware/rate_limit.js';
import { db, initDatabase, closeDatabase, isPostgres } from './db.js';
import { apiRouter } from './routes/index.js';
import { startBackgroundSyncWorker, stopBackgroundSyncWorker, executeBackgroundSyncPass } from './sync/worker.js';
import { sseManager } from './sse.js';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const distPath = path.resolve(__dirname, '../dist');

export const app = express();
const PORT = process.env.PORT || 3100;
const isProd = process.env.NODE_ENV === 'production';

// 1. Process Security HTTP Headers (Helmet)
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],
      fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],
      imgSrc: ["'self'", "data:", "https:", "http:"],
      connectSrc: ["'self'", "https:", "http:", "ws:", "wss:"],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'none'"],
      upgradeInsecureRequests: isProd ? [] : null,
    },
  },
  xFrameOptions: { action: 'deny' },
  crossOriginEmbedderPolicy: false,
}));

// 2. Response Compression (Gzip / Deflate, bypassing SSE streams)
app.use(compression({
  filter: (req, res) => {
    if (req.headers.accept === 'text/event-stream' || req.path === '/api/events') {
      return false;
    }
    return compression.filter(req, res);
  },
}));

// 3. Enterprise Perimeter API Rate Limiting Protection (Health probes strictly immune)
app.use('/api', globalApiLimiter);

// Configure trusted proxy behavior
if (process.env.TRUST_PROXY === 'true') {
  app.set('trust proxy', 1);
}

// 4. Strict CORS Whitelisting, Raw Body Capture for HMAC, and Cookie Parser
const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map((o) => o.trim())
  : [
      'http://localhost:5173',
      'http://localhost:3100',
      'http://127.0.0.1:5173',
      'http://127.0.0.1:3100',
    ];

app.use(cors({
  origin: (origin, callback) => {
    // Allow requests without Origin header (curl, mobile clients, background workers, tests)
    if (!origin) return callback(null, true);
    if (
      allowedOrigins.includes(origin) ||
      (process.env.NODE_ENV !== 'production' && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) ||
      /\.trycloudflare\.com$/.test(origin) ||
      /\.vercel\.app$/.test(origin) ||
      /\.pages\.dev$/.test(origin)
    ) {
      return callback(null, true);
    }
    return callback(new Error(`CORS policy violation: Access from origin ${origin} denied.`));
  },
  credentials: true,
}));

app.use(express.json({
  verify: (req: any, _res, buf) => {
    req.rawBody = buf;
  },
}));

app.use(cookieParser());

// 5. Initialize Database Multi-Tenant Schema (SQLite or hosted PostgreSQL)
const dbReadyPromise = initDatabase().catch(err => {
  console.error('[Database] Initialization error:', err);
  throw err;
});

app.use(async (_req, _res, next) => {
  try {
    await dbReadyPromise;
    next();
  } catch (err) {
    next(err);
  }
});

// 6. Production Health Check Probes (/health and /api/health)
app.get(['/health', '/api/health'], async (_req, res) => {
  try {
    await dbReadyPromise;
    const dbCheck = await db.prepare('SELECT 1 as alive').get() as { alive: number } | undefined;
    if (!dbCheck || dbCheck.alive !== 1) {
      return res.status(503).json({
        status: 'degraded',
        error: 'Database connection check failed',
        timestamp: new Date().toISOString(),
      });
    }

    return res.status(200).json({
      status: 'healthy',
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.floor(process.uptime()),
      database: 'connected',
      databaseEngine: isPostgres() ? 'postgresql' : 'sqlite',
      version: '1.0.0',
      environment: process.env.NODE_ENV || 'development',
    });
  } catch (err: any) {
    return res.status(503).json({
      status: 'unhealthy',
      error: err.message || 'Health check error',
      timestamp: new Date().toISOString(),
    });
  }
});

// 7. Mount Core API Sub-Routers
app.use('/api', apiRouter);

// 8. Serve Static Assets with Long-Term Cache Headers & Dotfile Allow for .well-known
app.use(express.static(distPath, {
  dotfiles: 'allow',
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache');
    } else if (filePath.includes('/assets/') || filePath.includes('\\assets\\')) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    }
  },
}));

// 8a. AI Agent Markdown Content Negotiation & /index.md endpoint
app.get(['/index.md', '/llms.txt'], (_req, res) => {
  res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
  res.setHeader('Vary', 'Accept');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  const llmsPath = path.join(distPath, 'llms.txt');
  return res.sendFile(llmsPath);
});

// Markdown content negotiation for agentic fetchers requesting text/markdown
app.get('/', (req, res, next) => {
  if (req.headers.accept?.includes('text/markdown')) {
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader('Vary', 'Accept');
    return res.sendFile(path.join(distPath, 'llms.txt'));
  }
  return next();
});

// SPA Fallback for client-side routing with soft-404 defense
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api') || req.path.startsWith('/health')) return next();

  // Defense against Soft 404s: Return true 404 for unhandled file extensions or unhandled .well-known paths
  const ext = path.extname(req.path);
  if (ext || req.path.startsWith('/.well-known/')) {
    return res.status(404).type('text/plain').send('404 Not Found');
  }

  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.sendFile(path.join(distPath, 'index.html'));
});

// Start Server and Attach Graceful Process Shutdown
let server: any = null;
const isDirectEntry = Boolean(
  process.argv[1] && (
    path.resolve(process.argv[1]) === path.resolve(__filename) ||
    process.argv[1].endsWith('server/index.ts') ||
    process.argv[1].endsWith('server\\index.ts')
  )
);

if (process.env.NODE_ENV !== 'test' && isDirectEntry) {
  server = app.listen(PORT, () => {
    console.log(`\n======================================================`);
    console.log(`  OSS Contribution Command Center Multi-User Active`);
    console.log(`  Listening on: http://localhost:${PORT}`);
    console.log(`======================================================\n`);

    // Wait for schema initialization before running background sync worker
    dbReadyPromise
      .then(() => {
        startBackgroundSyncWorker();
        return executeBackgroundSyncPass();
      })
      .catch(err => console.error('[Startup Sync Error]:', err));
  });

  const handleShutdown = (signal: string) => {
    console.log(`\n[Server] Received ${signal}. Initiating graceful shutdown...`);
    stopBackgroundSyncWorker();

    if (server) {
      server.close(async () => {
        console.log('[Server] HTTP listener closed.');
        try {
          await closeDatabase();
          console.log('[Database] Connection closed cleanly.');
        } catch (dbErr) {
          console.error('[Database Error during shutdown]:', dbErr);
        }
        process.exit(0);
      });

      // Force terminate if graceful cleanup hangs over 10s
      setTimeout(() => {
        console.error('[Server] Graceful shutdown timed out. Forcing process exit.');
        process.exit(1);
      }, 10000);
    } else {
      process.exit(0);
    }
  };

  process.on('SIGTERM', () => handleShutdown('SIGTERM'));
  process.on('SIGINT', () => handleShutdown('SIGINT'));
}
