import { DatabaseSync } from 'node:sqlite';
import { closeSync, openSync, fstatSync, constants } from 'node:fs';

const day = 86_400_000;
const historyRetention = 365 * day;
const defaultModel = 'gpt-6.2-sol';

export function openStore(path, owner, now = Date.now) {
    const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    try {
        const file = fstatSync(fd);
        if (!file.isFile() || file.uid !== process.getuid() || (file.mode & 0o077)) {
            throw new Error('Conversation database must be private and owned by the agent');
        }
    } finally {
        closeSync(fd);
    }

    const db = new DatabaseSync(path);
    const run = (sql, ...args) => db.prepare(sql).run(...args);
    const get = (sql, ...args) => db.prepare(sql).get(...args);

    function transaction(action) {
        db.exec('BEGIN IMMEDIATE');
        try {
            const result = action();
            db.exec('COMMIT');
            return result;
        } catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    }

    function offset() {
        const settings = get('SELECT offset, received FROM settings');
        // Telegram can reseed IDs after a week without updates.
        return settings.received !== null && settings.received > now() - day ? settings.offset : undefined;
    }

    function prune() {
        run('DELETE FROM messages WHERE created < ?', now() - historyRetention);
        run('DELETE FROM sessions WHERE id != (SELECT session FROM settings) AND id NOT IN (SELECT session FROM messages)');
        run("DELETE FROM updates WHERE state NOT IN ('pending', 'running') AND received < ?", now() - 2 * day);
    }

    try {
        db.exec(`
            PRAGMA busy_timeout = 3000;
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = FULL;
            PRAGMA secure_delete = ON;
            CREATE TABLE IF NOT EXISTS sessions (
                id INTEGER PRIMARY KEY, model TEXT NOT NULL, created INTEGER NOT NULL
            ) STRICT;
            CREATE TABLE IF NOT EXISTS settings (
                id INTEGER PRIMARY KEY CHECK (id = 1), owner INTEGER NOT NULL,
                session INTEGER NOT NULL, offset INTEGER, received INTEGER
            ) STRICT;
            CREATE TABLE IF NOT EXISTS updates (
                seq INTEGER PRIMARY KEY, id INTEGER NOT NULL UNIQUE, received INTEGER NOT NULL, state TEXT NOT NULL,
                kind TEXT NOT NULL, body TEXT
            ) STRICT;
            CREATE TABLE IF NOT EXISTS messages (
                id INTEGER PRIMARY KEY, session INTEGER NOT NULL, model TEXT NOT NULL,
                role TEXT NOT NULL, content TEXT NOT NULL, created INTEGER NOT NULL
            ) STRICT;
        `);
        transaction(() => {
            const settings = get('SELECT owner FROM settings');
            if (!settings) {
                const session = run('INSERT INTO sessions (model, created) VALUES (?, ?)', defaultModel, now()).lastInsertRowid;
                run('INSERT INTO settings (id, owner, session) VALUES (1, ?, ?)', owner, session);
            } else if (settings.owner !== owner) {
                throw new Error('Conversation database belongs to a different owner');
            }
            run("UPDATE updates SET state = 'interrupted', body = NULL WHERE state = 'running'");
            prune();
        });
    } catch (error) {
        db.close();
        throw error;
    }

    return {
        close: () => db.close(),
        offset,
        ingest(id, kind, body, hasActiveGeneration) {
            return transaction(() => {
                run('UPDATE settings SET offset = ?, received = ? WHERE id = 1',
                    Math.max(id + 1, offset() ?? 0), now());
                if (!kind || get('SELECT 1 FROM updates WHERE id = ?', id)) return false;

                let state = 'pending';
                const stop = kind === 'stop' && hasActiveGeneration;
                if (stop) state = 'done';
                else if (get("SELECT count(*) AS count FROM updates WHERE state = 'pending' AND kind != 'busy'").count >= 8) {
                    kind = 'busy';
                    if (get("SELECT 1 FROM updates WHERE state = 'pending' AND kind = 'busy'")) state = 'dropped';
                }
                run('INSERT INTO updates (id, received, state, kind, body) VALUES (?, ?, ?, ?, ?)', id, now(), state, kind,
                    state === 'pending' && kind !== 'busy' ? body : null);
                return stop;
            });
        },
        take() {
            return transaction(() => {
                const job = get("SELECT id, kind, body FROM updates WHERE state = 'pending' ORDER BY seq LIMIT 1");
                if (job) run("UPDATE updates SET state = 'running' WHERE id = ?", job.id);
                return job;
            });
        },
        finish(id, state) {
            run('UPDATE updates SET state = ?, body = NULL WHERE id = ?', state, id);
        },
        queueLength: () => get("SELECT count(*) AS count FROM updates WHERE state = 'pending'").count,
        interruptedCount: () => get("SELECT count(*) AS count FROM updates WHERE state = 'interrupted'").count,
        session: () => get('SELECT sessions.id, model FROM sessions JOIN settings ON sessions.id = settings.session'),
        newSession(model) {
            transaction(() => {
                const result = run('INSERT INTO sessions (model, created) VALUES (?, ?)', model, now());
                run('UPDATE settings SET session = ? WHERE id = 1', result.lastInsertRowid);
            });
        },
        setModel: (session, model) => run('UPDATE sessions SET model = ? WHERE id = ?', model, session),
        context(session, prompt) {
            const rows = db.prepare(`
                SELECT role, substr(content, 1, 12000) AS content FROM messages
                WHERE session = ? AND created >= ? ORDER BY id DESC LIMIT 24
            `).all(session, now() - historyRetention);
            const input = [{ role: 'user', content: prompt }];
            let remaining = 24_000 - prompt.length;
            for (let index = 0; index + 1 < rows.length; index += 2) {
                const assistant = rows[index];
                const user = rows[index + 1];
                if (assistant.content.length + user.content.length > remaining) break;
                input.push(assistant, user);
                remaining -= assistant.content.length + user.content.length;
            }
            return input.reverse();
        },
        complete(job, session, reply) {
            transaction(() => {
                const created = now();
                for (const [role, content] of [['user', job.body], ['assistant', reply]]) {
                    run('INSERT INTO messages (session, model, role, content, created) VALUES (?, ?, ?, ?, ?)',
                        session.id, session.model, role, content, created);
                }
                run("UPDATE updates SET state = 'done', body = NULL WHERE id = ?", job.id);
            });
        },
        prune: () => transaction(prune),
    };
}
