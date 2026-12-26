import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { list } from '@vercel/blob';

// Load .env first, then override with .env.local for local development only
if (!process.env.VERCEL) {
  dotenv.config();
  const envLocalCandidates = [
    path.resolve(process.cwd(), '.env.local'),
    path.resolve(__dirname, '..', '.env.local'),
  ];
  for (const candidate of envLocalCandidates) {
    if (fs.existsSync(candidate)) {
      dotenv.config({ path: candidate, override: true });
      break;
    }
  }
}

import express, { Request, Response, NextFunction } from 'express';
import cors from 'cors';
import mongoose from 'mongoose';
import { connectDB } from './config/db';
import {
  isDemoSeedEnabled,
  ensureInitialAdmin,
  seedPredefinedUsers,
  seedDummySales,
  migrateStickerNumbersToSTK,
  seedMasterProductsAndSuppliers,
} from './utils/seeder';

import authRoutes from './routes/authRoutes';
import salesRoutes from './routes/salesRoutes';
import excelRoutes from './routes/excelRoutes';
import adminRoutes from './routes/adminRoutes';
import userRoutes from './routes/userRoutes';
import feedbackRoutes from './routes/feedbackRoutes';
import brandRoutes from './routes/brandRoutes';
import productRoutes from './routes/productRoutes';
import supplierRoutes from './routes/supplierRoutes';

const app = express();
const PORT = process.env.PORT || 8099;

// Middleware
app.use(
  cors({
    origin: true,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    exposedHeaders: ['Content-Disposition'],
  })
);
app.options('*', cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Health Check
app.get(['/', '/health', '/api/health'], (_req: Request, res: Response) => {
  const readyStateMap: Record<number, string> = {
    0: 'disconnected',
    1: 'connected',
    2: 'connecting',
    3: 'disconnecting',
  };
  const readyState = mongoose.connection?.readyState ?? 0;
  const dbName = readyState === 1 ? (mongoose.connection?.name || 'Unknown') : 'Not Connected';
  res.json({
    status: 'UP',
    service: 'SRI SAI SMART OPTICALS SOFTWARE Backend (Node.js/Express)',
    tagline: 'A Clear Vision for Better Business',
    timestamp: new Date().toISOString(),
    uptimeSeconds: Math.floor(process.uptime()),
    database: dbName,
    connected: readyState === 1,
    connectionStatus: readyStateMap[readyState] || 'unknown',
  });
});

// Safe Vercel Blob Storage Configuration & Read-Only Connectivity Check
app.get('/api/health/blob', async (_req: Request, res: Response) => {
  const storeIdConfigured = Boolean(process.env.BLOB_STORE_ID && process.env.BLOB_STORE_ID.trim());
  const tokenConfigured = Boolean(
    process.env.BLOB_READ_WRITE_TOKEN && process.env.BLOB_READ_WRITE_TOKEN.trim()
  );

  const missingVars: string[] = [];
  if (!storeIdConfigured) missingVars.push('BLOB_STORE_ID');
  if (!tokenConfigured) missingVars.push('BLOB_READ_WRITE_TOKEN');

  if (!tokenConfigured) {
    res.status(503).json({
      success: false,
      blobConfigured: false,
      storeIdConfigured,
      tokenConfigured,
      connectionStatus: 'not_configured',
      message: `Vercel Blob Storage is missing required environment variable(s): ${missingVars.join(', ')}.`,
    });
    return;
  }

  try {
    // Safe read-only connectivity check (does not upload, modify, or delete any files)
    await list({
      limit: 1,
      token: process.env.BLOB_READ_WRITE_TOKEN,
    });

    const fullyConfigured = storeIdConfigured && tokenConfigured;
    res.json({
      success: fullyConfigured,
      blobConfigured: fullyConfigured,
      storeIdConfigured,
      tokenConfigured,
      connectionStatus: 'connected',
      message: fullyConfigured
        ? 'Vercel Blob Storage is configured successfully.'
        : `Connected to Vercel Blob, but missing optional/expected variable: ${missingVars.join(', ')}.`,
    });
  } catch (error: any) {
    res.status(502).json({
      success: false,
      blobConfigured: false,
      storeIdConfigured,
      tokenConfigured,
      connectionStatus: 'error',
      message: `Vercel Blob connectivity check failed: ${error?.name || 'BlobError'} - ${error?.message || 'Unable to reach Vercel Blob store'}`,
    });
  }
});

// Routes
app.use('/api/auth', authRoutes);
app.use('/api/sales', salesRoutes);
app.use('/api/excel', excelRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/users', userRoutes);
app.use('/api/feedback', feedbackRoutes);
app.use('/api/brands', brandRoutes);
app.use('/api/products', productRoutes);
app.use('/api/suppliers', supplierRoutes);

// Temporary, strongly protected, one-time production cleanup route (VERCEL ONLY)
let oneTimeCleanupExecuted = false;
const CLEANUP_TOKEN_SHA256 = 'd86c637fbfaa042dce107560d5aa21b55943e6aa32c77b94e3b684b5de990f61';
const TARGET_DELETE_COLLECTIONS = [
  'sales',
  'customerfeedbacks',
  'products',
  'brands',
  'suppliers',
  'supplierinvoices',
  'inventorylogs',
  'auditlogs',
] as const;

app.post('/api/internal/one-time-prod-cleanup', async (req: Request, res: Response) => {
  if (!process.env.VERCEL) {
    res.status(403).json({ success: false, message: 'Forbidden outside Vercel runtime', data: null });
    return;
  }

  const providedToken = String(req.headers['x-cleanup-token'] || '');
  const providedDigest = crypto.createHash('sha256').update(providedToken).digest();
  const expectedDigest = Buffer.from(CLEANUP_TOKEN_SHA256, 'hex');
  if (
    !providedToken ||
    providedDigest.length !== expectedDigest.length ||
    !crypto.timingSafeEqual(providedDigest, expectedDigest)
  ) {
    res.status(401).json({ success: false, message: 'Unauthorized', data: null });
    return;
  }

  if (oneTimeCleanupExecuted) {
    res.status(409).json({ success: false, message: 'One-time cleanup already executed', data: null });
    return;
  }

  try {
    if (mongoose.connection.readyState !== 1 || !mongoose.connection.db) {
      res.status(503).json({ success: false, message: 'MongoDB not connected', data: null });
      return;
    }

    const client = mongoose.connection.getClient() as any;
    const srvHost = String(client?.options?.srvHost || '');
    const dbName = String(mongoose.connection.name || '');

    if (srvHost !== 'cluster0.726sfbm.mongodb.net' || dbName !== 'SpectaclesShopDB') {
      res.status(409).json({
        success: false,
        message: 'Target cluster/database mismatch. Cleanup aborted safely.',
        data: { srvHost, dbName },
      });
      return;
    }

    const db = mongoose.connection.db;
    const rawCols = await db.listCollections().toArray();
    const allColNames = rawCols
      .map((c) => c.name)
      .filter((n) => !n.startsWith('system.'))
      .sort((a, b) => a.localeCompare(b));

    const preCounts: Record<string, number> = {};
    const preIndexes: Record<string, string[]> = {};
    for (const colName of allColNames) {
      const col = db.collection(colName);
      preCounts[colName] = await col.countDocuments({});
      const idxs = await col.indexes();
      preIndexes[colName] = idxs.map((i: any) => i.name).sort();
    }

    const preCounters = await db.collection('counters').find({}).sort({ _id: 1 }).toArray();
    const preSticker = preCounters.find((c: any) => c._id === 'stickerNumber');
    const preReceipt = preCounters.find((c: any) => c._id === 'supplierReceiptNumber');
    const allTargetEmpty = TARGET_DELETE_COLLECTIONS.every((c) => (preCounts[c] || 0) === 0);
    if (
      allTargetEmpty &&
      preSticker?.seq === 1000 &&
      preReceipt?.seq === 0
    ) {
      oneTimeCleanupExecuted = true;
      res.status(409).json({ success: false, message: 'Cleanup already completed', data: null });
      return;
    }

    oneTimeCleanupExecuted = true;

    const deletedCounts: Record<string, number> = {};
    let totalDeleted = 0;
    for (const colName of TARGET_DELETE_COLLECTIONS) {
      if (allColNames.includes(colName)) {
        const delRes = await db.collection(colName).deleteMany({});
        deletedCounts[colName] = delRes.deletedCount || 0;
        totalDeleted += delRes.deletedCount || 0;
      } else {
        deletedCounts[colName] = 0;
      }
    }

    await db.collection('counters').updateOne(
      { _id: 'stickerNumber' } as any,
      { $set: { seq: 1000 } },
      { upsert: true }
    );
    await db.collection('counters').updateOne(
      { _id: 'supplierReceiptNumber' } as any,
      { $set: { seq: 0 } },
      { upsert: true }
    );

    const postColsRaw = await db.listCollections().toArray();
    const postColNames = postColsRaw
      .map((c) => c.name)
      .filter((n) => !n.startsWith('system.'))
      .sort((a, b) => a.localeCompare(b));

    const postCounts: Record<string, number> = {};
    const indexCheck: Record<string, { preCount: number; postCount: number; intact: boolean }> = {};
    let allIndexesIntact = true;
    for (const colName of postColNames) {
      const col = db.collection(colName);
      postCounts[colName] = await col.countDocuments({});
      const postIdxs = (await col.indexes()).map((i: any) => i.name).sort();
      const intact = JSON.stringify(preIndexes[colName] || []) === JSON.stringify(postIdxs);
      if (!intact) allIndexesIntact = false;
      indexCheck[colName] = {
        preCount: (preIndexes[colName] || []).length,
        postCount: postIdxs.length,
        intact,
      };
    }

    const postCounters = await db.collection('counters').find({}).sort({ _id: 1 }).toArray();
    const users = await db
      .collection('users')
      .find({}, { projection: { _id: 0, username: 1, role: 1 } })
      .toArray();
    const userMap = new Map<string, string>();
    for (const u of users) {
      userMap.set(String(u.username || '').trim().toLowerCase(), String(u.role || 'UNKNOWN'));
    }

    res.json({
      success: true,
      message: 'One-time production cleanup completed cleanly',
      data: {
        srvHost,
        databaseName: dbName,
        totalCollectionsBefore: allColNames.length,
        totalCollectionsAfter: postColNames.length,
        preCounts,
        deletedCounts,
        totalDeleted,
        postCounts,
        preCounters,
        postCounters,
        userCount: users.length,
        knownAccounts: {
          admin: { exists: userMap.has('admin'), role: userMap.get('admin') || null },
          salesperson1: { exists: userMap.has('salesperson1'), role: userMap.get('salesperson1') || null },
          salesperson2: { exists: userMap.has('salesperson2'), role: userMap.get('salesperson2') || null },
        },
        allIndexesIntact,
        indexCheck,
      },
    });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err?.message || 'Cleanup failed', data: null });
  }
});

// 404 handler
app.use((_req: Request, res: Response) => {
  res.status(404).json({
    success: false,
    message: 'Requested API endpoint not found',
    data: null,
  });
});

// Global error handler
app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
  console.error('[Global Error]:', err);
  res.status(err.status || 500).json({
    success: false,
    message: err.message || 'Internal Server Error',
    data: null,
  });
});

// App initialization helper for both standalone and serverless
let isInitialized = false;
export const initApp = async () => {
  if (!isInitialized) {
    await connectDB();
    if (isDemoSeedEnabled()) {
      await seedPredefinedUsers();
      await seedDummySales(false);
      await migrateStickerNumbersToSTK();
      await seedMasterProductsAndSuppliers();
    } else {
      await ensureInitialAdmin();
      await migrateStickerNumbersToSTK();
    }
    isInitialized = true;
  }
};

// Start Server (standalone mode)
const startServer = async () => {
  try {
    await initApp();

    app.listen(PORT, () => {
      const dbName = mongoose.connection?.name || 'Not Connected';
      console.log(`=======================================================`);
      console.log(` SRI SAI SMART OPTICALS SOFTWARE Backend is running!`);
      console.log(` Tagline: A Clear Vision for Better Business`);
      console.log(` Port:    http://localhost:${PORT}`);
      console.log(` Health:  http://localhost:${PORT}/api/health`);
      console.log(` Database: MongoDB (${dbName})`);
      console.log(` Demo Seed: ${isDemoSeedEnabled() ? 'ENABLED (Dev)' : 'DISABLED (Production Isolated)'}`);
      console.log(`=======================================================`);
    });
  } catch (error) {
    console.error('Failed to start server:', error);
    process.exit(1);
  }
};

// Only listen on port in standalone mode (not when imported as a Vercel serverless function)
if (!process.env.VERCEL) {
  startServer();
}

export default app;

