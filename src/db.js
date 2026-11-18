import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';

fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });

export const db = new DatabaseSync(config.dbPath);

db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT
  );

  -- One row per track in the queue. Duplicate requests add requesters, not rows.
  CREATE TABLE IF NOT EXISTS requests (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    track_id    TEXT    NOT NULL,
    track_uri   TEXT    NOT NULL,
    title       TEXT    NOT NULL,
    artists     TEXT    NOT NULL,
    album_art   TEXT,
    duration_ms INTEGER,
    status      TEXT    NOT NULL DEFAULT 'queued', -- queued | played | removed
    event_code  TEXT    NOT NULL,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_requests_status ON requests (status, created_at);

  -- Who asked for it, and when. Also the source for rate limiting.
  CREATE TABLE IF NOT EXISTS requesters (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id INTEGER NOT NULL REFERENCES requests (id),
    name       TEXT    NOT NULL,
    device_id  TEXT    NOT NULL,
    ip         TEXT    NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_requesters_device ON requesters (device_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_requesters_ip ON requesters (ip, created_at);
`);

// Migration: who took a track out of the queue ('dj' via the dashboard, 'playlist' = gone from Spotify, e.g. deleted in rekordbox).
if (!db.prepare('PRAGMA table_info(requests)').all().some((c) => c.name === 'removed_by')) {
  db.exec('ALTER TABLE requests ADD COLUMN removed_by TEXT');
}

// --- settings -------------------------------------------------------------

export function getSetting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : null;
}

export function setSetting(key, value) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
  ).run(key, value == null ? null : String(value));
}

// --- requests -------------------------------------------------------------

export function getRequest(id) {
  return db.prepare('SELECT * FROM requests WHERE id = ?').get(id) ?? null;
}

export function findQueuedByTrack(trackId) {
  return db.prepare("SELECT * FROM requests WHERE track_id = ? AND status = 'queued'").get(trackId) ?? null;
}

export function insertRequest(track, eventCode) {
  const now = Date.now();
  const result = db
    .prepare(
      `INSERT INTO requests (track_id, track_uri, title, artists, album_art, duration_ms, status, event_code, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
    )
    .run(track.id, track.uri, track.title, track.artists, track.albumArt ?? null, track.durationMs ?? null, eventCode, now, now);
  return Number(result.lastInsertRowid);
}

export function addRequester(requestId, name, deviceId, ip) {
  const now = Date.now();
  db.prepare('INSERT INTO requesters (request_id, name, device_id, ip, created_at) VALUES (?, ?, ?, ?, ?)').run(
    requestId,
    name,
    deviceId,
    ip,
    now,
  );
  db.prepare('UPDATE requests SET updated_at = ? WHERE id = ?').run(now, requestId);
}

export function requesterCount(requestId) {
  return db.prepare('SELECT COUNT(*) AS n FROM requesters WHERE request_id = ?').get(requestId).n;
}

export function setStatus(id, status, removedBy = 'dj') {
  db.prepare('UPDATE requests SET status = ?, removed_by = ?, updated_at = ? WHERE id = ?').run(status, removedBy, Date.now(), id);
}

// Back in the queue goes to the bottom, same as in the Spotify playlist.
export function requeue(id) {
  const now = Date.now();
  db.prepare("UPDATE requests SET status = 'queued', removed_by = NULL, created_at = ?, updated_at = ? WHERE id = ?").run(now, now, id);
}

export function countQueued() {
  return db.prepare("SELECT COUNT(*) AS n FROM requests WHERE status = 'queued'").get().n;
}

export function listQueued() {
  return withRequesters(db.prepare("SELECT * FROM requests WHERE status = 'queued' ORDER BY created_at ASC").all());
}

export function listRecent(limit = 20) {
  return withRequesters(
    db.prepare("SELECT * FROM requests WHERE status IN ('played', 'removed') ORDER BY updated_at DESC LIMIT ?").all(limit),
  );
}

function withRequesters(rows) {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const placeholders = ids.map(() => '?').join(', ');
  const people = db
    .prepare(`SELECT request_id, name, created_at FROM requesters WHERE request_id IN (${placeholders}) ORDER BY created_at ASC`)
    .all(...ids);
  const byRequest = new Map();
  for (const p of people) {
    if (!byRequest.has(p.request_id)) byRequest.set(p.request_id, []);
    byRequest.get(p.request_id).push({ name: p.name, at: p.created_at });
  }
  return rows.map((r) => ({
    id: r.id,
    trackId: r.track_id,
    uri: r.track_uri,
    title: r.title,
    artists: r.artists,
    albumArt: r.album_art,
    durationMs: r.duration_ms,
    status: r.status,
    removedBy: r.removed_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    requesters: byRequest.get(r.id) ?? [],
  }));
}

// --- rate limiting --------------------------------------------------------

export function lastRequestAtByDevice(deviceId, since) {
  const row = db.prepare('SELECT MAX(created_at) AS t FROM requesters WHERE device_id = ? AND created_at > ?').get(deviceId, since);
  return row?.t ?? null;
}

export function requestTimesByIp(ip, since) {
  return db
    .prepare('SELECT created_at FROM requesters WHERE ip = ? AND created_at > ? ORDER BY created_at ASC')
    .all(ip, since)
    .map((r) => r.created_at);
}
