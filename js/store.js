// The journal database: an SQLite file (via sql.js) held in memory while unlocked.

const SCHEMA_VERSION = 1;
let SQL = null;

export async function loadSqlite() {
  if (!SQL) SQL = await window.initSqlJs({ locateFile: (f) => `vendor/${f}` });
  return SQL;
}

export function uuid() {
  return crypto.randomUUID ? crypto.randomUUID()
    : ([1e7] + -1e3 + -4e3 + -8e3 + -1e11).replace(/[018]/g, (c) =>
      (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16));
}

export class Journal {
  constructor(db) {
    this.db = db;
    this.dirty = false;
    this.onChange = null;
  }

  static async create() {
    await loadSqlite();
    const j = new Journal(new SQL.Database());
    j.migrate();
    j.setMeta('created_at', String(Date.now()));
    j.dirty = true;
    return j;
  }

  static async fromBytes(bytes) {
    await loadSqlite();
    let db;
    try {
      db = new SQL.Database(bytes);
      db.exec('SELECT count(*) FROM sqlite_master');
    } catch {
      throw new Error('The decrypted data is not a valid journal database.');
    }
    const j = new Journal(db);
    j.migrate();
    return j;
  }

  migrate() {
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS blocks (
        id TEXT PRIMARY KEY,
        day TEXT NOT NULL,              -- YYYY-MM-DD
        pos REAL NOT NULL,              -- order within the day
        kind TEXT NOT NULL CHECK (kind IN ('md','ink','img')),
        content TEXT NOT NULL DEFAULT '', -- markdown, SVG, or JSON for images
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS blocks_day ON blocks(day, deleted, pos);
      CREATE TABLE IF NOT EXISTS images (
        id TEXT PRIMARY KEY,
        mime TEXT NOT NULL,
        data BLOB NOT NULL,
        width INTEGER, height INTEGER,
        created_at INTEGER NOT NULL
      );
    `);
    const v = Number(this.getMeta('schema_version') || 0);
    if (v < SCHEMA_VERSION) this.setMeta('schema_version', String(SCHEMA_VERSION));
  }

  touch() {
    this.dirty = true;
    if (this.onChange) this.onChange();
  }

  getMeta(key) {
    const r = this.one('SELECT value FROM meta WHERE key=?', [key]);
    return r ? r.value : null;
  }
  setMeta(key, value) {
    this.db.run('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [key, value]);
  }

  all(sql, params = []) {
    const st = this.db.prepare(sql);
    st.bind(params);
    const rows = [];
    while (st.step()) rows.push(st.getAsObject());
    st.free();
    return rows;
  }
  one(sql, params = []) { return this.all(sql, params)[0] || null; }

  // ---- blocks ----
  blocksForDay(day) {
    return this.all('SELECT * FROM blocks WHERE day=? AND deleted=0 ORDER BY pos, created_at', [day]);
  }

  addBlock(day, kind, content = '', pos = null) {
    if (pos === null) {
      const r = this.one('SELECT max(pos) AS m FROM blocks WHERE day=? AND deleted=0', [day]);
      pos = (r && r.m !== null ? r.m : 0) + 1;
    }
    const now = Date.now();
    const id = uuid();
    this.db.run('INSERT INTO blocks(id,day,pos,kind,content,created_at,updated_at) VALUES(?,?,?,?,?,?,?)',
      [id, day, pos, kind, content, now, now]);
    this.touch();
    return id;
  }

  updateBlock(id, content) {
    this.db.run('UPDATE blocks SET content=?, updated_at=? WHERE id=?', [content, Date.now(), id]);
    this.touch();
  }

  deleteBlock(id) {
    // Soft delete so the deletion survives merging with other copies.
    this.db.run("UPDATE blocks SET deleted=1, content='', updated_at=? WHERE id=?", [Date.now(), id]);
    this.touch();
  }

  moveBlock(id, dir) {
    const b = this.one('SELECT * FROM blocks WHERE id=?', [id]);
    if (!b) return;
    const list = this.blocksForDay(b.day);
    const i = list.findIndex((x) => x.id === id);
    const j = i + dir;
    if (j < 0 || j >= list.length) return;
    const now = Date.now();
    // Re-number the whole day so positions stay distinct.
    [list[i], list[j]] = [list[j], list[i]];
    list.forEach((x, k) => this.db.run('UPDATE blocks SET pos=?, updated_at=? WHERE id=?', [k + 1, now, x.id]));
    this.touch();
  }

  /** Days in a month that have any content: Set of 'YYYY-MM-DD'. */
  daysWithContent(yyyyMm) {
    const rows = this.all(
      "SELECT DISTINCT day FROM blocks WHERE deleted=0 AND content<>'' AND day LIKE ?", [`${yyyyMm}-%`]);
    return new Set(rows.map((r) => r.day));
  }

  allDays() {
    return this.all("SELECT day, count(*) AS n FROM blocks WHERE deleted=0 AND content<>'' GROUP BY day ORDER BY day DESC");
  }

  search(q) {
    const like = `%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
    return this.all(
      "SELECT day, content FROM blocks WHERE deleted=0 AND kind IN ('md','img') AND content LIKE ? ESCAPE '\\' ORDER BY day DESC LIMIT 200",
      [like]);
  }

  // ---- images ----
  addImage(mime, data, width, height) {
    const id = uuid();
    this.db.run('INSERT INTO images(id,mime,data,width,height,created_at) VALUES(?,?,?,?,?,?)',
      [id, mime, data, width, height, Date.now()]);
    this.touch();
    return id;
  }
  allImageIds() { return this.all('SELECT id FROM images').map((r) => r.id); }
  replaceImage(id, mime, data, width, height) {
    this.db.run('UPDATE images SET mime=?, data=?, width=?, height=? WHERE id=?', [mime, data, width, height, id]);
    this.touch();
  }
  getImage(id) {
    return this.one('SELECT id,mime,data,width,height FROM images WHERE id=?', [id]);
  }

  /** Remove images no live block refers to. Returns count removed. */
  removeUnusedImages() {
    const used = new Set();
    for (const r of this.all('SELECT kind, content FROM blocks WHERE deleted=0')) {
      for (const m of r.content.matchAll(/img:([0-9a-f-]{36})/g)) used.add(m[1]);
      if (r.kind === 'img') { try { used.add(JSON.parse(r.content).imageId); } catch { /* ignore */ } }
    }
    let n = 0;
    for (const { id } of this.all('SELECT id FROM images')) {
      if (!used.has(id)) { this.db.run('DELETE FROM images WHERE id=?', [id]); n++; }
    }
    if (n) { this.db.exec('VACUUM'); this.touch(); }
    return n;
  }

  /**
   * Merge another copy of the journal into this one.
   * For each block the most recently edited version wins (including deletions).
   */
  mergeFrom(other) {
    let blocks = 0, images = 0;
    this.db.exec('BEGIN');
    try {
      for (const b of other.all('SELECT * FROM blocks')) {
        const mine = this.one('SELECT updated_at FROM blocks WHERE id=?', [b.id]);
        if (!mine || b.updated_at > mine.updated_at) {
          this.db.run(`INSERT INTO blocks(id,day,pos,kind,content,created_at,updated_at,deleted)
            VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET day=excluded.day, pos=excluded.pos,
            kind=excluded.kind, content=excluded.content, updated_at=excluded.updated_at, deleted=excluded.deleted`,
          [b.id, b.day, b.pos, b.kind, b.content, b.created_at, b.updated_at, b.deleted]);
          blocks++;
        }
      }
      for (const im of other.all('SELECT * FROM images')) {
        if (!this.one('SELECT 1 AS x FROM images WHERE id=?', [im.id])) {
          this.db.run('INSERT INTO images(id,mime,data,width,height,created_at) VALUES(?,?,?,?,?,?)',
            [im.id, im.mime, im.data, im.width, im.height, im.created_at]);
          images++;
        }
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    if (blocks || images) this.touch();
    return { blocks, images };
  }

  /** True if this journal has edits or photos that `other` lacks. */
  hasChangesNotIn(other) {
    const theirs = new Map(other.all('SELECT id, updated_at FROM blocks').map((r) => [r.id, r.updated_at]));
    for (const b of this.all('SELECT id, updated_at FROM blocks')) {
      const t = theirs.get(b.id);
      if (t === undefined || b.updated_at > t) return true;
    }
    const theirImgs = new Set(other.all('SELECT id FROM images').map((r) => r.id));
    return this.all('SELECT id FROM images').some((r) => !theirImgs.has(r.id));
  }

  export() { return this.db.export(); }
  close() { try { this.db.close(); } catch { /* already closed */ } }
}
