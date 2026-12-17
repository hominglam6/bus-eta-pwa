const assert = require("assert");
// minimal browser stubs so app.js can load under node
global.localStorage = { getItem: () => null, setItem: () => {} };
global.document = { querySelector: () => ({}), querySelectorAll: () => [],
  addEventListener: () => {}, hidden: false };
global.window = { addEventListener: () => {} };
const { etaMinutes, mergeEtas, etaLabel } = require("../app.js");
const T = (h, m, s = 0) => new Date(2026, 11, 17, h, m, s).getTime();

// minutes floor: 5m59s -> 5, <60s -> 即將到站
assert.strictEqual(etaMinutes(T(17, 14), T(17, 8, 1)), 5);
assert.strictEqual(etaLabel(T(17, 14), T(17, 8, 30)), "5 分鐘");
assert.strictEqual(etaLabel(T(17, 20), T(17, 8, 30)), "11 分鐘");
assert.strictEqual(etaLabel(T(17, 8, 40), T(17, 8, 30)), "即將到站");
assert.strictEqual(etaLabel(T(17, 15), T(17, 3, 30)), "11 分鐘");

// sort ascending + drop past
let out = mergeEtas([
  { ts: T(17, 26), scheduled: false }, { ts: T(17, 15), scheduled: false },
  { ts: T(16, 50), scheduled: false }], T(17, 3));
assert.deepStrictEqual(out.map(e => e.ts), [T(17, 15), T(17, 26)]);

// live 16:36 + scheduled 16:37 same bus -> one, live kept
out = mergeEtas([
  { ts: T(16, 37), scheduled: true }, { ts: T(16, 36), scheduled: false },
  { ts: T(16, 50), scheduled: false }], T(16, 36, 30));
assert.strictEqual(out.length, 2);
assert.strictEqual(out[0].scheduled, false);

// two live buses 90s apart stay separate
out = mergeEtas([
  { ts: T(17, 10), scheduled: false }, { ts: T(17, 11, 30), scheduled: false }], T(17, 5));
assert.strictEqual(out.length, 2);

// exact duplicates removed
out = mergeEtas([
  { ts: T(17, 10), scheduled: true }, { ts: T(17, 10), scheduled: true }], T(17, 5));
assert.strictEqual(out.length, 1);

console.log("eta tests: all pass");

process.exit(0);
