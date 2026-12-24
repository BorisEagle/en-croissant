import { Alert, Badge, Box, Button, Checkbox, Group, Paper, Portal, Select, SimpleGrid, Stack, Text } from "@mantine/core";
import { readTextFile } from "@tauri-apps/plugin-fs";
import { type NormalMove, parseSquare } from "chessops";
import { chessgroundDests, chessgroundMove } from "chessops/compat";
import { makeSan } from "chessops/san";
import { useAtomValue } from "jotai";
import { useContext, useEffect, useLayoutEffect, useState } from "react";
import { createStore, useStore } from "zustand";
import { Chessground } from "@/chessground/Chessground";
import { currentTabAtom, enginesAtom, sessionsAtom, isCompactLayoutAtom, showCoordinatesAtom, showDestsAtom } from "@/state/atoms";
import type { TreeStore } from "@/state/store/tree";
import classes from "@/styles/Chessboard.module.css";
import { positionFromFen } from "@/utils/chessops";
import type { LocalEngine } from "@/utils/engines";
import { defaults, type Source } from "./sources";
import OpponentSettings from "./OpponentSettings";
import { opponent } from "./live";
import { getTabFile } from "@/utils/tabs";
import type { TreeNode } from "@/utils/treeReducer";
import PromotionModal from "../../boards/PromotionModal";
import Comment from "../../common/Comment";
import { TreeStateContext } from "../../common/TreeStateContext";
import { answer, type Choice, embeddedPolicy, emptyScore, parsePolicy, pickReply, type Policy, savedMoves, moveLabel, scoreMove, startTrail, turnClock } from "./maia";

type Phase = "ready" | "play" | "reply" | "pause" | "done" | "error";
type Reply = { options: Choice[]; chosen: TreeNode; repeated: boolean; label: string; warning: string };

type Session = {
  source: Source;
  policy: Policy | null;
  loading: boolean;
  initialized: boolean;
  rating: number;
  limit: number;
  length: number;
  fromStart: boolean;
  pause: boolean;
  phase: Phase;
  trail: TreeNode[];
  replay: TreeNode[];
  reply: Reply | null;
  hint: boolean;
  miss: string;
  message: string;
  last: { node: TreeNode; ms: number; clean: boolean } | null;
  score: typeof emptyScore;
  round: typeof emptyScore;
  promotion: NormalMove | null;
  clock: ReturnType<typeof turnClock>;
};

function newSession(root: TreeNode) {
  return createStore<Session>(() => ({
    source: defaults(), policy: null, loading: true, initialized: false, rating: 1500, limit: 2, length: 6,
    fromStart: true, pause: false, phase: "ready", trail: [root], replay: [],
    reply: null, hint: false, miss: "", message: "", last: null,
    score: emptyScore, round: emptyScore, promotion: null, clock: turnClock(),
  }));
}

// The tree store lives above the board's unmounting Tabs.Panel. Its lifetime
// matches the open tab, even for two copies of one PGN. A replaced game tree
// gets a fresh session so a trail can never refer into a different study.
const sessions = new WeakMap<TreeStore, WeakMap<TreeNode, ReturnType<typeof newSession>>>();

function sessionFor(board: TreeStore, root: TreeNode) {
  let games = sessions.get(board);
  if (!games) {
    games = new WeakMap();
    sessions.set(board, games);
  }
  let session = games.get(root);
  if (!session) {
    session = newSession(root);
    games.set(root, session);
  }
  return session;
}

function loadPolicy(session: ReturnType<typeof newSession>, text: string) {
  const policy = parsePolicy(text);
  session.setState(({ rating }) => ({
    policy, rating: policy.ratings.includes(rating) ? rating : policy.ratings[0],
    initialized: true, loading: false, message: "",
  }));
}

function describe(error: unknown) {
  return error instanceof Error ? error.message : "Could not read the Maia3 cache.";
}

// Play on a private trail of existing nodes. Never insert an attempted move into
// the study, move its cursor, modify comments, or grade a spaced-repetition card.
export default function MaiaPractice() {
  const store = useContext(TreeStateContext)!;
  const root = useStore(store, (s) => s.root);
  const headers = useStore(store, (s) => s.headers);
  const player = headers.orientation ?? "white";
  const file = getTabFile(useAtomValue(currentTabAtom));
  const compact = useAtomValue(isCompactLayoutAtom);
  const coords = useAtomValue(showCoordinatesAtom);
  const showDests = useAtomValue(showDestsAtom);
  const session = sessionFor(store, root);
  const update = session.setState;
  const {
    source, policy, loading, rating, limit, length, fromStart, pause, phase, trail,
    replay, reply, hint, miss, message, last, score, round, promotion, clock,
  } = useStore(session);
  const engines = (useAtomValue(enginesAtom) ?? []).filter((e): e is LocalEngine => e.type === "local");
  const engine = engines.find(e => e.id === source.engineId);
  const token = useAtomValue(sessionsAtom).find(s => s.lichess?.accessToken)?.lichess?.accessToken;
  const only = source.online && source.share === 100;
  const embedded = !only && !source.engineId;
  const localName = source.engineId ? engine?.name ?? "Engine" : "Maia3 " + rating;
  const opponentName = only ? "Lichess" : localName + (source.online ? " + Lichess " + source.share + "%" : "");
  const [revision, setRevision] = useState(0);
  const node = phase === "ready" ? root : trail[trail.length - 1];
  const [pos] = positionFromFen(node.fen);
  const playing = phase === "play";
  const active = playing || phase === "reply" || phase === "pause";
  const canPlay = playing && !!pos && pos.turn === player && !promotion;

  // Retry an interrupted initial read, but preserve manual policy overrides.
  useEffect(() => {
    if (session.getState().initialized) return;
    let cancelled = false;
    async function read() {
      try {
        const embedded = embeddedPolicy(headers.other);
        if (embedded === null && !file?.path) throw new Error();
        const text = embedded ?? await readTextFile(file?.path + ".maia.json");
        if (!cancelled) loadPolicy(session, text);
      } catch (e) {
        if (!cancelled) update({
          initialized: true, loading: false, policy: null,
          message: headers.other?.MaiaPractice === "1" ? describe(e) :
            "This PGN has no built-in Maia data. Choose a local engine, Lichess only or a probability file.",
        });
      }
    }
    void read();
    return () => { cancelled = true; };
  }, [session, update, file?.path, headers.other]);

  function arrive(next: TreeNode[], finished = false, wait = false) {
    const current = next[next.length - 1];
    let phase: Phase;
    const trainee = current.fen.split(" ")[1] === player[0];
    if (finished || !savedMoves(next, trainee).length) phase = "done";
    else if (trainee) phase = "play";
    else phase = wait ? "pause" : "reply";
    update({ trail: next, promotion: null, hint: false, miss: "", phase, clock: turnClock() });
  }

  function begin(repeat = false) {
    try {
      const first = startTrail(root, fromStart ? headers.start ?? [] : []);
      update({ replay: repeat ? trail : [], message: "", last: null, reply: null, round: emptyScore });
      arrive(first);
    } catch (e) {
      update({ phase: "error", message: describe(e) });
    }
  }

  useLayoutEffect(() => {
    if (phase !== "play" && phase !== "reply") return;
    clock.resume();
    if (phase === "play") return clock.pause;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = window.setTimeout(async () => {
      try {
        const same = replay[trail.length];
        const repeated = !!same && savedMoves(trail, false).includes(same);
        const result = repeated ? { options: [], label: "Replay", warning: "" }
          : await opponent(trail, source, policy, rating, limit, engine, token, signal);
        if (signal.aborted || session.getState().clock !== clock) return;
        const chosen = repeated ? same : pickReply(result.options, Math.random());
        update({ reply: { ...result, chosen, repeated } });
        arrive([...trail, chosen]);
      } catch (e) {
        if (!signal.aborted && session.getState().clock === clock)
          update({ message: describe(e), phase: "error" });
      }
    }, Math.max(0, 450 - clock.elapsed()));
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      clock.pause();
    };
  }, [phase, trail, policy, rating, limit, replay, player, clock, update, session, source, engine, token]);

  function submit(move: NormalMove) {
    if (!playing || !pos || pos.turn !== player) return;
    update({ promotion: null });
    const san = makeSan(pos, move);
    const child = answer(trail, san);
    if (!child) {
      setRevision((n) => n + 1);
      update({ miss: san });
      return;
    }
    const ms = clock.elapsed();
    const clean = !hint && !miss;
    const nextRound = scoreMove(round, clean, ms);
    update({
      round: nextRound, score: scoreMove(score, clean, ms),
      last: { node: child, ms, clean },
      replay: child === replay[trail.length] ? replay : [],
    });
    arrive([...trail, child], length > 0 && nextRound.total >= length, pause);
  }

  const notes = (
    <Stack gap="xs" p="sm" style={{ overflowY: "auto", maxHeight: "100%" }}>
      <Text size="xs" c="dimmed" fw={600}>Played line</Text>
      <Group gap={6}>
        {trail.slice(1).map((move, i) => <Text key={i} size="sm" fw={move === node ? 700 : 400}>{moveLabel(trail, move)}</Text>)}
        {trail.length === 1 && <Text size="sm">Start position</Text>}
      </Group>
      {last && (
        <Paper withBorder p="sm">
          <Text size="sm" fw={700} c={last.clean ? "teal" : "orange"}>
            {moveLabel(trail, last.node)} · {last.clean ? "First try" : "Assisted"} · {(last.ms / 1000).toFixed(1)} s
          </Text>
          {last.node.comment && <Comment comment={last.node.comment} />}
        </Paper>
      )}
      {reply && (
        <details key={trail.length}>
          <summary style={{ cursor: "pointer", fontSize: "0.85rem" }}>
            {reply.label} · {moveLabel(trail, reply.chosen)}{!reply.repeated && " · Reply odds"}
          </summary>
          {reply.options.map((c) => (
            <Group key={c.node.san} justify="space-between">
              <Text size="sm" fw={c.node === reply.chosen ? 700 : 400}>{c.node.san}</Text>
              <Text size="sm">{(100 * c.probability).toFixed(1)}%</Text>
            </Group>
          ))}
          <Text size="xs" c="dimmed">Odds among enabled replies. Replays follow the earlier line until you deviate.</Text>
        </details>
      )}
    </Stack>
  );

  return (
    <>
      <Portal target="#left" style={{ height: "100%" }}>
        <Box h="100%" style={{ display: "grid", placeItems: "center", containerType: "size" }}>
          <div className={classes.chessboard} style={{ width: "min(98cqw, 98cqh)" }}>
            <PromotionModal pendingMove={promotion} turn={player} orientation={player}
              cancelMove={() => update({ promotion: null })}
              confirmMove={(role) => { if (promotion) submit({ ...promotion, promotion: role }); }} />
            <Chessground key={revision} fen={node.fen} orientation={player}
              turnColor={pos?.turn} check={pos?.isCheck()} lastMove={node.move ? chessgroundMove(node.move) : undefined}
              coordinates={coords !== "no"} coordinatesOnSquares={coords === "all"}
              premovable={{ enabled: false }}
              drawable={{ enabled: true, visible: true, autoShapes: playing && !hint ? [] : node.shapes }}
              movable={{
                free: false, color: canPlay ? player : undefined, showDests,
                dests: canPlay && pos ? chessgroundDests(pos) : new Map(),
                events: { after(orig, dest) {
                  if (!canPlay || !pos) return;
                  const from = parseSquare(orig)!;
                  const to = parseSquare(dest)!;
                  if (pos.board.get(from)?.role === "pawn" && (dest[1] === "8" || dest[1] === "1")) {
                    update({ promotion: { from, to } });
                  } else submit({ from, to });
                } },
              }}
            />
          </div>
        </Box>
      </Portal>
      {!compact && <Portal target="#bottomRight" style={{ height: "100%" }}>
        <Paper withBorder h="100%">{notes}</Paper>
      </Portal>}
      <Stack gap="sm" p="sm">
        <Group justify="space-between">
          <Text fw={700}>Maia3 · Play a line</Text>
          <Badge variant="light">You play {player}</Badge>
        </Group>
        <SimpleGrid cols={3} spacing="xs">
          {[
            ["First try", score.clean + "/" + score.total],
            ["Within 3 s", score.fast + "/" + score.total],
            ["Streak", String(hint || miss ? 0 : score.streak)],
          ].map(([title, value]) => (
            <Paper key={title} withBorder p="xs">
              <Text size="xs" c="dimmed">{title}</Text><Text fw={700}>{value}</Text>
            </Paper>
          ))}
        </SimpleGrid>
        {message && (embedded || phase === "error") && <Alert color="orange">{message}</Alert>}
        {reply?.warning && phase !== "error" && <Alert color="orange">{reply.warning}</Alert>}
        {phase === "ready" || phase === "error" ? (
          <>
            <Button disabled={loading || !root.children.length || (source.online && !token) || (!only && !!source.engineId && !engine)} onClick={() => begin()}>Start round</Button>
            <OpponentSettings source={source} engines={engines} connected={!!token}
              change={patch => update({ source: { ...source, ...patch }, message: "", phase: "ready" })} />
            <Group grow>
              {embedded && <Select label="Maia3 rating" value={String(rating)} allowDeselect={false}
                data={(policy?.ratings ?? [1500]).map(String)} onChange={(v) => { if (v) update({ rating: Number(v) }); }} />}
              <Select label="Your moves" value={String(length)} allowDeselect={false}
                data={["4", "6", "10", { label: "Full line", value: "0" }]} onChange={(v) => { if (v) update({ length: Number(v) }); }} />
            </Group>
            <Select label="Opponent replies" allowDeselect={false} value={String(limit)}
              data={[{ label: "Most likely only", value: "1" }, { label: "Top two · weighted", value: "2" }, { label: "All saved · weighted", value: "0" }]}
              onChange={(v) => { if (v) update({ limit: Number(v) }); }} />
            {!!headers.start?.length && <Checkbox label="Use the repertoire start position" checked={fromStart} onChange={(e) => update({ fromStart: e.currentTarget.checked })} />}
            <Checkbox label="Pause after my move to study the plan" checked={pause} onChange={(e) => update({ pause: e.currentTarget.checked })} />
            {embedded && <>
            <Text size="xs" c="dimmed">
              {loading ? "Looking for Maia3 probabilities…" : policy ? policy.model + " · Local probabilities ready" : "Choose an installed engine or Lichess only for forks without Maia data."}
            </Text>
            <details>
              <summary style={{ cursor: "pointer" }}>Load a different probability file</summary>
              <input aria-label="Choose a Maia3 probability file" type="file" accept=".json" disabled={loading}
              style={{ maxWidth: "100%" }} onChange={async (event) => {
                const f = event.currentTarget.files?.[0];
                if (!f) return;
                update({ loading: true });
                try { loadPolicy(session, await f.text()); }
                catch (e) { update({ policy: null, message: describe(e), loading: false }); }
              }} />
            </details>
            </>}
          </>
        ) : (
          <>
            <Text size="xs" c="dimmed">{opponentName} · {limit === 2 ? "Top two" : limit === 1 ? "Most likely" : "All saved"} · {round.total}{length > 0 ? "/" + length : ""} played · Best streak {score.best}</Text>
            {playing && (
              <>
                <Text fw={600}>{node.san ? moveLabel(trail, node) + " · " : ""}Your move</Text>
                {node.comment && <Comment comment={node.comment} />}
                {miss && <Alert color="orange">{miss} is outside this line. Try again.</Alert>}
                {hint ? <Text fw={600}>Saved moves · {savedMoves(trail, true).map((c) => c.san).join(" / ")}</Text>
                  : <Button variant="light" onClick={() => update({ hint: true })}>Show saved moves</Button>}
              </>
            )}
            {phase === "reply" && <Text c="dimmed">{opponentName} is replying…</Text>}
            {phase === "pause" && <Button onClick={() => update({ phase: "reply" })}>Continue</Button>}
            {phase === "done" && (
              <>
                <Text fw={700} c="teal">{round.total > 0 && round.clean === round.total ? "Perfect round" : "Round complete"}</Text>
                <Text size="sm">{round.clean} of {round.total} first try · {round.fast} within three seconds</Text>
                {node !== last?.node && node.comment && <Comment comment={node.comment} />}
                <Group grow>
                  <Button onClick={() => begin()}>New line</Button>
                  <Button variant="light" onClick={() => begin(true)}>Repeat line</Button>
                </Group>
              </>
            )}
            <Button variant="subtle" onClick={() => {
              update({ phase: "ready", promotion: null, trail: [root], last: null,
                reply: null, hint: false, miss: "", message: "" });
            }}>{active ? "Stop round" : "Settings"}</Button>
          </>
        )}
        {compact && notes}
      </Stack>
    </>
  );
}
