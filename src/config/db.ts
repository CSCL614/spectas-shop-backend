import dns from 'dns';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';

let mongod: MongoMemoryServer | null = null;

export const connectDB = async () => {
  if (mongoose.connection.readyState >= 1) {
    return;
  }

  const configuredUri = process.env.MONGODB_URI?.trim();
  if (!configuredUri && process.env.VERCEL) {
    throw new Error('MONGODB_URI environment variable is not set in Vercel.');
  }

  const uri = configuredUri || 'mongodb://127.0.0.1:27017/SpectaclesShopDB';

  // Fix for Node.js on Windows resolving MongoDB Atlas SRV records
  if (uri.startsWith('mongodb+srv://')) {
    try {
      dns.setServers(['8.8.8.8', '1.1.1.1']);
    } catch {
      // Fallback silently if setting custom DNS servers is restricted
    }
  }

  // 1. Try configured MongoDB first (with 5-second timeout for serverless)
  try {
    const conn = await mongoose.connect(uri, {
      serverSelectionTimeoutMS: 5000,
    });
    console.log(`[MongoDB] Connected successfully to database: ${conn.connection.name}`);
    return;
  } catch (error: any) {
    console.warn('[MongoDB] Configured MongoDB connection failed:', error?.message || 'Connection unreachable');
    if (process.env.VERCEL) {
      console.error('[MongoDB] Running on Vercel, cannot start memory server. Check MONGODB_URI in Vercel environment variables.');
      throw error;
    }
    console.log('[MongoDB] Starting embedded MongoDB server automatically so the ERP can run immediately...');
  }

  // 2. Seamless In-Memory fallback
  try {
    mongod = await MongoMemoryServer.create({
      binary: { version: '6.0.14' },
      instance: { dbName: 'SpectaclesShopDB' },
    });
    const memoryUri = mongod.getUri();
    const conn = await mongoose.connect(memoryUri);
    console.log(`[MongoDB] Connected successfully to Embedded In-Memory MongoDB: ${memoryUri}`);
  } catch (memoryError) {
    console.error('[MongoDB] Failed to start embedded MongoDB:', memoryError);
    process.exit(1);
  }
};

// Graceful cleanup
const cleanUp = async () => {
  if (mongod) {
    await mongod.stop();
  }
  process.exit(0);
};

process.on('SIGINT', cleanUp);
process.on('SIGTERM', cleanUp);


