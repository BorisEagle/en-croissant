import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  answer,
  embeddedPolicy,
  isMaiaStudy,
  historyKey,
  parsePolicy,
  pickReply,
  replyChoices,
  scoreMove,
  startTrail,
  turnClock,
} from "../src/components/panels/practice/maia.ts";

// A synthetic study. e4 is the main line, but not the most likely move at 1500.
const kd7 = { san: "Kd7", fen: "8/3k4/8/8/4P3/8/3P4/4K1N1 w - - 1 2", children: [] };
const kf7 = { san: "Kf7", fen: "8/5k2/8/8/4P3/8/3P4/4K1N1 w - - 1 2", children: [] };
const e4 = { san: "e4", fen: "4k3/8/8/8/4P3/8/3P4/4K1N1 b - - 0 1", children: [kd7, kf7] };
const d4 = { san: "d4", fen: "4k3/8/8/8/3P4/8/4P3/4K1N1 b - - 0 1", children: [] };
const nf3 = { san: "Nf3", fen: "4k3/8/8/8/8/5N2/3PP3/4K3 b - - 1 1", children: [] };
const root = { san: null, fen: "4k3/8/8/8/8/8/3PP3/4K1N1 w - - 0 1", children: [e4, d4, nf3] };
const key = "4k3/8/8/8/8/8/3PP3/4K1N1 w - -|";

function fixture() {
  return {
    version: 1,
    model: "Maia3-79M",
    ratings: [1000, 1200, 1400, 1500, 1600],
    positions: {
      [key]: {
        e4: [0.0625, 0.125, 0.25, 0.125, 0.125],
        d4: [0.125, 0.0625, 0.0625, 0.0625, 0.25],
        Nf3: [0.25, 0.25, 0.125, 0.25, 0.0625],
        // A more popular move from another chapter must never enter this line.
        Kf2: [0.5, 0.5, 0.5, 0.5, 0.5],
      },
      [key + "e4"]: {
        Kd7: [0.1, 0.1, 0.1, 0.1, 0.1],
        Kf7: [0.3, 0.3, 0.3, 0.3, 0.3],
      },
    },
  };
}

test("policy parsing preserves the sidecar schema and rejects incompatible files", () => {
  const data = fixture();
  assert.deepEqual(parsePolicy(JSON.stringify(data)), data);
  assert.throws(() => parsePolicy("{"));
  for (const change of [
    { version: 2 },
    { model: "other" },
    { ratings: [1000, 1200, 1400, 1500, 1500] },
    { ratings: [] },
    { positions: null },
    { positions: { [key]: { e4: [0.25] } } },
    { positions: { [key]: { e4: [0.1, 0.2, 0.3, "0.4", 0.5] } } },
  ]) {
    assert.throws(() => parsePolicy(JSON.stringify({ ...data, ...change })));
  }
});

test("a custom start keeps the full history and rejects a stale path", () => {
  assert.deepEqual(startTrail(root, []), [root]);
  assert.deepEqual(startTrail(root, [0, 1]), [root, e4, kf7]);
  assert.throws(() => startTrail(root, [1, 0]));
});

test("history keys use the starting FEN without clocks and every subsequent SAN", () => {
  assert.equal(historyKey([root]), key);
  assert.equal(historyKey([root, e4, kd7]), key + "e4 Kd7");
  assert.equal(historyKey([{ ...root, fen: root.fen.replace("0 1", "12 30") }, e4]), key + "e4");
  const ep = { san: null, fen: "4k3/8/8/8/3pP3/8/8/4K2R b K e3 0 9", children: [] };
  assert.equal(historyKey([ep]), "4k3/8/8/8/3pP3/8/8/4K2R b K e3|");
});

test("answers accept every saved alternative and reject moves outside this branch", () => {
  assert.equal(answer(root, "e4"), e4);
  assert.equal(answer(root, "Nf3"), nf3);
  assert.equal(answer(e4, "Kf7"), kf7);
  assert.equal(answer(root, "Kf2"), undefined);
  assert.equal(answer(d4, "Kf7"), undefined);
});

test("a terminal node or a forced reply needs no policy", () => {
  assert.deepEqual(replyChoices([root, d4], null, 1500, 0), []);
  const forced = { ...root, children: [d4] };
  assert.deepEqual(replyChoices([forced], null, 1500, 0), [{ node: d4, probability: 1 }]);
});

test("only saved replies are normalized and ranked, without reordering the study", () => {
  const policy = parsePolicy(JSON.stringify(fixture()));
  const choices = replyChoices([root], policy, 1500, 0);
  assert.deepEqual(choices.map((c) => c.node.san), ["Nf3", "e4", "d4"]);
  for (const [i, expected] of [4 / 7, 2 / 7, 1 / 7].entries()) {
    assert.ok(Math.abs(choices[i].probability - expected) < 1e-12);
  }
  assert.deepEqual(root.children, [e4, d4, nf3]);
  assert.equal(replyChoices([root], policy, 1400, 0)[0].node, e4);
  assert.equal(replyChoices([root], policy, 1600, 0)[0].node, d4);
  const subsequent = replyChoices([root, e4], policy, 1500, 0);
  assert.equal(subsequent[0].node, kf7);
  assert.ok(Math.abs(subsequent[0].probability - 0.75) < 1e-12);
});

test("the reply limit applies after ranking and renormalizes the retained choices", () => {
  const policy = fixture();
  assert.deepEqual(replyChoices([root], policy, 1500, 1), [{ node: nf3, probability: 1 }]);
  const choices = replyChoices([root], policy, 1500, 2);
  assert.deepEqual(choices.map((c) => c.node.san), ["Nf3", "e4"]);
  assert.ok(Math.abs(choices[0].probability - 2 / 3) < 1e-12);
  assert.ok(Math.abs(choices[1].probability - 1 / 3) < 1e-12);
});

test("a fork never silently falls back to the main line or a partial distribution", () => {
  assert.throws(() => replyChoices([root], null, 1500, 0));
  assert.throws(() => replyChoices([root], fixture(), 1250, 0));
  const missing = fixture();
  delete missing.positions[key];
  assert.throws(() => replyChoices([root], missing, 1500, 0));
  for (const invalid of [undefined, -0.1, 0, 1.1, NaN, Infinity]) {
    const policy = fixture();
    policy.positions[key].d4[3] = invalid;
    assert.throws(() => replyChoices([root], policy, 1500, 1));
  }
  const partial = fixture();
  delete partial.positions[key].d4;
  assert.throws(() => replyChoices([root], partial, 1500, 0));
});

test("the draw selects the matching cumulative interval, including exact boundaries", () => {
  const choices = [
    { node: nf3, probability: 0.5 },
    { node: e4, probability: 0.25 },
    { node: d4, probability: 0.25 },
  ];
  assert.equal(pickReply(choices, 0), nf3);
  assert.equal(pickReply(choices, 0.499999), nf3);
  assert.equal(pickReply(choices, 0.5), e4);
  assert.equal(pickReply(choices, 0.75), d4);
  assert.equal(pickReply(choices, 1 - Number.EPSILON), d4);
  assert.throws(() => pickReply([], 0));
  for (const invalid of [-0.01, 1, NaN]) assert.throws(() => pickReply(choices, invalid));
});

test("fast credit includes 3000 ms, and a retry breaks the streak without erasing the best", () => {
  const initial = Object.freeze({ total: 0, clean: 0, fast: 0, streak: 0, best: 0 });
  const fast = scoreMove(initial, true, 3000);
  assert.deepEqual(fast, { total: 1, clean: 1, fast: 1, streak: 1, best: 1 });
  const slow = scoreMove(fast, true, 3001);
  assert.deepEqual(slow, { total: 2, clean: 2, fast: 1, streak: 2, best: 2 });
  const retry = scoreMove(slow, false, 500);
  assert.deepEqual(retry, { total: 3, clean: 2, fast: 1, streak: 0, best: 2 });
  assert.deepEqual(scoreMove(retry, true, 1000), { total: 4, clean: 3, fast: 2, streak: 1, best: 2 });
});

const source = (path) => readFileSync(new URL("../" + path, import.meta.url), "utf8");

test("Maia shares the installed Windows profile, documents and login scheme", () => {
  const config = JSON.parse(source("src-tauri/tauri.conf.json"));
  assert.equal(config.identifier, "org.encroissant.app");
  assert.equal(config.productName, "en-croissant");
  assert.equal(config.mainBinaryName, "en-croissant");
  assert.deepEqual(config.plugins["deep-link"].desktop.schemes, ["encroissant"]);
  const dirs = source("src/utils/directories.ts");
  for (const root of ["documentDir", "homeDir"]) {
    assert.ok(dirs.includes('resolve(await ' + root + '(), "EnCroissant")'));
  }
  assert.ok(dirs.includes('resolve(await appDataDir(), "engines")'));
  assert.ok(dirs.includes('getStoredDirectory("engines-dir")'));
});

test("Maia has no startup check, native updater, update feed or updater permission", () => {
  const config = JSON.parse(source("src-tauri/tauri.conf.json"));
  assert.equal(config.bundle.createUpdaterArtifacts, false);
  assert.equal(config.plugins.updater, undefined);
  assert.doesNotMatch(source("src-tauri/capabilities/main.json"), /updater:/);
  assert.doesNotMatch(source("src-tauri/src/main.rs"), /tauri_plugin_updater/);
  assert.doesNotMatch(source("src/App.tsx"), /checkForUpdates|plugin-updater|downloadAndInstall/);
  assert.doesNotMatch(source("src/routes/__root.tsx"), /plugin-updater|downloadAndInstall/);
});

test("single PGNs preserve the policy across reordered supplemental tags", () => {
  const marker = '[MaiaPractice "1"]';
  assert.ok(isMaiaStudy('\uFEFF[Event "Test"]\r\n' + marker + '\r\n\r\n1. e4 *'));
  assert.ok(!isMaiaStudy('[Event "Test"]\n\n{example\n' + marker + '\n} 1. e4 *'));
  assert.equal(embeddedPolicy({ ECO: "A52" }), null);
  const policy = { version: 1, model: "Maia3-79M", ratings: [1500], positions: { "test|": { d4: [0.2], e4: [0.7] } } };
  const b64 = Buffer.from(JSON.stringify(policy)).toString("base64");
  const tags = { MaiaPractice: "1", MaiaData0001: b64.slice(64), MaiaData0000: b64.slice(0, 64) };
  assert.deepEqual(parsePolicy(embeddedPolicy(tags)), policy);
  assert.throws(() => embeddedPolicy({ MaiaPractice: "1", MaiaData0001: b64 }));
  assert.throws(() => embeddedPolicy({ MaiaPractice: "1", MaiaData0000: "%%%" }));
  assert.throws(() => parsePolicy(embeddedPolicy({ ...tags, MaiaData0001: "e30=" })));
});

test("recall accumulates active time across tab switches without resetting the three-second budget", () => {
  let now = 0;
  const clock = turnClock(() => now);
  clock.resume();
  now += 1800;
  clock.pause();
  now += 60_000;
  clock.pause();
  assert.equal(clock.elapsed(), 1800);
  clock.resume();
  now += 300;
  clock.resume();
  now += 900;
  assert.equal(clock.elapsed(), 3000);
  clock.pause();
  now += 5000;
  assert.equal(clock.elapsed(), 3000);
  clock.resume();
  now += 1;
  assert.equal(clock.elapsed(), 3001);
  assert.equal(scoreMove({ total: 0, clean: 0, fast: 0, best: 0, streak: 0 }, true, clock.elapsed()).fast, 0);
});

test("each board and each pending reply keeps an independent remaining time", () => {
  let now = 0;
  const a = turnClock(() => now);
  const b = turnClock(() => now);
  a.resume();
  now += 175;
  a.pause();
  b.resume();
  now += 4400;
  b.pause();
  a.resume();
  assert.equal(450 - a.elapsed(), 275);
  now += 275;
  assert.equal(a.elapsed(), 450);
  assert.equal(b.elapsed(), 4400);
  assert.equal(turnClock(() => now).elapsed(), 0);
});
