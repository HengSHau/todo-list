import { DurableObject } from "cloudflare:workers";

const MAX_PENDING = 50;
const MAX_DUE = Date.UTC(9999, 11, 31);

const json = (data, status = 200) =>
  Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

async function isHost(request, env) {
  if (!env.ADMIN_PASSWORD) return false;
  const sha = (s) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  // Header values are Latin-1 only, so the page URI-encodes the password.
  const expected = `Bearer ${encodeURIComponent(env.ADMIN_PASSWORD)}`;
  const given = request.headers.get("Authorization") ?? "";
  return crypto.subtle.timingSafeEqual(await sha(given), await sha(expected));
}

const cleanText = (value, max) => {
  const text = typeof value === "string" ? value.trim() : "";
  return text && text.length <= max ? text : null;
};

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    const [, , resource, id, sub] = pathname.split("/");
    const todos = env.TODOS.getByName("main");
    const route = `${request.method} ${resource}${id ? "/:id" : ""}${sub ? `/${sub}` : ""}`;

    // The only two routes that work without the host password.
    if (route === "GET view/:id") {
      const list = await todos.view(id);
      return list ? json(list) : json({ error: "List not found" }, 404);
    }

    if (route === "POST view/:id") {
      const text = cleanText((await request.json().catch(() => null))?.text, 1000);
      if (!text) return json({ error: "Task must be 1-1000 characters" }, 400);
      const result = await todos.suggest(id, text);
      if (result === "full") return json({ error: "Too many tasks are waiting for approval" }, 409);
      return result ? json({ ok: true }) : json({ error: "List not found" }, 404);
    }

    if (!(await isHost(request, env))) return json({ error: "Wrong password" }, 401);

    const body = (await request.json().catch(() => null)) ?? {};
    let found;
    switch (route) {
      case "GET people":
        return json(await todos.all());
      case "POST people": {
        const name = cleanText(body.name, 100);
        if (!name) return json({ error: "Name must be 1-100 characters" }, 400);
        found = await todos.addPerson(name);
        break;
      }
      case "DELETE people/:id":
        found = await todos.deletePerson(id);
        break;
      case "POST people/:id/tasks": {
        const text = cleanText(body.text, 1000);
        if (!text) return json({ error: "Task must be 1-1000 characters" }, 400);
        found = await todos.addTask(id, text);
        break;
      }
      case "PATCH tasks/:id":
        if (body.text !== undefined) {
          const text = cleanText(body.text, 1000);
          if (!text) return json({ error: "Task must be 1-1000 characters" }, 400);
          found = await todos.editTask(id, text);
          break;
        }
        if (body.description !== undefined) {
          if (typeof body.description !== "string" || body.description.length > 5000) {
            return json({ error: "Description must be at most 5000 characters" }, 400);
          }
          found = await todos.describe(id, body.description.trim());
          break;
        }
        if (body.due !== undefined) {
          if (body.due !== null && !(Number.isInteger(body.due) && body.due > 0 && body.due <= MAX_DUE)) {
            return json({ error: "That due date is not valid" }, 400);
          }
          found = await todos.setDue(id, body.due);
          break;
        }
        if (typeof body.started === "boolean") {
          found = await todos.setStarted(id, body.started);
          break;
        }
        if (body.pending === false) {
          found = await todos.approve(id);
          break;
        }
        if (typeof body.done !== "boolean") return json({ error: "done must be true or false" }, 400);
        found = await todos.setDone(id, body.done);
        break;
      case "DELETE tasks/:id":
        found = await todos.deleteTask(id);
        break;
    }
    return found ? json({ ok: true }) : json({ error: "Not found" }, 404);
  },
};

export class Todos extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS people (id INTEGER PRIMARY KEY, name TEXT NOT NULL, token TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS tasks (id INTEGER PRIMARY KEY, person_id INTEGER NOT NULL, text TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS tasks_person ON tasks (person_id);
    `);
    // Columns added after the first release, which older databases lack.
    const columns = this.sql.exec("PRAGMA table_info(tasks)").toArray().map((column) => column.name);
    if (!columns.includes("pending")) this.sql.exec("ALTER TABLE tasks ADD COLUMN pending INTEGER NOT NULL DEFAULT 0");
    if (!columns.includes("description")) this.sql.exec("ALTER TABLE tasks ADD COLUMN description TEXT NOT NULL DEFAULT ''");
    // Milliseconds since 1970, so each viewer sees the deadline in their own time zone.
    if (!columns.includes("due")) this.sql.exec("ALTER TABLE tasks ADD COLUMN due INTEGER");
    if (!columns.includes("started")) this.sql.exec("ALTER TABLE tasks ADD COLUMN started INTEGER NOT NULL DEFAULT 0");
  }

  tasks(personId) {
    return this.sql.exec("SELECT id, text, done, pending, description, due, started FROM tasks WHERE person_id = ? ORDER BY id", personId).toArray();
  }

  view(token) {
    const [person] = this.sql.exec("SELECT id, name FROM people WHERE token = ?", token).toArray();
    return person && { name: person.name, tasks: this.tasks(person.id) };
  }

  all() {
    return this.sql.exec("SELECT id, name, token FROM people ORDER BY id").toArray()
      .map((person) => ({ ...person, tasks: this.tasks(person.id) }));
  }

  changed(query, ...params) {
    return this.sql.exec(`${query} RETURNING id`, ...params).toArray().length > 0;
  }

  addPerson(name) {
    return this.changed("INSERT INTO people (name, token) VALUES (?, ?)", name, crypto.randomUUID());
  }

  deletePerson(id) {
    this.sql.exec("DELETE FROM tasks WHERE person_id = ?", id);
    return this.changed("DELETE FROM people WHERE id = ?", id);
  }

  addTask(personId, text) {
    return this.changed("INSERT INTO tasks (person_id, text) SELECT id, ? FROM people WHERE id = ?", text, personId);
  }

  // Anyone with a link can call this, so the number waiting is capped.
  suggest(token, text) {
    const [person] = this.sql.exec("SELECT id FROM people WHERE token = ?", token).toArray();
    if (!person) return null;
    if (this.tasks(person.id).filter((task) => task.pending).length >= MAX_PENDING) return "full";
    return this.changed("INSERT INTO tasks (person_id, text, pending) VALUES (?, ?, 1)", person.id, text);
  }

  approve(id) {
    return this.changed("UPDATE tasks SET pending = 0 WHERE id = ?", id);
  }

  setDone(id, done) {
    return this.changed("UPDATE tasks SET done = ? WHERE id = ?", done ? 1 : 0, id);
  }

  setStarted(id, started) {
    return this.changed("UPDATE tasks SET started = ? WHERE id = ?", started ? 1 : 0, id);
  }

  editTask(id, text) {
    return this.changed("UPDATE tasks SET text = ? WHERE id = ?", text, id);
  }

  describe(id, description) {
    return this.changed("UPDATE tasks SET description = ? WHERE id = ?", description, id);
  }

  setDue(id, due) {
    return this.changed("UPDATE tasks SET due = ? WHERE id = ?", due, id);
  }

  deleteTask(id) {
    return this.changed("DELETE FROM tasks WHERE id = ?", id);
  }
}
