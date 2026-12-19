// lelegoreng3 — battle.training Armor controller (Season 3)
// Strategy: objective-first. APCs rush and hold control points (2x capture),
// MBT escorts and focus-fires, scout spots and contests. Movement follows
// Dijkstra distance fields precomputed in hello() over passable terrain, so
// hulls route around water/ruins/buildings instead of grinding on them.
// Combat: focus the weakest visible enemy, lead moving targets, keep
// standoff range for fragile hulls, dodge incoming artillery.

const FP = 65536;
const FULL = 4096;

let rules, map, side, objectives0;
let fields = [];        // per-objective distance fields (tiles, float)
let centerField = null;
let spawn = null;
let memory = new Map(); // enemy id -> {x,y,kind,heading,speed,tick}
let tickNow = 0;

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function tileOf(x, y) { return [Math.floor(x / FP), Math.floor(y / FP)]; }
function passableTile(tx, ty) {
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  return (rules.terrainSpeed[map.terrain[ty * map.width + tx]] ?? 0) > 0;
}

// Distance field from a target tile (Dial's algorithm, integer costs):
// roads cheap, forest dear, tiles hugging obstacles penalised for hull clearance.
let clearCost = null;
function buildClearance() {
  const W = map.width, H = map.height;
  clearCost = new Int16Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    let c = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++)
      if (!passableTile(x + dx, y + dy)) c += 4;
    clearCost[y * W + x] = c;
  }
}
function makeField(gx, gy) {
  const W = map.width, H = map.height;
  const field = new Float64Array(W * H).fill(Infinity);
  let goal = null;
  for (let r = 0; r < 12 && !goal; r++) {
    for (let dy = -r; dy <= r && !goal; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        if (passableTile(gx + dx, gy + dy)) { goal = [gx + dx, gy + dy]; break; }
      }
    }
  }
  if (!goal) return field;
  const MAXD = 20000;
  const buckets = new Array(MAXD + 1);
  const gi = goal[1] * W + goal[0];
  field[gi] = 0;
  buckets[0] = [gi];
  let remaining = 1;
  for (let d = 0; d <= MAXD && remaining > 0; d++) {
    const bucket = buckets[d];
    if (!bucket) continue;
    while (bucket.length) {
      const i = bucket.pop(); remaining--;
      if (field[i] < d) continue;
      const x = i % W, y = (i / W) | 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const nx = x + dx, ny = y + dy;
        if (!passableTile(nx, ny)) continue;
        const sp = (rules.terrainSpeed[map.terrain[ny * W + nx]] ?? FP) / FP;
        const step = Math.round(((dx && dy) ? 14 : 10) / Math.max(sp, 0.2)) + clearCost[ny * W + nx];
        const nd = d + step;
        if (nd > MAXD) continue;
        const ni = ny * W + nx;
        if (nd < field[ni]) {
          field[ni] = nd;
          (buckets[nd] || (buckets[nd] = [])).push(ni);
          remaining++;
        }
      }
    }
  }
  return field;
}

// heading that descends the field fastest, looking a couple of tiles ahead
function fieldHeading(field, x, y) {
  const W = map.width;
  const [tx, ty] = tileOf(x, y);
  let best = null, bestVal = Infinity;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    if (!dx && !dy) continue;
    const nx = tx + dx, ny = ty + dy;
    if (nx < 0 || ny < 0 || nx >= W || ny >= map.height) continue;
    const v = field[ny * W + nx];
    if (v < bestVal) { bestVal = v; best = [nx * FP + FP / 2, ny * FP + FP / 2]; }
  }
  return best ? angleTo(x, y, best[0], best[1]) : null;
}
function fieldDist(field, x, y) {
  const [tx, ty] = tileOf(x, y);
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return Infinity;
  return field[ty * map.width + tx];
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    const pick = ["mbt", "mbt", "apc"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },

  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    objectives0 = h.objectives || [];
    buildClearance();
    fields = objectives0.map(o => { const [tx, ty] = tileOf(o.x, o.y); return makeField(tx, ty); });
    centerField = fields.length ? fields[0] : makeField(Math.floor(map.width / 2), Math.floor(map.height / 2));
    const sp = map.spawns && map.spawns[side];
    spawn = sp ? [sp[0] * FP + FP / 2, sp[1] * FP + FP / 2] : null;
    memory = new Map();
  },

  tick(o) {
    tickNow = o.tick;
    const mine = o.units.filter(u => u.alive);
    const contacts = o.contacts || [];
    for (const c of contacts) memory.set(c.id, { x: c.x, y: c.y, kind: c.kind, heading: c.heading, speed: c.speed, tick: o.tick });
    for (const [id, m] of memory) if (o.tick - m.tick > 400) memory.delete(id);

    const objs = o.objectives || objectives0;
    // assignment: sort objectives by weight desc; APCs take the heaviest ones,
    // MBT supports the heaviest contested/nearest fight, scout takes the rest.
    const objOrder = objs.map((ob, i) => i).sort((a, b) => (objs[b].weight - objs[a].weight));
    const apcs = mine.filter(u => u.kind === "apc");
    const assigned = new Map(); // unit id -> objective index
    apcs.forEach((u, i) => { if (objOrder.length) assigned.set(u.id, objOrder[Math.min(i, objOrder.length - 1)]); });

    const orders = [];
    for (const u of mine) {
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      const gun = spec.gun;
      const hasGun = gun && gun.mode === "direct";

      // --- target selection: weakest visible enemy we can plausibly hurt ---
      let target = null, targetScore = -Infinity;
      for (const c of contacts) {
        const d = dist(u.x, u.y, c.x, c.y);
        const inRange = hasGun && d <= gun.maxRange * 1.15;
        const hpFrac = (c.hpFrac ?? FP) / FP;
        let s = (1 - hpFrac) * 3 - d / FP / 40;
        if (c.kind === "drone" && gun.antiAir) s += 1.5;
        if (c.kind === "mbt") s += 0.4;
        if (inRange) s += 2;
        if (s > targetScore) { targetScore = s; target = c; }
      }
      const tDist = target ? dist(u.x, u.y, target.x, target.y) : Infinity;

      // --- decide goal point / field ---
      let goalField = null, goalPoint = null, holdHere = false;
      const myObjIdx = assigned.get(u.id);
      const insideObj = objs.findIndex(ob => dist(u.x, u.y, ob.x, ob.y) <= ob.radius * 0.8);

      if (u.kind === "apc" && myObjIdx !== undefined) {
        const ob = objs[myObjIdx];
        if (dist(u.x, u.y, ob.x, ob.y) <= ob.radius * 0.7) holdHere = true;
        else { goalField = fields[myObjIdx]; goalPoint = [ob.x, ob.y]; }
      } else if (u.kind === "mbt") {
        // escort: stay near the heaviest objective we don't securely hold, or hunt contacts
        const fightObj = objOrder.find(i => objs[i].owner !== side || objs[i].state === "contested");
        if (target && tDist <= gun.maxRange * 1.3) holdHere = tDist <= gun.maxRange * 0.85;
        else if (fightObj !== undefined) { goalField = fields[fightObj]; goalPoint = [objs[fightObj].x, objs[fightObj].y]; }
        else if (objOrder.length) { goalField = fields[objOrder[0]]; goalPoint = [objs[objOrder[0]].x, objs[objOrder[0]].y]; }
      } else if (u.kind === "scout") {
        // scout: contest an objective nobody of ours is on, else shadow contacts
        const free = objOrder.find(i => !mine.some(m => m.id !== u.id && dist(m.x, m.y, objs[i].x, objs[i].y) <= objs[i].radius));
        if (free !== undefined && (!target || tDist > gun.maxRange)) {
          if (dist(u.x, u.y, objs[free].x, objs[free].y) <= objs[free].radius * 0.7) holdHere = true;
          else { goalField = fields[free]; goalPoint = [objs[free].x, objs[free].y]; }
        } else if (target) {
          goalPoint = [target.x, target.y];
        }
      } else {
        if (objOrder.length) { goalField = fields[objOrder[0]]; goalPoint = [objs[objOrder[0]].x, objs[objOrder[0]].y]; }
      }
      if (!goalField && !goalPoint && !holdHere) goalField = centerField;

      // --- artillery dodge ---
      let dodge = null;
      for (const inc of o.incoming || []) {
        if (inc.ticks <= 30 && dist(u.x, u.y, inc.x, inc.y) < 4 * FP) {
          dodge = angleTo(inc.x, inc.y, u.x, u.y) + 1024; // perpendicular-ish escape
          break;
        }
      }

      // --- movement ---
      if (o.canMove) {
        let want = null, throttle = FP;
        if (dodge !== null && u.kind !== "drone") {
          want = dodge & (FULL - 1);
        } else if (holdHere) {
          // small repositioning: face the threat, stay in the circle
          if (target && u.kind !== "mbt") {
            // fragile hulls keep standoff inside the objective
            const desired = hasGun ? gun.maxRange * 0.8 : 10 * FP;
            if (tDist < desired * 0.6 && insideObj >= 0) {
              const ob = objs[insideObj];
              const away = angleTo(target.x, target.y, u.x, u.y);
              const rad = (away / FULL) * 2 * Math.PI;
              const px = u.x + Math.cos(rad) * 3 * FP, py = u.y + Math.sin(rad) * 3 * FP;
              if (dist(px, py, ob.x, ob.y) <= ob.radius * 0.9) want = away;
            }
          }
          if (want === null) throttle = 0;
        } else if (goalField || goalPoint) {
          if (goalField) want = fieldHeading(goalField, u.x, u.y);
          if (want === null && goalPoint) want = angleTo(u.x, u.y, goalPoint[0], goalPoint[1]);
          // stop short of a contact goal at gun standoff
          if (target && goalPoint && goalPoint[0] === target.x && hasGun && tDist <= gun.maxRange * 0.85) throttle = 0;
        }
        if (want !== null && throttle !== 0) {
          const d = angDiff(u.heading, want);
          order.steer = Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP)));
          order.throttle = Math.abs(d) > 700 ? Math.round(FP * 0.25) : throttle;
          if (u.blocked) { order.throttle = -FP; order.steer = (u.id % 2 ? FP : -FP); }
        } else if (throttle === 0) {
          order.throttle = 0;
          if (target) { // hull-face target for fixed-gun kinds
            const d = angDiff(u.heading, angleTo(u.x, u.y, target.x, target.y));
            order.steer = Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP)));
          }
        }
      }

      // --- weapons: lead the target, fire when aimed ---
      if (target && hasGun) {
        const shellSpeed = gun.shellSpeed || 2 * FP;
        const flightTicks = tDist / shellSpeed;
        const rad = (target.heading / FULL) * 2 * Math.PI;
        const leadX = target.x + Math.cos(rad) * (target.speed || 0) * flightTicks;
        const leadY = target.y + Math.sin(rad) * (target.speed || 0) * flightTicks;
        order.aimAt = [Math.round(leadX), Math.round(leadY)];
        const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, leadX, leadY))) <= Math.max(gun.aimTolerance, 14);
        if (u.reload === 0 && aimed && tDist <= gun.maxRange) order.fire = true;
      } else if (target && spec.secondary) {
        order.aimAt = [target.x, target.y];
        if (u.reload2 === 0 && tDist <= spec.secondary.maxRange) order.fire = true;
      }

      orders.push(order);
    }
    return { units: orders };
  },
};
