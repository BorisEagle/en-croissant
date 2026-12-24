import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  answer,
  savedMoves,
  positionKey,
  moveLabel,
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

test("answers accept every saved alternative and reject moves absent from the position", () => {
  assert.equal(answer([root], "e4"), e4);
  assert.equal(answer([root], "Nf3"), nf3);
  assert.equal(answer([e4], "Kf7"), kf7);
  assert.equal(answer([root], "Kf2"), undefined);
  assert.equal(answer([d4], "Kf7"), undefined);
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

import { Chess } from "chessops";
import { makeFen } from "chessops/fen";
import { parseSan } from "chessops/san";

function study(...lines) {
  const tree = { san: null, fen: makeFen(Chess.default().toSetup()), children: [] };
  return lines.map(line => {
    const pos = Chess.default();
    const trail = [tree];
    for (const san of line.split(" ")) {
      const move = parseSan(pos, san);
      assert.ok(move, san);
      pos.play(move);
      const parent = trail.at(-1);
      let child = parent.children.find(n => n.san === san);
      if (!child) {
        child = { san, fen: makeFen(pos.toSetup()), children: [] };
        parent.children.push(child);
      }
      trail.push(child);
    }
    return trail;
  });
}

test("a trainee can switch move orders without importing the donor's Maia history", () => {
  const [a, b] = study("d4 Nf6 c4 e6 Nf3 d5", "c4 Nf6 Nf3 e6 d4 Bb4+ Bd2",
    "c4 Nf6 Nf3 e6 d4 Bb4+ Nc3", "c4 Nf6 Nf3 e6 d4 d5");
  const prefix = a.slice(0, -1);
  const old = JSON.stringify(a[0]);
  assert.deepEqual(savedMoves(prefix, true).map(n => n.san), ["d5", "Bb4+"]);
  assert.deepEqual(savedMoves(prefix, false).map(n => n.san), ["d5"]);
  assert.equal(answer(prefix, "d5"), a.at(-1));
  assert.equal(answer(prefix, "g6"), undefined);
  const transposed = [...prefix, answer(prefix, "Bb4+")];
  assert.equal(transposed.at(-1), b[6]);
  const donor = b.slice(0, 7);
  assert.match(historyKey(transposed), /\|d4 Nf6 c4 e6 Nf3 Bb4\+$/);
  const policy = { ratings: [1500], positions: { [historyKey(donor)]: { Bd2: [0.9], Nc3: [0.1] } } };
  assert.throws(() => replyChoices(transposed, policy, 1500, 1), /move order/);
  policy.positions[historyKey(transposed)] = { Bd2: [0.1], Nc3: [0.9] };
  assert.equal(replyChoices(donor, policy, 1500, 1)[0].node.san, "Bd2");
  assert.equal(replyChoices(transposed, policy, 1500, 1)[0].node.san, "Nc3");
  assert.equal(JSON.stringify(a[0]), old);
});

test("a terminal transposition can continue on either turn, with the original reply odds", () => {
  const [a, b] = study("d4 e6 e4 d5", "e4 e6 d4 d5 e5", "e4 e6 d4 d5 Nc3");
  assert.deepEqual(savedMoves(a, true).map(n => n.san), ["e5", "Nc3"]);
  const policy = { ratings: [1500], positions: { [historyKey(a)]: { e5: [0.2], Nc3: [0.8] } } };
  assert.equal(replyChoices(a, policy, 1500, 0)[0].node, b[4].children[1]);
  assert.throws(() => replyChoices(b.slice(0,5), policy, 1500, 0));
});

test("positions distinguish turn, castling and usable en passant, and ignore counters and phantom targets", () => {
  const fen = "r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1";
  assert.equal(positionKey(fen), positionKey(fen.replace("0 1", "4 31")));
  assert.notEqual(positionKey(fen), positionKey(fen.replace(" w ", " b ")));
  assert.notEqual(positionKey(fen), positionKey(fen.replace("KQkq", "kq")));
  const ep = "4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 2";
  assert.notEqual(positionKey(ep), positionKey(ep.replace("d6", "-")));
  const pinned = ep.replace("4k3", "k3r3");
  assert.equal(positionKey(pinned), positionKey(pinned.replace("d6", "-")));
});

test("repetition ends a borrowed line and move labels use the played ply", () => {
  const [repeat, direct] = study("Nf3 Nf6 Ng1 Ng8", "d4 d5");
  assert.deepEqual(savedMoves(repeat, true), []);
  assert.deepEqual(savedMoves(repeat, false), []);
  const shifted = [...repeat, direct[1], direct[2]];
  assert.equal(moveLabel(shifted, direct[1]), "3.d4");
  assert.equal(moveLabel(shifted, direct[2]), "3...d5");
});

import {
  asUci, defaults, engineLine, explorerFilters, explorerQueue, initialOptions, optionList, ranked, resolveReplies,
} from "../src/components/panels/practice/sources.ts";

const unused = async () => { throw new Error("Unexpected source"); };
const sample = async () => [
  { san: "d4", white: 60, draws: 10, black: 10 },
  { san: "Nf3", white: 5, draws: 10, black: 5 },
  { san: "a4", white: 10000, draws: 0, black: 0 },
];
const local = async () => ranked(root.children, ["e2e4", "d2d4", "g1f3"], ["e2e4", "d2d4"]);
const signal = new AbortController().signal;

test("offline default, practice-only engine settings and Lichess filters", () => {
  const source = defaults();
  assert.equal(source.online, false);
  assert.equal(source.engineId, "");
  const settings = [{ name: "Hash", value: 32768 }, { name: "MultiPV", value: 5 }];
  assert.deepEqual(initialOptions(settings, false), { Hash: "128", MultiPV: "5" });
  assert.equal(settings[0].value, 32768);
  assert.equal(initialOptions([], true).MultiPV, "20");
  assert.deepEqual(optionList({ SelfElo: "1700", Elo: "1400" }).map(o => o.name), ["Elo", "SelfElo"]);
  assert.deepEqual(explorerFilters(source), {
    variant: "standard", color: "white", speeds: ["rapid"], ratings: [1000,1200,1400,1600],
    moves: 50, topGames: 0, recentGames: 0,
  });
  assert.deepEqual(explorerFilters({ ...source, speeds: ["rapid", "blitz"] }).speeds, ["blitz", "rapid"]);
});

test("UCI keeps the played history across a transposition, including standard castling", () => {
  const [a] = study("d4 Nf6 c4 e6 Nf3 d5", "c4 Nf6 Nf3 e6 d4 Bb4+ Bd2", "c4 Nf6 Nf3 e6 d4 Bb4+ Nc3");
  const prefix = a.slice(0, -1);
  const trail = [...prefix, answer(prefix, "Bb4+")];
  assert.deepEqual(engineLine(trail, savedMoves(trail, false)), {
    fen: a[0].fen, moves: ["d2d4","g8f6","c2c4","e7e6","g1f3","f8b4"], candidates: ["c1d2","b1c3"],
  });
  assert.equal(asUci("r3k2r/8/8/8/8/8/8/R3K2R b KQkq - 0 1", "O-O-O+"), "e8c8");
});

test("forced, offline and Lichess-only replies never query an unused source", async () => {
  const forced = await resolveReplies([e4], { ...defaults(), online: true }, 2, signal, "Engine", unused, unused);
  assert.equal(forced.options[0].node, e4);
  const offline = await resolveReplies(root.children, defaults(), 2, signal, "Engine", local, unused);
  assert.equal(offline.warning, "");
  assert.equal(offline.options[0].probability, 2/3);
  const stats = await resolveReplies(root.children, { ...defaults(), online: true, share: 100 }, 0, signal, "Engine", unused, sample);
  assert.equal(stats.warning, "");
  assert.deepEqual(stats.options.map(c => [c.node.san, c.probability]), [["d4", 0.8], ["Nf3", 0.2]]);
});

test("blend normalized percentages before limiting replies, with explicit fallback only in mixed mode", async () => {
  const source = { ...defaults(), online: true };
  const mixed = await resolveReplies(root.children, source, 1, signal, "Maia3", local, sample);
  assert.deepEqual(mixed.options, [{ node: d4, probability: 1 }]);
  assert.match(mixed.label, /Maia3.*Lichess 50%/);
  const noData = await resolveReplies(root.children, source, 2, signal, "Maia3", local, async () => []);
  assert.match(noData.warning, /Using Maia3 only/);
  assert.equal(noData.options[0].node, e4);
  const noPolicy = await resolveReplies(root.children, source, 0, signal, "Maia3", unused, sample);
  assert.match(noPolicy.warning, /Using Lichess only/);
  await assert.rejects(resolveReplies(root.children, { ...source, share: 100 }, 0, signal, "Engine", local, async () => []), /No saved/);
});

test("leaving a tab discards late engine and explorer responses", async () => {
  const controller = new AbortController();
  const result = resolveReplies(root.children, { ...defaults(), online: true }, 1, controller.signal, "Engine", local, sample);
  controller.abort();
  await assert.rejects(result, { name: "AbortError" });
});

test("Explorer serializes work, shares repeated results, honors cancellation and backs off on 429", async () => {
  const query = explorerQueue();
  let called = 0;
  const read = async () => { called++; return sample(); };
  await Promise.all([query("same", read, signal), query("same", read, signal)]);
  assert.equal(called, 1);
  await assert.rejects(query("tab", read, AbortSignal.abort()), { name: "AbortError" });
  await assert.rejects(query("other", async () => { throw new Error("429"); }, signal), /429/);
  await assert.rejects(query("more", read, signal), /one minute/);
  await query("same", read, signal);
  assert.equal(called, 1);
});
