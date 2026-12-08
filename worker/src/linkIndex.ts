import type { LinkIndex } from "./setup";

export function d1LinkIndex(db: D1Database, now: () => number = Date.now): LinkIndex {
  return {
    async get(key) {
      const row = await db.prepare("SELECT label FROM link_index WHERE key = ?1 AND expires > ?2").bind(key, now()).first<{ label: string }>();
      return row?.label ?? null;
    },
    async put(key, value, options) {
      const at = now();
      await db.batch([
        db.prepare("DELETE FROM link_index WHERE expires <= ?1").bind(at),
        db.prepare("INSERT INTO link_index (key, label, expires) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET label = excluded.label, expires = excluded.expires")
          .bind(key, value, at + options.expirationTtl * 1000),
      ]);
    },
    async delete(key) {
      await db.prepare("DELETE FROM link_index WHERE key = ?1").bind(key).run();
    },
  };
}
