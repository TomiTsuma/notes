import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { initSchema } from './schema.js';
import { createStateStore } from './stateStore.js';
import { createScreeningService } from './screening/service.js';

const DATA_DIR = process.env.CLIO_DATA_DIR || path.join(process.cwd(), 'data');
const DB_PATH = path.join(DATA_DIR, 'clio.db');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');

fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');

initSchema(db);

const screening = createScreeningService(db);
const stateStore = createStateStore(db, { onSave: (state) => screening.syncReadingLists(state) });
export const { getStateRevision, loadStatePayload, saveStatePayload, saveStateIfRevision, mutateState } = stateStore;

export { db, DATA_DIR, UPLOADS_DIR, DB_PATH };

export function getUploadPath(fileId) {
  return path.join(UPLOADS_DIR, fileId);
}

export function fileBlobExists(fileId) {
  const row = db.prepare('SELECT 1 FROM file_blobs WHERE file_id = ?').get(fileId);
  return !!row;
}

export function registerFileBlob(fileId, mimeType, storagePath) {
  db.prepare(`
    INSERT INTO file_blobs (file_id, mime_type, storage_path)
    VALUES (?, ?, ?)
    ON CONFLICT(file_id) DO UPDATE SET
      mime_type = excluded.mime_type,
      storage_path = excluded.storage_path
  `).run(fileId, mimeType, storagePath);
}

export function getFileBlob(fileId) {
  return db.prepare('SELECT * FROM file_blobs WHERE file_id = ?').get(fileId);
}

export function deleteFileBlob(fileId) {
  const row = getFileBlob(fileId);
  if (row?.storage_path && fs.existsSync(row.storage_path)) {
    fs.unlinkSync(row.storage_path);
  }
  db.prepare('DELETE FROM file_blobs WHERE file_id = ?').run(fileId);
}
