# Maia3 opening practice

Open a self-contained Maia PGN with **Ctrl+O** and click **Start round**. The app selects **Practice → Maia** automatically. Play one continuous line against a simulated opponent. The normal Train tab keeps its own spaced repetition schedule.

## Running on Windows

This unsigned Windows x64 build uses the **standard En Croissant 0.16.2 profile**. It shares settings, engines, databases, account storage, custom paths and the `encroissant://` login handler with the original app. The earlier isolated Maia profile stays separate. Automatic app updates are disabled. The Help menu explains how to update manually.

1. Download **En-Croissant-Maia-Windows-x64** from the successful **Maia practice on Windows x64** run for this revision. Older runs can contain the isolated build.
2. Close both versions. Back up the entire installation folder, both `%APPDATA%\org.encroissant.app` and `%LOCALAPPDATA%\org.encroissant.app`, and your study files (normally `Documents\EnCroissant`). Include any custom data directories.
3. For an existing 0.16.2 Windows x64 installation, replace only `en-croissant.exe` in the installation folder, normally `%LOCALAPPDATA%\en-croissant`. Keep the existing runtime files. Launch from the usual shortcut. Verify engines, accounts and a study before editing. A service may require a new login.
4. To revert, exit the app and restore the original executable there. Restore profile backups only if needed, after saving any newer work separately. Running the app from a different folder can change which executable handles login links.

## One PGN per repertoire

A Maia study contains ordinary PGN moves and annotations plus supplemental tags. You can rename or move the file. The tag `[MaiaPractice "1"]` selects practice mode. Numbered tags `MaiaData0000`, `MaiaData0001`, etc. store the UTF-8 prediction JSON as consecutive Base64 chunks. Other chess programs can ignore these tags. Keep the original in case an editor drops unknown tags on export.

To package a single-game repertoire with an existing prediction file, run `python scripts/maia_pack.py Study.pgn Study-Maia.pgn`. The output is a new file. Regenerate predictions after changing the lines.

### Earlier three-file studies

Open the PGN with **Ctrl+O** and select **Practice → Maia**. Keep these files together.

- `Study.pgn` contains the variations, comments and optional starting path. Set the PGN header `[Orientation "black"]` to train as Black. White is the default.
- `Study.info` marks the file as a repertoire. For a new external file, its contents can be `{"type":"repertoire","tags":[]}`.
- `Study.pgn.maia.json` contains Maia3 probabilities. You can also select this file in the Maia tab.

The app reads the saved continuations directly from the selected game. If every opponent move is forced, no prediction file is needed. Stop an active Train session before switching to Maia.

## Practising

1. Use **Most likely only** to establish the main sequence. Switch to **Top two** for focused repetition or **All saved** for the most realistic mix within your study. Initially you play up to six moves per round against Maia3 at 1500 with Top two selected.
2. Play any continuation in the PGN at that point. A legal move outside the study earns a retry on the same board. Notes and reply odds appear beside the board. Turn on **Pause after my move** for an untimed reading break before the next reply.
3. **Repeat line** repeats the opponent's choices until you take a different path. **New line** draws fresh replies, which may coincide. Rounds stop at the chosen depth or the end of the line.
4. Only unassisted first answers count toward your streak. A correct first attempt within three seconds also counts toward quick recall. Each position is scored when solved. Switch freely between board tabs or panels. Each open board keeps its own round, settings, hints and scores. The three-second clock and any pending reply pause while Maia is hidden. Closing the board, replacing the study tree or quitting the app ends the session.

## Move orders

You may play any saved answer to the same position in the current game. Turn, castling rights and legal en passant captures must match. Clocks are ignored. The current line keeps its own notes and opponent replies. Where it ends, the trainer can continue from another occurrence. A repeated position cannot borrow more moves, so full-line practice cannot loop through transpositions forever.

Maia uses the sequence you actually played. Rebuild older caches and repack the PGN to include new routes. A prediction from a different move order is never substituted. The app does not edit your PGN.

## Opponent settings

- **Maia3 · saved probabilities** uses the embedded policy offline. The rating selector applies to this source.
- **Engine** also lists the local UCI engines installed in En Croissant. Expand **Engine options** for per-board settings. Practice initially caps the analysis Hash setting at 128 MB. You can change it. For supported Maia3 launchers, install the checkpoint locally first. Practice enables history and offline loading, starts with MultiPV 20 and uses the engine's Elo controls.
- Live UCI engines return a best move and may report ranked alternatives. Practice weights each successive rank half as much as the previous one. These are sampling weights, not raw Maia predictions. For ordinary engines, Practice requests only saved candidates with UCI searchmoves. For Maia3 it filters the returned list. A move missing from the list has no engine weight. Search timeout is 60 seconds.
- **Use Lichess online stats** is off by default. Connect an account to enable it. Choose speed and rating groups and the share from Lichess, including **Lichess only**. Default filters are Rapid and 1000, 1200, 1400 and 1600. At an opponent fork the app sends the current position and filters to the Lichess opening explorer using your account. It caches aggregate counts in memory for ten minutes. Forced replies and replays need no lookup.
- In mixed mode the app normalizes each source over saved replies, mixes the two distributions, then applies the top-move limit. A warning identifies any unavailable source and the remaining one used. With no usable source, the app stops and explains why.

## Creating or refreshing the probabilities

Use a Python environment with [CSSLab Maia3](https://github.com/CSSLab/maia3), python-chess, PyTorch and a local Maia3-79M checkpoint. From the repository root run

```sh
python scripts/maia_cache.py "Study.pgn"
```

The script uses the locally cached Maia3-79M weights. You can supply `--checkpoint path/to/maia3-79m.pt`. The output is written beside the PGN. For a file without an Orientation header, match the board orientation with `--side black` or `--side white`.

The model scores all legal moves at opponent forks with both players set to the chosen rating. Each row is keyed by the initial board and exact move history. During play the app keeps only saved replies in this branch, applies the requested limit, and divides each weight by the retained total. Saved probabilities need no engine process, cloud analysis or game database. A missing weight stops play with a message. Rebuild the file after adding replies or changing the opening or side, then reopen the Maia tab.

## Verification

Run `node --test tests/maia-practice.test.mjs` with Node 24. Windows CI builds the portable package and exercises the actual application with synthetic studies and a test UCI engine in WebView2, switching boards mid-round, switching panels while paused and playing a transposed line. Keep personal PGNs, caches and model weights outside the repository.
