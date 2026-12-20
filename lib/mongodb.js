import { MongoClient } from 'mongodb';

// Koneksi dipakai ulang antar request supaya tidak membuka koneksi baru terus-menerus
export async function getDb() {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error('MONGODB_URI belum diatur');

  if (!globalThis._mongoClientPromise) {
    globalThis._mongoClientPromise = new MongoClient(uri, { maxPoolSize: 5 })
      .connect()
      .catch((err) => {
        globalThis._mongoClientPromise = null; // izinkan coba lagi di request berikutnya
        throw err;
      });
  }

  const client = await globalThis._mongoClientPromise;
  return client.db(process.env.MONGODB_DB || 'porto');
}
