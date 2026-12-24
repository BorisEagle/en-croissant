import { Button, Checkbox, Group, MultiSelect, NumberInput, Select, Stack, Text, TextInput } from "@mantine/core";
import { useEffect, useState } from "react";
import { commands, type UciOptionConfig } from "@/bindings";
import type { LocalEngine } from "@/utils/engines";
import { initialOptions, type Search, type Source } from "./sources";

const speeds = ["ultraBullet", "bullet", "blitz", "rapid", "classical", "correspondence"];
const ratings = [{ label: "Below 1000", value: "0" }, "1000", "1200", "1400", "1600", "1800", "2000", "2200", "2500"];
const limits = { Time: 30000, Depth: 100, Nodes: 1000000000 };
const budgets = { Time: 500, Depth: 12, Nodes: 100000 };

function preset(engine: LocalEngine) {
  return /(?:^|[\\/])maia3-(?:79m|23m|5m|3m-ablation|uci)(?:\.exe)?$/i.test(engine.path);
}

function EngineOptions({ engine, source, change }: {
  engine: LocalEngine; source: Source; change: (patch: Partial<Source>) => void;
}) {
  const [config, setConfig] = useState<UciOptionConfig[] | null>();
  useEffect(() => {
    let active = true;
    commands.getEngineConfig(engine.path).then(result => {
      if (active) setConfig(result.status === "ok" ? result.data.options : null);
    }).catch(() => { if (active) setConfig(null); });
    return () => { active = false; };
  }, [engine.path]);
  const maia = preset(engine);
  const { mode, options } = source;
  return (
    <Stack gap="xs" mt="xs">
      {!maia && <Group grow>
        <Select label="Search limit" allowDeselect={false} value={mode.t} data={["Time", "Depth", "Nodes"]}
          onChange={v => {
            const t = v as Search["t"];
            change({ mode: { t, c: budgets[t] } });
          }} />
        <NumberInput label={mode.t === "Time" ? "Milliseconds" : mode.t} value={mode.c}
          min={1} max={limits[mode.t]} clampBehavior="strict" allowDecimal={false}
          onChange={v => { if (typeof v === "number") change({ mode: { ...mode, c: v } }); }} />
      </Group>}
      {maia && <Text size="xs" c="dimmed">Uses the actual move order. Elo sets both sides. SelfElo and OppoElo override it individually.</Text>}
      {config === undefined && <Text size="sm">Reading UCI options…</Text>}
      {config === null && <Text c="orange" size="sm">Could not read the engine options. Check the engine path.</Text>}
      {config?.map(opt => {
        const name = opt.value.name;
        if (opt.type === "button" || name === "UCI_Chess960") return null;
        const value = options[name] ?? (maia && ["SelfElo", "OppoElo"].includes(name) ? options.Elo : undefined)
          ?? String(opt.value.default ?? "");
        const set = (v: string) => {
          const values = { ...options, [name]: v };
          if (maia && name === "Elo") {
            delete values.SelfElo;
            delete values.OppoElo;
          }
          change({ options: values });
        };
        if (opt.type === "check") return <Checkbox key={name} label={name} checked={value === "true"}
          onChange={e => set(String(e.currentTarget.checked))} />;
        if (opt.type === "combo") return <Select key={name} label={name} value={value}
          allowDeselect={false} data={opt.value.var} onChange={v => { if (v !== null) set(v); }} />;
        if (opt.type === "spin") {
          const min = opt.value.min == null ? undefined : Number(opt.value.min);
          const max = opt.value.max == null ? undefined : Number(opt.value.max);
          return <NumberInput key={name} label={name} value={Number(value)}
            min={min} max={max} allowDecimal={false} clampBehavior="blur"
            onChange={v => { if (typeof v === "number") set(String(v)); }} />;
        }
        return <TextInput key={name} label={name} value={value} onChange={e => set(e.currentTarget.value)} />;
      })}
      <Button size="xs" variant="subtle" onClick={() => change({ options: initialOptions(engine.settings ?? [], maia) })}>
        Reset practice options
      </Button>
    </Stack>
  );
}

export default function OpponentSettings({ source, engines, connected, change }: {
  source: Source; engines: LocalEngine[]; connected: boolean; change: (patch: Partial<Source>) => void;
}) {
  const engine = engines.find(e => e.id === source.engineId);
  const only = source.online && source.share === 100;
  const choices = engines.map(e => ({ label: e.name + " · local", value: e.id }));
  return (
    <Stack gap="xs">
      {!only && <Select label="Engine" allowDeselect={false} value={source.engineId || "embedded"}
        data={[{ label: "Maia3 · saved probabilities", value: "embedded" }, ...choices]}
        onChange={v => {
          const next = engines.find(e => e.id === v);
          change({ engineId: next?.id ?? "", options: next ? initialOptions(next.settings ?? [], preset(next)) : {} });
        }} />}
      {!only && engine && <>
        <Text size="xs" c="dimmed">Live UCI replies use rank weights (4 ∶ 2 ∶ 1…). Practice settings are separate from analysis.</Text>
        <details key={engine.id}>
          <summary style={{ cursor: "pointer" }}>Engine options</summary>
          <EngineOptions engine={engine} source={source} change={change} />
        </details>
      </>}
      <Checkbox label="Use Lichess online stats" disabled={!connected && !source.online}
        checked={source.online} onChange={e => change({ online: e.currentTarget.checked })} />
      {!connected && <Text size="xs" c="dimmed">Connect a Lichess account under Accounts to enable online statistics.</Text>}
      {source.online && connected && <>
        <Text size="xs" c="dimmed">At reply choices, send the position and filters to the Lichess opening explorer. Only saved replies are played.</Text>
        <Select label="Lichess share" allowDeselect={false} value={String(source.share)}
          data={[25, 50, 75, 100].map(n => ({ value: String(n), label: n === 100 ? "Lichess only" : n + "% Lichess · " + (100 - n) + "% engine" }))}
          onChange={v => { if (v) change({ share: Number(v) }); }} />
        <MultiSelect label="Game speeds" value={source.speeds} data={speeds.map(value => ({
          value, label: value === "ultraBullet" ? "UltraBullet" : value[0].toUpperCase() + value.slice(1),
        }))} onChange={v => { if (v.length) change({ speeds: v }); }} />
        <MultiSelect label="Rating groups" data={ratings} value={source.ratings}
          onChange={v => { if (v.length) change({ ratings: v }); }} />
      </>}
    </Stack>
  );
}
