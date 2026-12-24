// Windows CI only. Launch an isolated copy with a throwaway repertoire.
// Playwright gets its own fresh WebView2 data folder for this process.
import { strict as assert } from "node:assert";
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { chromium } from "playwright-core";

if (process.platform !== "win32" || process.env.GITHUB_ACTIONS !== "true") {
  throw new Error("Run only in Windows Actions.");
}
const folder = mkdtempSync(join(tmpdir(), "maia-test-"));
const pgn = join(folder, "Practice fixture.pgn");
const base = `[Event "Practice fixture"]
[Site "?"]
[Date "2026.01.01"]
[Round "1"]
[White "Opponent"]
[Black "Learner"]
[Result "*"]
[Orientation "black"]
[Start "[0,0]"]

1. c4 e5 2. Nc3 {Look at the centre.} (2. g3 {Look at the centre.} Nf6
(2... Nc6 {Second choice.} 3. Bg2 {Develop now.} d6 {Line finished.}) 3. Bg2 d6)
Nf6 (2... Nc6 {Second choice.} 3. Nf3 {Develop now.} d6 {Line finished.}) 3. Nf3 d6 *
`;
const policy = JSON.stringify({
  version: 1, model: "Maia3-79M", ratings: [1000, 1500],
  positions: {
    "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -|c4 e5": { Nc3: [0.05, 0.3], g3: [0.45, 0.1] }
  }
});
const chunks = Buffer.from(policy).toString("base64").match(/.{1,200}/g);
const tags = chunks.map((part, i) => '[MaiaData' + String(i).padStart(4, "0") + ' "' + part + '"]');
const data = base.replace("\n\n1.", '\n[MaiaPractice "1"]\n' + tags.join("\n") + "\n\n1.");
// Deliberately no .info or .maia.json beside this study.
writeFileSync(pgn, data);

// A local UCI fixture checks the full native command boundary. Never touch
// an existing engine list, or run this setup on a personal runner.
assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
const stub = join(folder, "PracticeEngine.cs");
const binary = join(folder, "PracticeEngine.exe");
writeFileSync(stub, `using System;
using System.IO;
class PracticeEngine {
  static void Main() {
    string line;
    while ((line = Console.ReadLine()) != null) {
      File.AppendAllText("commands.txt", line + Environment.NewLine);
      if (line == "uci") {
        Console.WriteLine("id name Test opponent");
        Console.WriteLine("option name MultiPV type spin default 2 min 1 max 5");
        Console.WriteLine("option name PlaySafe type check default false");
        Console.WriteLine("uciok");
      } else if (line == "isready") Console.WriteLine("readyok");
      else if (line.StartsWith("go ")) {
        Console.WriteLine("info depth 1 multipv 1 score cp 5 pv c1d2");
        Console.WriteLine("info depth 1 multipv 2 score cp 2 pv b1c3");
        Console.WriteLine("bestmove c1d2");
      } else if (line == "quit") return;
    }
  }
}`);
execFileSync(join(process.env.WINDIR, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
  ["/nologo", "/out:" + binary, stub]);
const enginesDir = join(process.env.APPDATA, "org.encroissant.app", "engines");
mkdirSync(enginesDir, {recursive:true});
writeFileSync(join(enginesDir, "engines.json"), JSON.stringify([
  { type: "local", name: "Test opponent", version: "1", id: "fixture", path: binary, enabled: false }
]), {flag:"wx"});

const exe = resolve(process.argv[2]);
const app = spawn(exe, [pgn], {
  env: { ...process.env, WEBVIEW2_USER_DATA_FOLDER: join(folder, "profile"),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=9387 --lang=en-US" },
  stdio: "inherit"
});
let browser, page, lastError;
const endpoint = "http://127.0.0.1:9387";
try {
  for (let i = 0; i < 80 && !browser; i++) {
    await wait(500);
    if (app.exitCode !== null) throw new Error("App exited with " + app.exitCode);
    try {
      const response = await fetch(endpoint + "/json/version", {signal: AbortSignal.timeout(2000)});
      const details = await response.json();
      const url = new URL(details.webSocketDebuggerUrl);
      if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") throw new Error("Not a local WebView2 instance");
      url.hostname = "127.0.0.1";
      browser = await chromium.connectOverCDP(url.href, {timeout: 5000});
    } catch (e) {
      lastError = e.cause?.message || e.message;
      if (i === 20 || i === 60) console.log("WebView2 connection", lastError);
    }
  }
  assert.ok(browser, "The UI test could not attach to WebView2: " + lastError);
  const ctx = browser.contexts()[0];
  page = ctx.pages()[0] ?? await ctx.waitForEvent("page", {timeout:10000});
  page.setDefaultTimeout(18000);
  page.on("pageerror", e => console.log("Page error", String(e).slice(0,300)));
  const visible = (text) => page.getByText(text).first().waitFor({state:"visible"});
  const button = (name) => page.getByRole("button", {name,exact:true}).click();
  const tab = (name) => page.getByRole("tab", {name,exact:true}).click();
  async function play(uci) {
    await wait(350);
    const board = page.locator("#left cg-board:visible").first();
    await board.waitFor();
    const box = await board.boundingBox();
    assert.ok(box?.width > 160 && box.height > 160, "The board must have a playable size.");
    for (const sq of [uci.slice(0,2),uci.slice(2)]) {
      await page.mouse.click(box.x + (7.5 - "abcdefgh".indexOf(sq[0]))*box.width/8,
        box.y + (Number(sq[1])-0.5)*box.height/8, {delay:75});
      await wait(150);
    }
  }
  // The study must land directly on Maia, with no tab click.
  await visible("Start round");
  await visible("Local probabilities ready");
  console.log("Single PGN launch, automatic Maia tab and embedded probabilities passed.");
  await button("Start round");
  await visible("Your move");
  const first = await page.getByText(/2\.(g3|Nc3).*Your move/).first().innerText();
  await visible("Look at the centre.");
  await play("a7a6");
  await visible("outside this line");
  await play("b8c6");
  await visible("Develop now.");
  await visible("Second choice.");
  await button("Show saved moves");
  await visible("Saved moves · d6");

  // Forward a second PGN to the running desktop via its normal single-instance
  // handler. Both studies use identical moves but have independent tab state.
  const secondFile = join(folder, "Second study.pgn");
  writeFileSync(secondFile, data);
  const study = (name) => page.getByText(name, { exact: true }).first().click();
  const firstPosition = await page.getByText(/3\.(Bg2|Nf3).*Your move/).first().innerText();
  const secondLaunch = spawn(exe, [secondFile], { stdio: "inherit" });
  await visible("Second study");
  await visible("Start round");
  await visible("Local probabilities ready");
  assert.equal(secondLaunch.exitCode ?? 0, 0);
  await page.getByRole("combobox", { name: "Maia3 rating", exact: true }).click();
  await page.getByRole("option", {name:"1000", exact:true}).click();
  await page.getByRole("combobox", { name: "Opponent replies", exact: true }).click();
  await page.getByRole("option", {name:"Most likely only", exact:true}).click();
  await button("Start round");
  await visible("2.g3 · Your move");
  const started = Date.now();
  await study("Practice fixture");
  await visible("Maia3 · Play a line");
  console.log("Switched back to the first study after starting a second round.");
  await visible("Saved moves · d6");
  await visible(firstPosition);
  await visible("1/6 played");
  await visible("Second choice.");
  await wait(4100);
  await study("Second study");
  await visible("2.g3 · Your move");
  await visible("Maia3 1000 · Most likely · 0/6 played");
  await play("g8f6");
  await visible("3.Bg2 · Your move");
  const feedback = await page.getByText(/2\.\.\.Nf6 · First try · [\d.]+ s/).first().innerText();
  const seconds = Number(feedback.match(/([\d.]+) s$/)[1]);
  assert.ok(seconds < (Date.now() - started) / 1000 - 3.5, "Inactive time counted toward recall");
  await study("Practice fixture");
  await visible(firstPosition);
  await visible("Saved moves · d6");
  console.log("Two board tabs restored independent Maia positions, hints, settings and active time.");
  await play("d7d6");
  await visible("Round complete");
  await visible("0 of 2 first try");
  await visible("Line finished.");
  console.log("Board, retry, alternative, reply, notes, hint and assisted score passed.");
  await button("Repeat line");
  await visible("Your move");
  assert.equal(await page.getByText(/2\.(g3|Nc3).*Your move/).first().innerText(),first);
  await play("b8c6");
  await visible("Develop now.");
  await play("d7d6");
  await visible("Perfect round");
  await visible("2 of 2 first try");
  await button("New line");
  await visible("Your move");
  await button("Stop round");
  console.log("Replay, clean score, new line and stop passed.");
  const select = async (label, choice) => {
    await page.getByRole("combobox", { name: label, exact: true }).click();
    await page.getByRole("option", {name:choice, exact:true}).click();
  };
  await select("Maia3 rating", "1000");
  await select("Opponent replies", "Most likely only");
  await select("Your moves", "Full line");
  await page.getByText("Pause after my move to study the plan", {exact:true}).click();
  await button("Start round");
  await visible("2.g3 · Your move");
  await page.locator("summary").filter({hasText:"Reply odds"}).click();
  await visible("100.0%");
  await play("g8f6");
  await visible("Continue");
  await tab("Info");
  await tab("Practice");
  await visible("Continue");
  await tab("Train");
  await tab("Maia");
  await visible("1 played");
  await visible("Continue");
  console.log("Switching panels preserved the paused round and score.");
  await wait(850);
  await button("Continue");
  await visible("3.Bg2 · Your move");
  await play("d7d6");
  await visible("Perfect round");
  console.log("Rating selection, most likely reply, full line and pause passed.");
  await button("Settings");
  await select("Opponent replies", "All saved · weighted");
  await page.getByText("Use the repertoire start position", {exact:true}).click();
  await button("Start round");
  await visible("1.c4 · Your move");
  await play("e7e5");
  await button("Continue");
  await visible("Look at the centre.");
  await page.locator("summary").filter({hasText:"Reply odds"}).click();
  await visible("90.0%");
  await visible("10.0%");
  await button("Stop round");
  console.log("Root start and all-saved normalized reply odds passed.");
  await tab("Train");
  await visible("Start Practice");
  assert.equal(readFileSync(pgn,"utf8"),data);
  console.log("Return to Train and unchanged PGN passed.");

  // The missing Black move belongs to a different ordering of the same
  // position. The donor order deliberately predicts the opposite reply.
  const transFile = join(folder, "Move orders.pgn");
  const initial = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -|";
  const transPolicy = JSON.stringify({
    version: 1, model: "Maia3-79M", ratings: [1500],
    positions: {
      [initial]: { d4: [0.6], c4: [0.4] },
      [initial + "d4 Nf6 c4 e6 Nf3 Bb4+"]: { Nc3: [0.9], Bd2: [0.1] },
      [initial + "c4 Nf6 Nf3 e6 d4 Bb4+"]: { Nc3: [0.1], Bd2: [0.9] },
    },
  });
  const transTags = Buffer.from(transPolicy).toString("base64").match(/.{1,200}/g)
    .map((part, i) => '[MaiaData' + String(i).padStart(4, "0") + ' "' + part + '"]');
  const transStudy = base.split("[Start")[0].replace("Practice fixture", "Move orders")
    + '[Start "[0,0,0,0,0]"]\n[MaiaPractice "1"]\n' + transTags.join("\n")
    + "\n\n1. d4 (1. c4 Nf6 2. Nf3 e6 3. d4 Bb4+ 4. Bd2 (4. Nc3 d5) d5) Nf6 2. c4 e6 3. Nf3 d5 *\n";
  writeFileSync(transFile, transStudy);
  spawn(exe, [transFile], { stdio: "inherit" });
  await visible("Move orders");
  await visible("Local probabilities ready");
  await select("Opponent replies", "Most likely only");
  await button("Start round");
  await visible("3.Nf3 · Your move");
  await play("f8b4");
  await visible("4.Nc3 · Your move");
  await play("d7d5");
  await visible("2 of 2 first try");
  await button("Repeat line");
  await button("Show saved moves");
  await visible("Saved moves · d5 / Bb4+");
  await play("f8b4");
  await visible("4.Nc3 · Your move");
  assert.equal(readFileSync(transFile, "utf8"), transStudy);
  console.log("Transposed answer, actual move-order prediction, scoring, hints and replay passed.");
  await button("Stop round");
  assert.ok(await page.getByRole("checkbox", { name: "Use Lichess online stats" }).isDisabled());
  await select("Engine", "Test opponent · local");
  await page.getByText("Engine options", { exact: true }).click();
  await page.getByText("PlaySafe", {exact:true}).click();
  await button("Start round");
  await visible("3.Nf3 · Your move");
  await play("f8b4");
  await visible("4.Bd2 · Your move");
  const commands = readFileSync(join(folder, "commands.txt"), "utf8");
  assert.ok(commands.includes("setoption name PlaySafe value true"));
  assert.ok(commands.includes("moves d2d4 g8f6 c2c4 e7e6 g1f3 f8b4"));
  assert.ok(commands.includes("go movetime 500 searchmoves c1d2 b1c3"));
  await play("d7d5");
  await visible("2 of 2 first try");
  console.log("Installed UCI engine, options, real history, candidate filter and account gating passed.");
} catch(e) {
  if (page) console.log("Window text", (await page.locator("body").innerText({timeout:3000}).catch(()=>"-")).slice(0,2500));
  throw e;
} finally {
  await browser?.close();
  app.kill();
}
