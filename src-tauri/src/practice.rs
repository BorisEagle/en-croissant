//! One bounded UCI worker for opening practice, separate from analysis engines.
use crate::engine::{parse_fen_and_apply_moves, BaseEngine, EngineOption, GoMode};
use std::{collections::BTreeMap, path::PathBuf, sync::Arc, time::Duration};
use tokio::{sync::Mutex, time::timeout};

struct Worker {
    path: PathBuf,
    options: Vec<EngineOption>,
    engine: BaseEngine,
    last_used: std::time::Instant,
}

#[derive(Default)]
pub struct PracticeEngine(Arc<Mutex<Option<Worker>>>);

impl PracticeEngine {
    pub fn shutdown(&self) {
        if let Ok(mut slot) = self.0.try_lock() {
            slot.take();
        }
    }
}

fn maia_launcher(path: &std::path::Path) -> bool {
    matches!(
        path.file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str(),
        "maia3-79m" | "maia3-23m" | "maia3-5m" | "maia3-3m-ablation" | "maia3-uci"
    )
}

async fn read_ranked(engine: &mut BaseEngine) -> Result<Vec<String>, String> {
    let reader = engine.reader_mut().ok_or("Engine disconnected")?;
    let mut ranked = BTreeMap::new();
    while let Some(line) = reader.next_line().await.map_err(|e| e.to_string())? {
        let words: Vec<_> = line.split_whitespace().collect();
        let after = |key: &str| {
            words
                .iter()
                .position(|w| *w == key)
                .and_then(|i| words.get(i + 1))
                .copied()
        };
        match words.first().copied() {
            Some("info") if words.get(1) != Some(&"string") => {
                if let Some(first) = after("pv") {
                    let rank = after("multipv")
                        .and_then(|x| x.parse::<u16>().ok())
                        .unwrap_or(1);
                    ranked.insert(rank, first.to_string());
                }
            }
            Some("bestmove") => {
                let mut moves = Vec::new();
                if let Some(best) = words.get(1) {
                    moves.push(best.to_string());
                }
                for mv in ranked.into_values() {
                    if !moves.contains(&mv) {
                        moves.push(mv);
                    }
                }
                return Ok(moves);
            }
            _ => {}
        }
    }
    Err("Engine exited before bestmove".into())
}

#[tauri::command]
#[specta::specta]
pub async fn practice_moves(
    state: tauri::State<'_, PracticeEngine>,
    path: PathBuf,
    fen: String,
    moves: Vec<String>,
    candidates: Vec<String>,
    options: Vec<EngineOption>,
    mode: GoMode,
) -> Result<Vec<String>, String> {
    let unsafe_text = |s: &str| s.contains(['\r', '\n', '\0']);
    if unsafe_text(&fen)
        || moves.iter().any(|m| unsafe_text(m))
        || options
            .iter()
            .any(|o| unsafe_text(&o.name) || unsafe_text(&o.value))
        || candidates.is_empty()
        || candidates.len() > 256
        || !matches!(
            mode,
            GoMode::Time(1..=30000) | GoMode::Depth(1..=100) | GoMode::Nodes(1..=1000000000)
        )
    {
        return Err("Invalid practice search settings".into());
    }
    let pos = parse_fen_and_apply_moves(&fen, &moves).map_err(|e| e.to_string())?;
    for candidate in &candidates {
        let uci =
            shakmaty::uci::UciMove::from_ascii(candidate.as_bytes()).map_err(|e| e.to_string())?;
        if unsafe_text(candidate) || uci.to_move(&pos).is_err() {
            return Err("Illegal repertoire candidate".into());
        }
    }
    let mut slot = state.inner().0.lock().await;
    let maia = maia_launcher(&path);
    let search = async {
        if !slot
            .as_ref()
            .is_some_and(|w| w.path == path && w.options == options)
        {
            slot.take();
            let args: &[&str] = if maia {
                &["--use-uci-history", "--local-files-only"]
            } else {
                &[]
            };
            let mut engine = BaseEngine::spawn_with_args(path.clone(), args)
                .await
                .map_err(|e| e.to_string())?;
            engine.init_uci().await.map_err(|e| e.to_string())?;
            for opt in &options {
                engine
                    .set_option(&opt.name, &opt.value)
                    .await
                    .map_err(|e| e.to_string())?;
            }
            engine.send("isready").await.map_err(|e| e.to_string())?;
            engine
                .wait_for("readyok")
                .await
                .map_err(|e| e.to_string())?;
            *slot = Some(Worker {
                path,
                options,
                engine,
                last_used: std::time::Instant::now(),
            });
        }
        let worker = slot.as_mut().unwrap();
        worker
            .engine
            .set_position(&fen, &moves)
            .await
            .map_err(|e| e.to_string())?;
        let mut go = mode.to_uci_string();
        if !maia {
            go.push_str(" searchmoves ");
            go.push_str(&candidates.join(" "));
        }
        worker.engine.send(&go).await.map_err(|e| e.to_string())?;
        let result = read_ranked(&mut worker.engine).await?;
        worker.last_used = std::time::Instant::now();
        Ok::<_, String>(result)
    };
    let result = timeout(Duration::from_secs(60), search)
        .await
        .unwrap_or_else(|_| {
            Err("Engine timed out. Reduce search limits or check the engine.".into())
        });
    if result.is_err() {
        slot.take();
    } else {
        let pool = state.inner().0.clone();
        tauri::async_runtime::spawn(async move {
            let idle = Duration::from_secs(90);
            tokio::time::sleep(idle).await;
            let mut slot = pool.lock().await;
            if slot.as_ref().is_some_and(|w| w.last_used.elapsed() >= idle) {
                slot.take();
            }
        });
    }
    result
}
