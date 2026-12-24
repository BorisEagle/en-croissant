import { invoke } from "@tauri-apps/api/core";
import type { LocalEngine } from "@/utils/engines";
import { getLichessGames } from "@/utils/lichess/api";
import { lichessGamesOptionsSchema } from "@/utils/lichess/explorer";
import type { TreeNode } from "@/utils/treeReducer";
import { type Policy, positionKey, replyChoices, savedMoves } from "./maia";
import { engineLine, explorerFilters, explorerQueue, optionList, ranked, resolveReplies, type Source } from "./sources";

const lookup = explorerQueue();

export async function opponent(
  trail: TreeNode[], source: Source, policy: Policy | null, rating: number, limit: number,
  engine: LocalEngine | undefined, token: string | undefined, signal: AbortSignal,
) {
  const replies = savedMoves(trail, false);
  const fen = trail[trail.length - 1].fen;
  return resolveReplies(replies, source, limit, signal, source.engineId ? engine?.name ?? "Engine" : "Maia3",
    async () => {
      if (!source.engineId) return replyChoices(trail, policy, rating, 0);
      if (!engine) throw new Error("Choose an installed engine.");
      const line = engineLine(trail, replies);
      const order = await invoke<string[]>("practice_moves", {
        ...line, path: engine.path, options: optionList(source.options), mode: source.mode,
      });
      return ranked(replies, line.candidates, order);
    },
    async () => {
      if (!token) throw new Error("Connect a Lichess account.");
      const filters = lichessGamesOptionsSchema.parse(explorerFilters(source));
      return lookup(JSON.stringify([positionKey(fen), filters]), async () => {
        const cancel = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
        const response = await getLichessGames(fen, filters, token, cancel);
        return response.moves.map(({ san, white, black, draws }) => ({ san, white, black, draws }));
      }, signal);
    });
}
