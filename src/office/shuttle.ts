import { byTime, fields, id, interval, list, natural, order, unique, type Interval } from "../values.js";
import { readJson } from "../files.js";
import { fingerprint, readIssue, writeOnce } from "./archive.js";

type Review = Awaited<ReturnType<typeof readIssue>>;
type Route = Review["report"]["routes"][number];
export interface ShuttleCard {
  shuttle: string;
  route: string;
  language: string;
  date: Interval;
  shift: Interval;
  coach: string;
  ready: number;
  latest: number;
  expires: number;
  stops: Array<{ stop: string; starts: number; ends: number }>;
}
export interface Boarding {
  shuttle: string;
  coach: string;
  shift: Interval;
  window: Interval;
  routes: string[];
  cards: ShuttleCard[];
}
type Pending = {
  shuttle: string;
  route: string;
  reason: "unknown_route" | "unavailable_route" | "no_common_window" | "requested_twice";
};

function plan(value: unknown) {
  const row = fields(value, ["shuttle", "routes", "shifts"], "shuttle plan");
  const routes = list(row.routes, 60, part => id(part, "shared route"));
  if (routes.length < 2 || new Set(routes).size !== routes.length) {
    throw new Error("a shared shuttle needs at least two distinct routes");
  }
  const shifts = list(row.shifts, 200, part => {
    const span = fields(part, ["from", "to"], "departure window");
    return interval(span.from, span.to, "departure window");
  }).sort(byTime);
  if (shifts.length === 0 || shifts.some((item, index) => index > 0 && shifts[index - 1].to > item.from)) {
    throw new Error("departure windows are empty or overlapping");
  }
  return { shuttle: id(row.shuttle, "shuttle"), routes, shifts };
}

function sharedWindow(shifts: Interval[], parties: Array<{ ready: number; latest: number }>) {
  const ready = Math.max(...parties.map(row => row.ready));
  const latest = Math.min(...parties.map(row => row.latest));
  for (const shift of shifts) {
    const from = Math.max(shift.from, ready);
    const to = Math.min(shift.to, latest + 1);
    if (from < to) {
      return { shift, window: { from, to } };
    }
  }
  return null;
}

export async function shuttleCards(report: string, requested: string) {
  const [review, input] = await Promise.all([readIssue(report), readJson(requested)]);
  const row = fields(input, ["format", "report", "shuttles"], "shuttle request");
  if (row.format !== "foldout-shuttle/1" || row.report !== review.checksum) {
    throw new Error("shuttle cards require the referenced foldout");
  }
  const plans = list(row.shuttles, 150, plan).sort((a, b) => order(a.shuttle, b.shuttle));
  unique(plans, entry => entry.shuttle, "shuttle");
  const routes = new Map(review.report.routes.map(row => [row.route, row]));
  const once = new Set<string>();
  const shuttles: Boarding[] = [];
  const pending: Pending[] = [];
  for (const item of plans) {
    const parties: Array<{ name: string; route: Route }> = [];
    const blocked: Pending[] = [];
    for (const name of item.routes) {
      const route = routes.get(name);
      const entry = { shuttle: item.shuttle, route: name };
      if (once.has(name)) {
        blocked.push({ ...entry, reason: "requested_twice" });
      } else if (!route) {
        blocked.push({ ...entry, reason: "unknown_route" });
      } else if (route.state !== "available" || route.ribbon.length === 0) {
        blocked.push({ ...entry, reason: "unavailable_route" });
      } else {
        parties.push({ name, route });
      }
      once.add(name);
    }
    parties.sort((a, b) => order(a.name, b.name));
    const fit = blocked.length === 0 ? sharedWindow(item.shifts, parties.map(({ route }) => ({
      ready: route.ribbon.at(-1)!.visit.to,
      latest: route.requested.to,
    }))) : null;
    if (!fit) {
      pending.push(...blocked, ...parties.map(({ name }) =>
        ({ shuttle: item.shuttle, route: name, reason: "no_common_window" as const })));
      continue;
    }
    const coach = fingerprint({ guide: review.checksum, shuttle: item.shuttle, shift: fit.shift,
      routes: parties.map(row => row.name) });
    const cards: ShuttleCard[] = parties.map(({ name, route }) => ({
      shuttle: item.shuttle, route: name, language: route.language, date: fit.window, shift: fit.shift, coach,
      ready: route.ribbon.at(-1)!.visit.to, latest: route.requested.to, expires: fit.window.to,
      stops: route.ribbon.map(stop => ({ stop: stop.stop, starts: stop.visit.from, ends: stop.visit.to })),
    }));
    shuttles.push({ shuttle: item.shuttle, coach, shift: fit.shift, window: fit.window,
      routes: parties.map(row => row.name), cards });
  }
  return { format: "foldout-shuttle-cards/1", guide: review.checksum, request: fingerprint(input), shuttles, pending };
}

export async function issueShuttle(report: string, requested: string, output: string) {
  const record = await shuttleCards(report, requested);
  const envelope = { checksum: fingerprint(record), record };
  await writeOnce(output, envelope);
  return envelope;
}

export async function verifyShuttle(report: string, requested: string, archive: string) {
  const stored = fields(await readJson(archive), ["checksum", "record"], "shuttle issue");
  if (fingerprint(stored.record) !== stored.checksum ||
      fingerprint(await shuttleCards(report, requested)) !== stored.checksum) {
    throw new Error("shuttle materials do not reproduce that issue");
  }
  return { verified: true, checksum: stored.checksum };
}

export async function board(archive: string, shuttle: string, route: string, at: number) {
  const document = fields(await readJson(archive), ["checksum", "record"], "shuttle archive");
  const body = fields(document.record, ["format", "guide", "request", "shuttles", "pending"], "archived shuttle cards");
  if (body.format !== "foldout-shuttle-cards/1" || fingerprint(body) !== document.checksum) {
    throw new Error("invalid shuttle archive");
  }
  natural(at, "boarding minute");
  const shuttles = list(body.shuttles, 75000, value => value as Boarding);
  const card = shuttles.find(row => row.shuttle === shuttle)?.cards.find(row => row.route === route);
  if (!card) {
    return { state: "not_issued", shuttle, route };
  }
  if (at < card.date.from || at >= card.date.to) {
    return { state: "outside_shift", shuttle, route, date: card.date };
  }
  return { state: "available", card };
}
