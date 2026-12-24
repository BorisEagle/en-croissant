import { Chess } from "chessops";
import { makeFen, parseFen } from "chessops/fen";
import type { TreeNode } from "@/utils/treeReducer";

export type Policy = {
  version: 1;
  model: "Maia3-79M";
  ratings: number[];
  positions: Record<string, Record<string, number[]>>;
};

export type Score = { total: number; clean: number; fast: number; streak: number; best: number };
export type Choice = { node: TreeNode; probability: number };
export const emptyScore: Score = { total: 0, clean: 0, fast: 0, streak: 0, best: 0 };

function record(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function parsePolicy(text: string): Policy {
  const data: unknown = JSON.parse(text);
  if (
    !record(data) ||
    data.version !== 1 ||
    data.model !== "Maia3-79M" ||
    !Array.isArray(data.ratings) ||
    data.ratings.length === 0 ||
    data.ratings.some((r) => !Number.isInteger(r) || r < 0 || r > 5000) ||
    new Set(data.ratings).size !== data.ratings.length ||
    !record(data.positions)
  ) throw new Error("Unrecognized Maia3 cache. Regenerate it with scripts/maia_cache.py.");

  const width = data.ratings.length;
  for (const row of Object.values(data.positions)) {
    if (!record(row)) throw new Error("Invalid Maia3 position.");
    for (const weights of Object.values(row)) {
      if (!Array.isArray(weights) || weights.length !== width ||
          weights.some((p) => !Number.isFinite(p) || p <= 0 || p > 1)) {
        throw new Error("Invalid Maia3 probabilities.");
      }
    }
  }
  return data as Policy;
}

// Board equality ignores clocks, but preserves side, castling and legal en passant.
// Generated nodes already have canonical FEN. A custom start can include a
// double-push target even if no legal capture exists (including a pinned pawn).
export function positionKey(fen: string): string {
  const fields = fen.trim().split(/\s+/);
  if (fields[3] !== "-") {
    const setup = parseFen(fen).unwrap();
    return makeFen(Chess.fromSetup(setup).unwrap().toSetup()).split(" ").slice(0, 4).join(" ");
  }
  return fields.slice(0, 4).join(" ");
}

type Index = Map<string, Map<string, TreeNode>>;
const indexes = new WeakMap<TreeNode, Index>();

function movesByPosition(root: TreeNode): Index {
  const cached = indexes.get(root);
  if (cached) return cached;
  const index: Index = new Map();
  const stack = [root];
  while (stack.length) {
    const node = stack.pop()!;
    if (!node.children.length) continue;
    const key = positionKey(node.fen);
    const moves = index.get(key) ?? new Map<string, TreeNode>();
    for (const child of node.children) {
      if (child.san && !moves.has(child.san)) moves.set(child.san, child);
    }
    index.set(key, moves);
    for (let i = node.children.length - 1; i >= 0; --i) stack.push(node.children[i]);
  }
  indexes.set(root, index);
  return index;
}

// Keep this branch's notes and response set first. The trainee may also
// borrow answers from other occurrences. Maia borrows only at a leaf.
// Do not reconnect a repeated position indefinitely in Full line mode.
export function savedMoves(trail: readonly TreeNode[], trainee: boolean): TreeNode[] {
  const node = trail[trail.length - 1];
  const moves = new Map<string, TreeNode>();
  for (const child of node.children) {
    if (child.san && !moves.has(child.san)) moves.set(child.san, child);
  }
  if (trainee || !moves.size) {
    const key = positionKey(node.fen);
    const other = movesByPosition(trail[0]).get(key);
    if (other && !trail.slice(0, -1).some((n) => positionKey(n.fen) === key)) {
      for (const [san, child] of other) if (!moves.has(san)) moves.set(san, child);
    }
  }
  return [...moves.values()];
}

// A transposition can follow a longer or shorter route than its source.
// Display the actual ply without changing the saved nodes or their clocks.
export function moveLabel(trail: readonly TreeNode[], node: TreeNode): string {
  if (!node.san) return "Start";
  const start = trail[0].fen.split(" ");
  const ply = (start[1] === "b" ? 1 : 0) + trail.lastIndexOf(node) - 1;
  return (Number(start[5]) + Math.floor(ply / 2)) + (ply % 2 ? "..." : ".") + node.san;
}

// Maia uses move history. A FEN lookup alone would merge distinct move orders.
export function historyKey(trail: readonly TreeNode[]): string {
  const start = positionKey(trail[0].fen);
  return start + "|" + trail.slice(1).map((n) => n.san).join(" ");
}

export function startTrail(root: TreeNode, path: readonly number[]) {
  const trail = [root];
  for (const index of path) {
    const child = trail[trail.length - 1].children[index];
    if (!child) throw new Error("This repertoire start is invalid. Choose another start in Build.");
    trail.push(child);
  }
  return trail;
}

export function answer(trail: readonly TreeNode[], san: string) {
  return savedMoves(trail, true).find((child) => child.san === san);
}

export function replyChoices(
  trail: readonly TreeNode[], policy: Policy | null, rating: number, limit: number,
): Choice[] {
  const unique = savedMoves(trail, false);
  if (unique.length < 2) return unique.map((node) => ({ node, probability: 1 }));
  const col = policy?.ratings.indexOf(rating) ?? -1;
  const row = policy?.positions[historyKey(trail)];
  const choices = unique.map((node) => {
    const probability = node.san ? row?.[node.san]?.[col] : undefined;
    if (probability === undefined || !Number.isFinite(probability) || probability <= 0 || probability > 1) {
      throw new Error("No Maia predictions for this move order. Rebuild the PGN with the latest Maia tools.");
    }
    return { node, probability };
  });
  choices.sort((a, b) => b.probability - a.probability);
  const selected = limit > 0 ? choices.slice(0, limit) : choices;
  const total = selected.reduce((sum, item) => sum + item.probability, 0);
  return selected.map(({ node, probability }) => ({ node, probability: probability / total }));
}

export function pickReply(choices: readonly Choice[], draw: number) {
  if (!choices.length || !(draw >= 0 && draw < 1)) throw new Error("Invalid reply draw.");
  let threshold = 0;
  for (const choice of choices) {
    threshold += choice.probability;
    if (draw < threshold) return choice.node;
  }
  return choices[choices.length - 1].node;
}

export function scoreMove(score: Score, firstTry: boolean, ms: number): Score {
  const streak = firstTry ? score.streak + 1 : 0;
  return {
    total: score.total + 1,
    clean: score.clean + Number(firstTry),
    fast: score.fast + Number(firstTry && ms >= 0 && ms <= 3000),
    streak,
    best: Math.max(score.best, streak),
  };
}

// PGN supplemental tags keep each value short and can be reordered by editors.
// Only inspect the leading tag section, never marker-like text in comments.
export function isMaiaStudy(pgn: string): boolean {
  for (const raw of pgn.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("%")) continue;
    if (!line.startsWith("[")) break;
    if (/^\[MaiaPractice\s+"1"\s*\]$/.test(line)) return true;
  }
  return false;
}

export function embeddedPolicy(tags?: Partial<Record<string, string>> | null): string | null {
  if (tags?.MaiaPractice !== "1") return null;
  const keys = Object.keys(tags).filter((k) => /^MaiaData\d{4}$/.test(k)).sort();
  const invalid = new Error("Incomplete Maia data in this PGN. Reopen the original study or choose a saved probability file.");
  if (!keys.length) throw invalid;
  const parts = keys.map((key, index) => {
    const part = tags[key];
    if (key !== "MaiaData" + String(index).padStart(4, "0") ||
        !part || part.length > 224 || !/^[A-Za-z0-9+/]+={0,2}$/.test(part)) throw invalid;
    return part;
  });
  try {
    const bytes = Uint8Array.from(atob(parts.join("")), (c) => c.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw invalid;
  }
}

// Each pending reply or user move owns its clock. A detached panel contributes
// no time, including across repeated mount/cleanup cycles in React StrictMode.
export function turnClock(now = () => performance.now()) {
  let total = 0;
  let since: number | undefined;
  return {
    resume() {
      since ??= now();
    },
    pause() {
      if (since !== undefined) total += now() - since;
      since = undefined;
    },
    elapsed() {
      return total + (since === undefined ? 0 : now() - since);
    },
  };
}
