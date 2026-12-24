import { Chess, makeUci } from "chessops";
import { parseFen } from "chessops/fen";
import { parseSan } from "chessops/san";
import type { TreeNode } from "@/utils/treeReducer";
import type { Choice } from "./maia";

export type Search = { t: "Time" | "Depth" | "Nodes"; c: number };
export type Source = {
  engineId: string;
  options: Record<string, string>;
  mode: Search;
  online: boolean;
  share: number;
  speeds: string[];
  ratings: string[];
};

export function defaults(): Source {
  return { engineId: "", options: {}, mode: { t: "Time", c: 500 }, online: false, share: 50,
    speeds: ["rapid"], ratings: ["1000", "1200", "1400", "1600"] };
}

export function asUci(fen: string, san: string) {
  // Chessops uses king-to-rook castling internally. These studies are standard chess.
  if (/^O-O(-O)?[+#]?$/.test(san)) {
    const rank = fen.split(" ")[1] === "w" ? "1" : "8";
    return "e" + rank + (san.startsWith("O-O-O") ? "c" : "g") + rank;
  }
  const pos = Chess.fromSetup(parseFen(fen).unwrap()).unwrap();
  const move = parseSan(pos, san);
  if (!move) throw new Error("Cannot replay the study move " + san);
  return makeUci(move);
}

export function engineLine(trail: readonly TreeNode[], replies: TreeNode[]) {
  return {
    fen: trail[0].fen,
    moves: trail.slice(1).map((child, i) => asUci(trail[i].fen, child.san!)),
    candidates: replies.map(child => asUci(trail[trail.length - 1].fen, child.san!)),
  };
}

type Counts = { san: string; white: number; draws: number; black: number }[];

export function observed(replies: TreeNode[], moves: Counts): Choice[] {
  return replies.map(node => {
    const found = moves.find(m => m.san === node.san);
    return { node, probability: found ? found.white + found.draws + found.black : 0 };
  });
}

// UCI strength scores are not empirical frequencies. Assign half as much
// weight to each successive rank, then condition on the saved candidates.
export function ranked(replies: TreeNode[], candidates: string[], order: string[]): Choice[] {
  return replies.map((node, i) => {
    const rank = order.indexOf(candidates[i]);
    return { node, probability: rank < 0 ? 0 : 2 ** -rank };
  });
}

function normalized(values: Choice[]): Choice[] {
  const valid = values.filter(c => Number.isFinite(c.probability) && c.probability > 0);
  const sum = valid.reduce((total, c) => total + c.probability, 0);
  return valid.map(c => ({ node: c.node, probability: c.probability / sum }));
}

// Blend distributions, never raw game counts with model weights. Limit only
// after blending so a frequently played move can move into the top two.
export function combine(base: Choice[], online: Choice[], share: number, limit: number) {
  const a = normalized(base);
  const b = normalized(online);
  const weights = new Map<TreeNode, number>();
  for (const c of a) weights.set(c.node, c.probability * (1 - share));
  for (const c of b) weights.set(c.node, (weights.get(c.node) ?? 0) + c.probability * share);
  const sorted = Array.from(weights, ([node, probability]) => ({ node, probability }))
    .sort((x, y) => y.probability - x.probability);
  return normalized(limit > 0 ? sorted.slice(0, limit) : sorted);
}

export function explorerFilters(source: Source) {
  return {
    variant: "standard" as const, color: "white" as const,
    speeds: [...source.speeds].sort(), ratings: source.ratings.map(Number).sort((a, b) => a - b),
    moves: 50, topGames: 0, recentGames: 0,
  };
}

// No token or account details enter the cache. Only successful aggregated
// results are retained. The Explorer accepts one request at a time.
export function explorerQueue() {
  const cache = new Map<string, { expires: number; data: Counts }>();
  let queue = Promise.resolve();
  let cooldown = 0;
  return (key: string, request: () => Promise<Counts>, signal: AbortSignal) => {
    const job = queue.then(async () => {
      signal.throwIfAborted();
      const entry = cache.get(key);
      if (entry && entry.expires > Date.now()) return entry.data;
      if (cooldown > Date.now()) throw new Error("Lichess rate limit. Wait one minute.");
      try {
        const data = await request();
        if (cache.size >= 256) cache.delete(cache.keys().next().value!);
        cache.set(key, { data, expires: Date.now() + 600_000 });
        return data;
      } catch (e) {
        if (String(e).includes("429")) cooldown = Date.now() + 60_000;
        throw e;
      }
    });
    queue = job.then(() => undefined, () => undefined);
    return job;
  };
}

export function initialOptions(settings: { name: string; value: unknown }[], maia: boolean) {
  const values: Record<string, string> = {};
  for (const { name, value } of settings) {
    if (value == null || name === "UCI_Chess960") continue;
    values[name] = String(name === "Hash" ? Math.min(Number(value), 128) : value);
  }
  if (maia) values.MultiPV = "20";
  return values;
}

export function optionList(options: Record<string, string>) {
  // Maia's Elo sets both sides, so apply any per-side overrides afterwards.
  return Object.entries(options).sort(([a], [b]) => Number(b === "Elo") - Number(a === "Elo"))
    .map(([name, value]) => ({ name, value }));
}

export async function resolveReplies(
  replies: TreeNode[], source: Source, limit: number, signal: AbortSignal,
  localName: string, local: () => Promise<Choice[]>, online: () => Promise<Counts>,
) {
  signal.throwIfAborted();
  if (replies.length === 1) return {
    options: [{ node: replies[0], probability: 1 }], label: "Forced", warning: "",
  };
  const share = source.online ? source.share / 100 : 0;
  async function attempt(name: string, read: () => Promise<Choice[]>) {
    try {
      const values = normalized(await read());
      if (!values.length) throw new Error("No saved moves found.");
      return { values, warning: "" };
    } catch (e) {
      return { values: [], warning: name + " unavailable. " + (e instanceof Error ? e.message : "Check settings.") };
    }
  }
  const [a, b] = await Promise.all([
    share < 1 ? attempt(localName, local) : undefined,
    share > 0 ? attempt("Lichess", async () => observed(replies, await online())) : undefined,
  ]);
  signal.throwIfAborted();
  const options = combine(a?.values ?? [], b?.values ?? [], share, limit);
  const warning = [a?.warning, b?.warning].filter(Boolean).join(" ");
  if (!options.length) throw new Error(warning || "No saved replies.");
  const label = a?.values.length ? b?.values.length ? localName + " + Lichess " + source.share + "%" : localName : "Lichess";
  return { options, label, warning: warning && warning + " Using " + label + " only." };
}
