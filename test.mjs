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
  assert.deepEqual((await call("GET", `view/${jason.token}`, undefined, null)).data.tasks, [{ id: task.id, text: "edited", done: 1 }]);
  assert.equal((await call("PATCH", `tasks/${task.id}`, { text: "  " })).status, 400);
  assert.equal((await call("PATCH", "tasks/999999999", { text: "x" })).status, 404);
  assert.equal((await find("Jackson")).tasks[0].text, "jackson secret");
  assert.equal((await call("POST", `people/${jason.id}/tasks`, { text: "  " })).status, 400);
  assert.equal((await call("POST", "people/999999999/tasks", { text: "x" })).status, 404);

  // Deleting a person kills their link and leaves the other list alone.
  await call("DELETE", `people/${jason.id}`);
  assert.equal((await call("GET", `view/${jason.token}`, undefined, null)).status, 404);
  assert.equal((await find("Jackson")).tasks.length, 1);
} finally {
  await call("DELETE", `people/${jason.id}`);
  await call("DELETE", `people/${jackson.id}`);
}
console.log("All checks passed");
