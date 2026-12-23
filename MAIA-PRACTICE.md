# Maia3 opening practice

Open a repertoire, then click **Practice → Maia → Start round**. Play one continuous line against a simulated opponent. The normal Train tab keeps its own spaced repetition schedule.

## Running on Windows

Sign in to GitHub and open the fork’s **Actions** page. Choose a successful **Maia practice on Windows x64** build for `feature/maia-practice`. Download **En-Croissant-Maia-Windows-x64** under Artifacts. Extract the whole ZIP into a new directory. Launch `en-croissant.exe` from there with WebView2 installed. This is an unsigned test build. Its settings and default Documents/EnCroissantMaia folder are separate from the standard release. Updates are manual.

Use **Ctrl+O** to open a local PGN as a repertoire, or pass its full path on the command line. Keep these files together.

- `Study.pgn` contains the variations, comments and optional starting path. Set the PGN header `[Orientation "black"]` to train as Black. White is the default.
- `Study.info` marks the file as a repertoire. For a new external file, its contents can be `{"type":"repertoire","tags":[]}`.
- `Study.pgn.maia.json` contains Maia3 probabilities. You can also select this file in the Maia tab.

The app reads the saved continuations directly from the selected game. If every opponent move is forced, no prediction file is needed. Stop an active Train session before switching to Maia.

## Practising

1. Use **Most likely only** to establish the main sequence. Switch to **Top two** for focused repetition or **All saved** for the most realistic mix within your study. Initially you play up to six moves per round against Maia3 at 1500 with Top two selected.
2. Play any continuation in the PGN at that point. A legal move outside the study earns a retry on the same board. Notes and reply odds appear beside the board. Turn on **Pause after my move** for an untimed reading break before the next reply.
3. **Repeat line** repeats the opponent's choices until you take a different path. **New line** draws fresh replies, which may coincide. Rounds stop at the chosen depth or the end of the line.
4. Only unassisted first answers count toward your streak. A correct first attempt within three seconds also counts toward quick recall. Each position is scored when solved. Scores last while this practice panel stays open.

## Creating or refreshing the probabilities

Use a Python environment with [CSSLab Maia3](https://github.com/CSSLab/maia3), python-chess, PyTorch and a local Maia3-79M checkpoint. From the repository root run

```sh
python scripts/maia_cache.py "Study.pgn"
```

The script uses the locally cached Maia3-79M weights. You can supply `--checkpoint path/to/maia3-79m.pt`. The output is written beside the PGN. For a file without an Orientation header, match the board orientation with `--side black` or `--side white`.

The model scores all legal moves at opponent forks with both players set to the chosen rating. Each row is keyed by the initial board and exact move history. During play the app keeps only saved replies in this branch, applies the requested limit, and divides each weight by the retained total. No engine process, cloud analysis or game database is needed during a round. A missing weight stops play with a message. Rebuild the file after adding replies or changing the opening or side, then reopen the Maia tab.

## Verification

Run `node --test tests/maia-practice.test.mjs` with Node 24. Windows CI builds the portable package and exercises the actual application with a temporary synthetic study in WebView2. Keep personal PGNs, caches and model weights outside the repository.
