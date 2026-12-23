import { Alert, Badge, Box, Button, Checkbox, Group, Paper, Portal, Select, SimpleGrid, Stack, Text } from "@mantine/core";
import { readTextFile } from "@tauri-apps/plugin-fs";
import { type NormalMove, parseSquare } from "chessops";
import { chessgroundDests, chessgroundMove } from "chessops/compat";
import { makeSan } from "chessops/san";
import { useAtomValue } from "jotai";
import { useContext, useEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import { Chessground } from "@/chessground/Chessground";
import { currentTabAtom, isCompactLayoutAtom, showCoordinatesAtom, showDestsAtom } from "@/state/atoms";
import classes from "@/styles/Chessboard.module.css";
import { positionFromFen } from "@/utils/chessops";
import { getTabFile } from "@/utils/tabs";
import type { TreeNode } from "@/utils/treeReducer";
import PromotionModal from "../../boards/PromotionModal";
import Comment from "../../common/Comment";
import { TreeStateContext } from "../../common/TreeStateContext";
import { answer, type Choice, embeddedPolicy, emptyScore, parsePolicy, pickReply, type Policy, replyChoices, scoreMove, startTrail } from "./maia";

type Phase = "ready" | "play" | "reply" | "pause" | "done" | "error";
type Reply = { options: Choice[]; chosen: TreeNode; repeated: boolean };

function label(node: TreeNode) {
  const [, next, , , , count] = node.fen.split(" ");
  return node.san ? (next === "w" ? (Number(count) - 1) + "..." : count + ".") + node.san : "Start";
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
  const [policy, setPolicy] = useState<Policy | null>(null);
  const [loading, setLoading] = useState(true);
  const [rating, setRating] = useState(1500);
  const [limit, setLimit] = useState(2);
  const [length, setLength] = useState(6);
  const [fromStart, setFromStart] = useState(true);
  const [pause, setPause] = useState(false);
  const [phase, setPhase] = useState<Phase>("ready");
  const [trail, setTrail] = useState<TreeNode[]>([root]);
  const [replay, setReplay] = useState<TreeNode[]>([]);
  const [reply, setReply] = useState<Reply | null>(null);
  const [hint, setHint] = useState(false);
  const [miss, setMiss] = useState("");
  const [message, setMessage] = useState("");
  const [last, setLast] = useState<{ node: TreeNode; ms: number; clean: boolean } | null>(null);
  const [score, setScore] = useState(emptyScore);
  const [round, setRound] = useState(emptyScore);
  const [promotion, setPromotion] = useState<NormalMove | null>(null);
  const [revision, setRevision] = useState(0);
  const clock = useRef(0);
  const node = phase === "ready" ? root : trail[trail.length - 1];
  const [pos] = positionFromFen(node.fen);
  const playing = phase === "play";
  const active = playing || phase === "reply" || phase === "pause";
  const canPlay = playing && !!pos && pos.turn === player && !promotion;

  function load(text: string) {
    const next = parsePolicy(text);
    setPolicy(next);
    setRating((previous) => next.ratings.includes(previous) ? previous : next.ratings[0]);
    setMessage("");
  }

  useEffect(() => {
    let cancelled = false;
    async function read() {
      try {
        const embedded = embeddedPolicy(headers.other);
        if (embedded !== null) {
          if (!cancelled) load(embedded);
          return;
        }
        if (!file?.path) throw new Error();
        const text = await readTextFile(file.path + ".maia.json");
        if (!cancelled) load(text);
      } catch (e) {
        if (!cancelled) {
          setPolicy(null);
          setMessage(headers.other?.MaiaPractice === "1" ? describe(e) :
            "This PGN has no built-in Maia data. Open a Maia study or load a probability file below.");
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void read();
    return () => { cancelled = true; };
  }, [file?.path, headers.other]);

  function arrive(next: TreeNode[], finished = false, wait = false) {
    const current = next[next.length - 1];
    setTrail(next);
    setPromotion(null);
    setHint(false);
    setMiss("");
    if (finished || current.children.length === 0) setPhase("done");
    else if (current.fen.split(" ")[1] === player[0]) {
      clock.current = performance.now();
      setPhase("play");
    } else setPhase(wait ? "pause" : "reply");
  }

  function begin(repeat = false) {
    try {
      const first = startTrail(root, fromStart ? headers.start ?? [] : []);
      setReplay(repeat ? trail : []);
      setMessage("");
      setLast(null);
      setReply(null);
      setRound(emptyScore);
      arrive(first);
    } catch (e) {
      setPhase("error");
      setMessage(describe(e));
    }
  }

  useEffect(() => {
    if (phase !== "reply") return;
    const timer = window.setTimeout(() => {
      try {
        const options = replyChoices(trail, policy, rating, limit);
        const same = replay[trail.length];
        const repeated = !!same && options.some((c) => c.node === same);
        const chosen = repeated ? same : pickReply(options, Math.random());
        setReply({ options, chosen, repeated });
        arrive([...trail, chosen]);
      } catch (e) {
        setMessage(describe(e));
        setPhase("error");
      }
    }, 450);
    return () => window.clearTimeout(timer);
  }, [phase, trail, policy, rating, limit, replay, player]);

  function submit(move: NormalMove) {
    if (!playing || !pos || pos.turn !== player) return;
    setPromotion(null);
    const san = makeSan(pos, move);
    const child = answer(node, san);
    if (!child) {
      setRevision((n) => n + 1);
      setMiss(san);
      return;
    }
    const ms = performance.now() - clock.current;
    const clean = !hint && !miss;
    const nextRound = scoreMove(round, clean, ms);
    setRound(nextRound);
    setScore((old) => scoreMove(old, clean, ms));
    setLast({ node: child, ms, clean });
    if (child !== replay[trail.length]) setReplay([]);
    arrive([...trail, child], length > 0 && nextRound.total >= length, pause);
  }

  const notes = (
    <Stack gap="xs" p="sm" style={{ overflowY: "auto", maxHeight: "100%" }}>
      <Text size="xs" c="dimmed" fw={600}>Played line</Text>
      <Group gap={6}>
        {trail.slice(1).map((move, i) => <Text key={i} size="sm" fw={move === node ? 700 : 400}>{label(move)}</Text>)}
        {trail.length === 1 && <Text size="sm">Start position</Text>}
      </Group>
      {last && (
        <Paper withBorder p="sm">
          <Text size="sm" fw={700} c={last.clean ? "teal" : "orange"}>
            {label(last.node)} · {last.clean ? "First try" : "Assisted"} · {(last.ms / 1000).toFixed(1)} s
          </Text>
          {last.node.comment && <Comment comment={last.node.comment} />}
        </Paper>
      )}
      {reply && (
        <details key={trail.length}>
          <summary style={{ cursor: "pointer", fontSize: "0.85rem" }}>
            {reply.repeated ? "Replay" : "Maia3"} · {label(reply.chosen)} · Reply odds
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
              cancelMove={() => setPromotion(null)}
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
                    setPromotion({ from, to });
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
        {message && <Alert color="orange">{message}</Alert>}
        {phase === "ready" || phase === "error" ? (
          <>
            <Button disabled={loading || !root.children.length} onClick={() => begin()}>Start round</Button>
            <Group grow>
              <Select label="Maia3 rating" value={String(rating)} allowDeselect={false}
                data={(policy?.ratings ?? [1500]).map(String)} onChange={(v) => { if (v) setRating(Number(v)); }} />
              <Select label="Your moves" value={String(length)} allowDeselect={false}
                data={["4", "6", "10", { label: "Full line", value: "0" }]} onChange={(v) => { if (v) setLength(Number(v)); }} />
            </Group>
            <Select label="Opponent replies" allowDeselect={false} value={String(limit)}
              data={[{ label: "Most likely only", value: "1" }, { label: "Top two · weighted", value: "2" }, { label: "All saved · weighted", value: "0" }]}
              onChange={(v) => { if (v) setLimit(Number(v)); }} />
            {!!headers.start?.length && <Checkbox label="Use the repertoire start position" checked={fromStart} onChange={(e) => setFromStart(e.currentTarget.checked)} />}
            <Checkbox label="Pause after my move to study the plan" checked={pause} onChange={(e) => setPause(e.currentTarget.checked)} />
            <Text size="xs" c="dimmed">
              {loading ? "Looking for Maia3 probabilities…" : policy ? policy.model + " · Local probabilities ready" : "Without a cache only forced replies can be played."}
            </Text>
            <details>
              <summary style={{ cursor: "pointer" }}>Load a different probability file</summary>
              <input aria-label="Choose a Maia3 probability file" type="file" accept=".json" disabled={loading}
              style={{ maxWidth: "100%" }} onChange={async (event) => {
                const f = event.currentTarget.files?.[0];
                if (!f) return;
                setLoading(true);
                try { load(await f.text()); } catch (e) { setPolicy(null); setMessage(describe(e)); }
                finally { setLoading(false); }
              }} />
            </details>
          </>
        ) : (
          <>
            <Text size="xs" c="dimmed">Maia3 {rating} · {limit === 2 ? "Top two" : limit === 1 ? "Most likely" : "All saved"} · {round.total}{length > 0 ? "/" + length : ""} played · Best streak {score.best}</Text>
            {playing && (
              <>
                <Text fw={600}>{node.san ? label(node) + " · " : ""}Your move</Text>
                {node.comment && <Comment comment={node.comment} />}
                {miss && <Alert color="orange">{miss} is outside this line. Try again.</Alert>}
                {hint ? <Text fw={600}>Saved moves · {node.children.map((c) => c.san).join(" / ")}</Text>
                  : <Button variant="light" onClick={() => setHint(true)}>Show saved moves</Button>}
              </>
            )}
            {phase === "reply" && <Text c="dimmed">Maia3 is replying…</Text>}
            {phase === "pause" && <Button onClick={() => setPhase("reply")}>Continue</Button>}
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
              setPhase("ready"); setPromotion(null); setTrail([root]); setLast(null); setReply(null);
              setHint(false); setMiss(""); setMessage("");
            }}>{active ? "Stop round" : "Settings"}</Button>
          </>
        )}
        {compact && notes}
      </Stack>
    </>
  );
}
