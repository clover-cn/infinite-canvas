import { randomUUID } from "node:crypto";

export async function initializeAnnouncement(pool) {
    await pool.query(`
        CREATE TABLE IF NOT EXISTS cloud_announcement (
            singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
            id uuid NOT NULL,
            title text NOT NULL,
            content text NOT NULL,
            published_at timestamptz
        )
    `);
}

export async function readAnnouncement(pool) {
    const { rows } = await pool.query(`
        SELECT id, title, content, published_at AS "publishedAt" FROM cloud_announcement WHERE singleton
    `);
    return rows[0] ?? null;
}

export async function publishAnnouncement(pool, { title, content }) {
    const { rows } = await pool.query(`
        INSERT INTO cloud_announcement (id, title, content, published_at) VALUES ($1, $2, $3, now())
        ON CONFLICT (singleton) DO UPDATE SET
            id = EXCLUDED.id, title = EXCLUDED.title, content = EXCLUDED.content, published_at = EXCLUDED.published_at
        RETURNING id, title, content, published_at AS "publishedAt"
    `, [randomUUID(), title, content]);
    return rows[0];
}

export async function withdrawAnnouncement(pool, id) {
    const { rows } = await pool.query(`
        UPDATE cloud_announcement SET published_at = NULL WHERE singleton AND id::text = $1
        RETURNING id, title, content, published_at AS "publishedAt"
    `, [id]);
    return rows[0] ?? null;
}
