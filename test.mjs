// Run `npm run dev` first, then `npm test` in another terminal.
import assert from "node:assert/strict";

const base = "http://localhost:8787/api/";
const host = `Bearer ${encodeURIComponent(process.env.ADMIN_PASSWORD)}`;
const call = async (method, path, body, auth = host) => {
  const res = await fetch(base + path, { method, headers: auth ? { Authorization: auth } : {}, body: body && JSON.stringify(body) });
  return { status: res.status, data: await res.json() };
};
const tag = crypto.randomUUID();
const find = async (name) => (await call("GET", "people")).data.find((p) => p.name === name + tag);

await call("POST", "people", { name: "Jason" + tag });
await call("POST", "people", { name: "Jackson" + tag });
let jason = await find("Jason");
const jackson = await find("Jackson");
try {
  await call("POST", `people/${jason.id}/tasks`, { text: "jason task" });
  await call("POST", `people/${jackson.id}/tasks`, { text: "jackson secret" });
  jason = await find("Jason");
  const task = jason.tasks[0];

  // Jason's link shows only Jason's list, and gives away nobody's token.
  const view = await call("GET", `view/${jason.token}`, undefined, null);
  assert.deepEqual(view.data, { name: jason.name, tasks: [task] });

  // IDs and guesses are not links.
  for (const guess of [jackson.id, "nope", "%25"]) assert.equal((await call("GET", `view/${guess}`, undefined, null)).status, 404);

  // Nothing else works without the password, including with a share token.
  for (const auth of [null, "Bearer ", "Bearer wrong", `Bearer ${jason.token}`]) {
    for (const [method, path] of [["GET", "people"], ["POST", "people"], ["DELETE", `people/${jackson.id}`],
      ["POST", `people/${jason.id}/tasks`], ["PATCH", `tasks/${task.id}`], ["DELETE", `tasks/${task.id}`]]) {
      assert.equal((await call(method, path, method === "GET" ? undefined : { name: "x", text: "x", done: true }, auth)).status, 401);
    }
  }

  assert.equal((await call("PATCH", `tasks/${task.id}`, { done: true })).status, 200);
  assert.equal((await call("GET", `view/${jason.token}`, undefined, null)).data.tasks[0].done, 1);
  assert.equal((await call("PATCH", `tasks/${task.id}`, { text: " edited " })).status, 200);
  assert.deepEqual((await call("GET", `view/${jason.token}`, undefined, null)).data.tasks, [{ id: task.id, text: "edited", done: 1, pending: 0, description: "", due: null, started: 0 }]);
  assert.equal((await call("PATCH", `tasks/${task.id}`, { text: "  " })).status, 400);
  assert.equal((await call("PATCH", "tasks/999999999", { text: "x" })).status, 404);
  assert.equal((await find("Jackson")).tasks[0].text, "jackson secret");
  assert.equal((await call("POST", `people/${jason.id}/tasks`, { text: "  " })).status, 400);
  assert.equal((await call("POST", "people/999999999/tasks", { text: "x" })).status, 404);

  // Descriptions keep line breaks, can be cleared, and only the host can write them.
  const describe = (description, auth) => call("PATCH", `tasks/${task.id}`, { description }, auth);
  const seen = async () => (await call("GET", `view/${jason.token}`, undefined, null)).data.tasks[0];
  assert.equal((await describe(" line 1\nline 2 ")).status, 200);
  assert.deepEqual(await seen(), { id: task.id, text: "edited", done: 1, pending: 0, description: "line 1\nline 2", due: null, started: 0 });
  assert.equal((await describe("hacked", `Bearer ${jason.token}`)).status, 401);
  for (const bad of [5, null, "x".repeat(5001)]) assert.equal((await describe(bad)).status, 400);
  assert.equal((await seen()).description, "line 1\nline 2");
  assert.equal((await describe("")).status, 200);
  assert.equal((await seen()).description, "");

  // A due date is optional, and only the host can set or remove it.
  const setDue = (due, auth) => call("PATCH", `tasks/${task.id}`, { due }, auth);
  const due = Date.UTC(2030, 0, 2, 9, 30);
  assert.equal((await setDue(due)).status, 200);
  assert.equal((await seen()).due, due);
  assert.equal((await setDue(null, `Bearer ${jason.token}`)).status, 401);
  for (const bad of ["2030-01-02", 1.5, 0, -1, 1e17, false]) assert.equal((await setDue(bad)).status, 400);
  assert.equal((await seen()).due, due);
  assert.equal((await setDue(null)).status, 200);
  assert.equal((await seen()).due, null);

  // Only the host can mark a task as in progress.
  const setStarted = (started, auth) => call("PATCH", `tasks/${task.id}`, { started }, auth);
  assert.equal((await setStarted(true)).status, 200);
  assert.equal((await seen()).started, 1);
  assert.equal((await setStarted(false, `Bearer ${jason.token}`)).status, 401);
  assert.equal((await setStarted("no")).status, 400);
  assert.equal((await seen()).started, 1);
  assert.equal((await setStarted(false)).status, 200);
  assert.equal((await seen()).started, 0);

  // Jason can add to his own list only, and it waits for the host.
  const suggest = (token, text) => call("POST", `view/${token}`, { text, pending: 0, done: true }, null);
  assert.equal((await suggest(jason.token, " from jason ")).status, 200);
  const added = (await call("GET", `view/${jason.token}`, undefined, null)).data.tasks.at(-1);
  assert.deepEqual(added, { id: added.id, text: "from jason", done: 0, pending: 1, description: "", due: null, started: 0 });
  assert.equal((await find("Jackson")).tasks.length, 1);
  assert.equal((await suggest(jason.token, "  ")).status, 400);
  assert.equal((await suggest("nope", "x")).status, 404);
  for (const auth of [null, `Bearer ${jason.token}`]) assert.equal((await call("PATCH", `tasks/${added.id}`, { pending: false }, auth)).status, 401);
  for (let i = 1; i < 50; i++) assert.equal((await suggest(jason.token, `task ${i}`)).status, 200);
  assert.equal((await suggest(jason.token, "one too many")).status, 409);
  assert.equal((await call("PATCH", `tasks/${added.id}`, { pending: false })).status, 200);
  assert.equal((await find("Jason")).tasks.find((t) => t.id === added.id).pending, 0);
  assert.equal((await suggest(jason.token, "room again")).status, 200);

  // Deleting a person kills their link and leaves the other list alone.
  await call("DELETE", `people/${jason.id}`);
  assert.equal((await call("GET", `view/${jason.token}`, undefined, null)).status, 404);
  assert.equal((await find("Jackson")).tasks.length, 1);
} finally {
  await call("DELETE", `people/${jason.id}`);
  await call("DELETE", `people/${jackson.id}`);
}
console.log("All checks passed");
