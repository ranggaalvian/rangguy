import { ObjectId } from 'mongodb';
import { getDb } from '../lib/mongodb.js';

const PRIORITIES = ['Tinggi', 'Sedang', 'Rendah'];
const CLIENT_ID_RE = /^[A-Za-z0-9-]{8,64}$/;
const MAX_TASKS_PER_CLIENT = 500;

let indexReady = false;

function validDate(v) {
  return typeof v === 'string' && v.length <= 40 && !Number.isNaN(new Date(v).getTime());
}

// Validasi + bersihkan input. partial=true dipakai untuk PATCH (field boleh sebagian)
function parseTask(body, partial) {
  const b = body && typeof body === 'object' ? body : {};
  const out = {};

  const textField = (key, max, required) => {
    if (b[key] === undefined) {
      if (required && !partial) throw new Error(`Field "${key}" wajib diisi`);
      return;
    }
    if (typeof b[key] !== 'string') throw new Error(`Field "${key}" tidak valid`);
    const v = b[key].trim();
    if (required && v.length === 0) throw new Error(`Field "${key}" wajib diisi`);
    if (v.length > max) throw new Error(`Field "${key}" maksimal ${max} karakter`);
    out[key] = v;
  };

  textField('name', 200, true);
  textField('course', 100, true);
  textField('description', 2000, false);

  if (b.deadline === undefined) {
    if (!partial) throw new Error('Field "deadline" wajib diisi');
  } else {
    if (!validDate(b.deadline)) throw new Error('Field "deadline" tidak valid');
    out.deadline = b.deadline;
  }

  if (b.priority === undefined) {
    if (!partial) out.priority = 'Sedang';
  } else {
    if (!PRIORITIES.includes(b.priority)) throw new Error('Field "priority" tidak valid');
    out.priority = b.priority;
  }

  if (!partial && b.fileId !== undefined && b.fileId !== null && b.fileId !== '') {
    if (typeof b.fileId !== 'string' || !ObjectId.isValid(b.fileId)) {
      throw new Error('Field "fileId" tidak valid');
    }
    out.fileId = b.fileId;
  }

  if (b.completed !== undefined) {
    if (typeof b.completed !== 'boolean') throw new Error('Field "completed" tidak valid');
    out.completed = b.completed;
  }

  return out;
}

export default async function handler(req, res) {
  const clientId = req.headers['x-client-id'];
  if (typeof clientId !== 'string' || !CLIENT_ID_RE.test(clientId)) {
    return res.status(400).json({ error: 'Header x-client-id tidak valid' });
  }

  try {
    const db = await getDb();
    const col = db.collection('tasks');
    const files = db.collection('files');

    if (!indexReady) {
      await col.createIndex({ clientId: 1, createdAt: 1 });
      indexReady = true;
    }

    const { id } = req.query;

    if (req.method === 'GET') {
      const tasks = await col
        .find({ clientId })
        .sort({ createdAt: 1 })
        .limit(MAX_TASKS_PER_CLIENT)
        .toArray();
      return res.status(200).json(tasks);
    }

    if (req.method === 'POST') {
      if ((await col.countDocuments({ clientId })) >= MAX_TASKS_PER_CLIENT) {
        return res.status(429).json({ error: 'Jumlah tugas sudah mencapai batas' });
      }
      const data = parseTask(req.body, false);
      let file = null;
      if (data.fileId) {
        file = await files.findOne(
          { _id: new ObjectId(data.fileId), clientId },
          { projection: { name: 1, size: 1 } }
        );
        if (!file) throw new Error('Field "fileId" tidak valid');
        if (await col.findOne({ fileId: file._id, clientId })) {
          throw new Error('Field "fileId" sudah dipakai tugas lain');
        }
      }
      const now = new Date();
      const doc = {
        clientId,
        name: data.name,
        course: data.course,
        description: data.description || '',
        deadline: data.deadline,
        priority: data.priority,
        completed: data.completed === true,
        ...(file ? { fileId: file._id, fileName: file.name, fileSize: file.size } : {}),
        createdAt: now,
        updatedAt: now,
      };
      const r = await col.insertOne(doc);
      return res.status(201).json({ ...doc, _id: r.insertedId });
    }

    if (req.method === 'PATCH' || req.method === 'DELETE') {
      if (typeof id !== 'string' || !ObjectId.isValid(id)) {
        return res.status(400).json({ error: 'ID tidak valid' });
      }
      const filter = { _id: new ObjectId(id), clientId };

      if (req.method === 'PATCH') {
        const data = parseTask(req.body, true);
        if (Object.keys(data).length === 0) {
          return res.status(400).json({ error: 'Tidak ada data untuk diubah' });
        }
        const r = await col.updateOne(filter, { $set: { ...data, updatedAt: new Date() } });
        if (r.matchedCount === 0) return res.status(404).json({ error: 'Tugas tidak ditemukan' });
        return res.status(200).json({ ok: true });
      }

      const task = await col.findOne(filter);
      if (!task) return res.status(404).json({ error: 'Tugas tidak ditemukan' });
      await col.deleteOne(filter);
      if (task.fileId) await files.deleteOne({ _id: task.fileId, clientId });
      return res.status(200).json({ ok: true });
    }

    res.setHeader('Allow', 'GET, POST, PATCH, DELETE');
    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    // Error validasi dari parseTask -> 400, lainnya -> 500 tanpa membocorkan detail
    if (err && typeof err.message === 'string' && err.message.startsWith('Field ')) {
      return res.status(400).json({ error: err.message });
    }
    console.error(err);
    return res.status(500).json({ error: 'Terjadi kesalahan pada server' });
  }
}
