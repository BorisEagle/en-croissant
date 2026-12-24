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

// Maia uses move history. A FEN lookup alone would merge distinct move orders.
export function historyKey(trail: readonly TreeNode[]): string {
  const start = trail[0].fen.split(/\s+/).slice(0, 4).join(" ");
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

export function answer(node: TreeNode, san: string) {
  return node.children.find((child) => child.san === san);
}

export function replyChoices(
  trail: readonly TreeNode[], policy: Policy | null, rating: number, limit: number,
): Choice[] {
  const parent = trail[trail.length - 1];
  const unique = [...new Map(parent.children.map((n) => [n.san, n])).values()];
  if (unique.length < 2) return unique.map((node) => ({ node, probability: 1 }));
  const col = policy?.ratings.indexOf(rating) ?? -1;
  const row = policy?.positions[historyKey(trail)];
  const choices = unique.map((node) => {
    const probability = node.san ? row?.[node.san]?.[col] : undefined;
    if (probability === undefined || !Number.isFinite(probability) || probability <= 0 || probability > 1) {
      throw new Error("No matching probabilities for this line. Load or regenerate the PGN’s Maia3 cache.");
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
