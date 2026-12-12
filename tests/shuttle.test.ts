import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { issue } from "../src/office/archive.js";
import { board, issueShuttle, shuttleCards, verifyShuttle } from "../src/office/shuttle.js";
import { fixture, guide, prose } from "./fixtures.js";

function sharedGuide() {
  const settings = guide();
  // 甲组只够经过一条早关的路：步行必须恰好在 41 收路前走完。
  settings.links[0].windows = [{ from: 28, to: 41 }];
  settings.routes = [
    { route: "English", language: "en", first: 25, latest: 60, stops: ["Bridge", "Mill"] },
    { route: "RiverWalk", language: "base", first: 25, latest: 78, stops: ["Bridge", "Mill"] },
    { route: "FarmOnly", language: "base", first: 45, latest: 67, stops: ["Barn"] },
  ];
  return settings;
}

async function shared() {
  const f = await fixture();
  await f.json("guide.json", sharedGuide());
  const report = f.path("frozen.json");
  // 临时调班资料分块送到：逐字节读入的冻结结果不变。
  const frozen = await issue({ ...f.inputs, width: 1 }, 20, report);
  return { ...f, report, frozen };
}

function requestForm(checksum: string, shuttles: unknown[]) {
  return { format: "foldout-shuttle/1", report: checksum, shuttles };
}

test("two groups share the earliest departure that both can legally wait for", async t => {
  const f = await shared();
  t.after(f.close);
  assert.deepEqual(f.frozen.report.routes.map(row => [row.route, row.state, row.ribbon.at(-1)?.visit.to]), [
    ["English", "available", 56], ["FarmOnly", "available", 55], ["RiverWalk", "available", 56],
  ]);
  const request = f.path("shuttle.json");
  await f.json("shuttle.json", requestForm(f.frozen.checksum, [
    { shuttle: "Dusk", routes: ["English", "RiverWalk"], shifts: [{ from: 50, to: 56 }, { from: 58, to: 70 }] },
  ]));
  const saved = f.path("cards.json");
  const issued = await issueShuttle(f.report, request, saved);
  assert.deepEqual(issued.record.pending, []);
  const [group] = issued.record.shuttles;
  assert.equal(group.shuttle, "Dusk");
  assert.deepEqual(group.shift, { from: 58, to: 70 });
  // 真实接驳窗口：受甲组截止时间约束，乙组合法等候协调。
  assert.deepEqual(group.window, { from: 58, to: 61 });
  assert.deepEqual(group.routes, ["English", "RiverWalk"]);
  assert.deepEqual(group.cards.map(row => [row.route, row.ready, row.latest, row.coach === group.coach]), [
    ["English", 56, 60, true], ["RiverWalk", 56, 78, true],
  ]);
  // 同次备卡核到两条实际行程。
  assert.deepEqual(group.cards[0].stops.map(row => [row.stop, row.starts, row.ends]), [
    ["Bridge", 25, 35], ["Mill", 41, 56],
  ]);
  assert.deepEqual(group.cards[0].date, group.cards[1].date);
  // 拿其它班次的纸牌不应误当此时刻。
  assert.equal((await board(saved, "Dusk", "English", 55)).state, "outside_shift");
  assert.equal((await board(saved, "Dusk", "English", 58)).state, "available");
  assert.equal((await board(saved, "Dusk", "English", 60)).state, "available");
  assert.equal((await board(saved, "Dusk", "English", 61)).state, "outside_shift");
  assert.equal((await board(saved, "Dusk", "RiverWalk", 60)).state, "available");
  assert.equal((await board(saved, "Dusk", "FarmOnly", 58)).state, "not_issued");
  assert.equal((await board(saved, "Dusk", "Ghost", 58)).state, "not_issued");
  assert.equal((await verifyShuttle(f.report, request, saved)).verified, true);
  await assert.rejects(() => issueShuttle(f.report, request, saved), /EEXIST/);
});

test("groups that cannot reach one departure are not promised a window", async t => {
  const f = await shared();
  t.after(f.close);
  // 乙组可以等候到 78，甲组 60 之后无法再等：61 起的班次两组坐不到同一班。
  const request = f.path("late-only.json");
  await f.json("late-only.json", requestForm(f.frozen.checksum, [
    { shuttle: "Dusk", routes: ["English", "RiverWalk"], shifts: [{ from: 61, to: 78 }] },
  ]));
  const plan = await shuttleCards(f.report, request);
  assert.deepEqual(plan.shuttles, []);
  assert.deepEqual(plan.pending, [
    { shuttle: "Dusk", route: "English", reason: "no_common_window" },
    { shuttle: "Dusk", route: "RiverWalk", reason: "no_common_window" },
  ]);
});

test("a shared window is not pre-claimed while schedule material is incomplete", async t => {
  const f = await shared();
  t.after(f.close);
  await f.raw("river.wire", [...f.river, prose("Bridge", "base", 2, "桥面分段封闭，请留意。", 23)]);
  const lateReport = f.path("late.json");
  const late = await issue({ ...f.inputs, width: 1 }, 25, lateReport);
  assert.equal(late.report.routes[0].state, "needs_material");
  assert.equal(late.report.routes[0].issues[0].reason, "old_base");
  assert.equal(late.report.routes[1].state, "available");
  const request = f.path("shuttle.json");
  await f.json("shuttle.json", requestForm(late.checksum, [
    { shuttle: "Dusk", routes: ["English", "RiverWalk"], shifts: [{ from: 58, to: 70 }] },
  ]));
  const plan = await shuttleCards(lateReport, request);
  assert.deepEqual(plan.shuttles, []);
  assert.deepEqual(plan.pending, [
    { shuttle: "Dusk", route: "English", reason: "unavailable_route" },
    { shuttle: "Dusk", route: "RiverWalk", reason: "no_common_window" },
  ]);
});

test("one group holds at most one boarding card and unknown routes are reported", async t => {
  const f = await shared();
  t.after(f.close);
  const request = f.path("multi.json");
  await f.json("multi.json", requestForm(f.frozen.checksum, [
    { shuttle: "Alpha", routes: ["English", "RiverWalk"], shifts: [{ from: 58, to: 70 }] },
    { shuttle: "Beta", routes: ["English", "FarmOnly"], shifts: [{ from: 58, to: 70 }] },
    { shuttle: "Gamma", routes: ["FarmOnly", "Ghost"], shifts: [{ from: 58, to: 70 }] },
  ]));
  const plan = await shuttleCards(f.report, request);
  assert.deepEqual(plan.shuttles.map(row => row.shuttle), ["Alpha"]);
  assert.deepEqual(plan.pending, [
    { shuttle: "Beta", route: "English", reason: "requested_twice" },
    { shuttle: "Beta", route: "FarmOnly", reason: "no_common_window" },
    { shuttle: "Gamma", route: "FarmOnly", reason: "requested_twice" },
    { shuttle: "Gamma", route: "Ghost", reason: "unknown_route" },
  ]);
});

test("shuttle requests are validated and a changed shift cannot reproduce the archive", async t => {
  const f = await shared();
  t.after(f.close);
  const request = f.path("shuttle.json");
  await f.json("shuttle.json", requestForm(f.frozen.checksum, [
    { shuttle: "Dusk", routes: ["English", "RiverWalk"], shifts: [{ from: 58, to: 70 }] },
  ]));
  const saved = f.path("cards.json");
  await issueShuttle(f.report, request, saved);
  await f.json("shuttle.json", requestForm(f.frozen.checksum, [
    { shuttle: "Dusk", routes: ["English", "RiverWalk"], shifts: [{ from: 57, to: 70 }] },
  ]));
  await assert.rejects(() => verifyShuttle(f.report, request, saved), /do not reproduce/);
  await f.json("shuttle.json", requestForm("0".repeat(64), [
    { shuttle: "Dusk", routes: ["English", "RiverWalk"], shifts: [{ from: 58, to: 70 }] },
  ]));
  await assert.rejects(() => shuttleCards(f.report, request), /referenced foldout/);
  await f.json("shuttle.json", requestForm(f.frozen.checksum, [
    { shuttle: "Solo", routes: ["English"], shifts: [{ from: 58, to: 70 }] },
  ]));
  await assert.rejects(() => shuttleCards(f.report, request), /at least two/);
  await f.json("shuttle.json", requestForm(f.frozen.checksum, [
    { shuttle: "Overlap", routes: ["English", "RiverWalk"], shifts: [{ from: 50, to: 60 }, { from: 59, to: 70 }] },
  ]));
  await assert.rejects(() => shuttleCards(f.report, request), /overlapping/);
  await f.json("shuttle.json", requestForm(f.frozen.checksum, [
    { shuttle: "Empty", routes: ["English", "RiverWalk"], shifts: [] },
  ]));
  await assert.rejects(() => shuttleCards(f.report, request), /empty or overlapping/);
});

test("CLI prepares shared boarding cards and checks a presented card", async t => {
  const f = await shared();
  t.after(f.close);
  const request = f.path("shuttle.json");
  await f.json("shuttle.json", requestForm(f.frozen.checksum, [
    { shuttle: "Dusk", routes: ["English", "RiverWalk"], shifts: [{ from: 58, to: 70 }] },
  ]));
  const saved = f.path("cards.json");
  const run = (...argv: string[]) => spawnSync(process.execPath, ["dist/src/cli.js", ...argv], { encoding: "utf8" });
  const issued = run("issue-shuttle", "--report", f.report, "--request", request, "--out", saved);
  assert.equal(issued.status, 0, issued.stderr);
  const plan = run("shuttle", "--report", f.report, "--request", request);
  assert.equal(plan.status, 0, plan.stderr);
  assert.deepEqual(JSON.parse(plan.stdout).shuttles[0].window, { from: 58, to: 61 });
  const checked = run("board", "--archive", saved, "--shuttle", "Dusk", "--route", "English", "--at", "60");
  assert.equal(checked.status, 0, checked.stderr);
  assert.equal(JSON.parse(checked.stdout).state, "available");
  const wrong = run("board", "--archive", saved, "--shuttle", "Dusk", "--route", "English", "--at", "61");
  assert.equal(wrong.status, 0, wrong.stderr);
  assert.equal(JSON.parse(wrong.stdout).state, "outside_shift");
  const verified = run("verify-shuttle", "--report", f.report, "--request", request, "--archive", saved);
  assert.equal(verified.status, 0, verified.stderr);
});
