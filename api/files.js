import { ObjectId, Binary } from 'mongodb';
import { getDb } from '../lib/mongodb.js';

// Batas Vercel untuk body request adalah 4,5 MB, jadi file dibatasi 4 MB
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_FILES_PER_CLIENT = 50;
const MAX_TOTAL_BYTES = 200 * 1024 * 1024; // pelindung kuota Atlas gratis (512 MB)
const ALLOWED_EXT = ['pdf', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx', 'txt', 'zip', 'rar', '7z', 'png', 'jpg', 'jpeg'];
const CLIENT_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

let indexReady = false;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function safeName(raw) {
  let name;
  try { name = decodeURIComponent(String(raw || '')); } catch (e) { name = String(raw || ''); }
  name = name.replace(/[\u0000-\u001f\u007f\\/:*?"<>|]+/g, '_').trim();
  if (name.length > 150) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 ? name.slice(dot) : '';
    name = name.slice(0, 150 - ext.length) + ext;
  }
  return name;
}

async function readBody(req) {
  if (Buffer.isBuffer(req.body)) return req.body;
  if (req.body instanceof Uint8Array) return Buffer.from(req.body);
  if (req.body !== undefined && req.body !== null) {
    throw new HttpError(415, 'Format upload tidak didukung');
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_FILE_BYTES) throw new HttpError(413, 'Ukuran file maksimal 4 MB');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export default async function handler(req, res) {
  const clientId = req.headers['x-client-id'];
  if (typeof clientId !== 'string' || !CLIENT_ID_RE.test(clientId)) {
    return res.status(400).json({ error: 'Header x-client-id tidak valid' });
  }

  try {
    const db = await getDb();
    const files = db.collection('files');
    const tasks = db.collection('tasks');

    if (!indexReady) {
      await files.createIndex({ clientId: 1 });
      indexReady = true;
    }

    const { id } = req.query;

    if (req.method === 'POST') {
      const declared = Number(req.headers['content-length']);
      if (declared > MAX_FILE_BYTES + 1024) throw new HttpError(413, 'Ukuran file maksimal 4 MB');

      const name = safeName(req.headers['x-file-name']);
      const dot = name.lastIndexOf('.');
      const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
      if (!name || !ALLOWED_EXT.includes(ext)) {
        throw new HttpError(400, 'Jenis file tidak didukung. Boleh: ' + ALLOWED_EXT.join(', '));
      }

      const buf = await readBody(req);
      if (buf.length === 0) throw new HttpError(400, 'File kosong');
      if (buf.length > MAX_FILE_BYTES) throw new HttpError(413, 'Ukuran file maksimal 4 MB');

      if ((await files.countDocuments({ clientId })) >= MAX_FILES_PER_CLIENT) {
        throw new HttpError(429, 'Jumlah file sudah mencapai batas');
      }
      const agg = await files.aggregate([{ $group: { _id: null, total: { $sum: '$size' } } }]).toArray();
      if (((agg[0] && agg[0].total) || 0) + buf.length > MAX_TOTAL_BYTES) {
        throw new HttpError(507, 'Penyimpanan server penuh');
      }

      const r = await files.insertOne({
        clientId,
        name,
        size: buf.length,
        data: new Binary(buf),
        createdAt: new Date(),
      });
      return res.status(201).json({ _id: r.insertedId, name, size: buf.length });
    }

    if (req.method === 'GET' || req.method === 'DELETE') {
      if (typeof id !== 'string' || !ObjectId.isValid(id)) throw new HttpError(400, 'ID tidak valid');
      const filter = { _id: new ObjectId(id), clientId };

      if (req.method === 'GET') {
        const file = await files.findOne(filter);
        if (!file) throw new HttpError(404, 'File tidak ditemukan');
        const buf = Buffer.from(file.data.buffer);
        const ascii = file.name.replace(/[^\x20-\x7e]/g, '_');
        // attachment + octet-stream: browser selalu mengunduh, tidak pernah menjalankan isi file
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.name)}`);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('Content-Length', String(buf.length));
        return res.status(200).send(buf);
      }

      // DELETE: hanya untuk file yatim (belum dipakai tugas); file tugas ikut terhapus bersama tugasnya
      if (await tasks.findOne({ fileId: filter._id, clientId })) {
        throw new HttpError(409, 'File sedang dipakai oleh tugas');
      }
      const r = await files.deleteOne(filter);
      if (r.deletedCount === 0) throw new HttpError(404, 'File tidak ditemukan');
      return res.status(200).json({ ok: true });
    }

    res.setHeader('Allow', 'GET, POST, DELETE');
    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    console.error(err);
    return res.status(500).json({ error: 'Terjadi kesalahan pada server' });
  }
}
