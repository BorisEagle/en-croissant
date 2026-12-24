#!/usr/bin/env python3
"""Generate an offline Maia3 policy sidecar for one standard-chess PGN.

Run with the Python environment containing CSSLab's maia3 package.
The output contains the raw probability of each saved opponent reply, before
conditioning on the repertoire. The key includes the move order because the
network uses recent board history as well as the current position.
"""

import argparse
import json
import os
from pathlib import Path
import tempfile

import chess.pgn

RATINGS = [1000, 1200, 1400, 1500, 1600]
MODEL = "Maia3-79M"


def find_checkpoint(path: Path | None) -> Path:
    if path is None:
        from huggingface_hub import try_to_load_from_cache
        from huggingface_hub.constants import HF_HUB_CACHE

        repo = "UofTCSSLab/Maia3-79M"
        filename = "maia3-79m.pt"
        cached = try_to_load_from_cache(repo, filename)
        if isinstance(cached, str):
            return Path(cached)
        # A manually copied snapshot may lack the Hub's refs/main pointer.
        root = Path(HF_HUB_CACHE) / ("models--" + repo.replace("/", "--"))
        matches = [p for p in (root / "snapshots").glob("*/" + filename) if p.is_file()]
        if len(matches) != 1:
            raise ValueError(f"Found {len(matches)} local {MODEL} snapshots. Select one with --checkpoint.")
        return matches[0]
    path = path.expanduser()
    if not path.is_file():
        raise ValueError(f"Checkpoint file does not exist: {path}")
    return path


def opponent_forks(pgn: Path, side: str | None):
    """Yield the history key, board and saved SAN-to-move mapping in every game."""
    with pgn.open(encoding="utf-8-sig") as file:
        number = 0
        while (game := chess.pgn.read_game(file)) is not None:
            number += 1
            variant = game.headers.get("Variant", "Standard").strip().lower()
            if variant not in {"standard", "chess", "classical", "normal", "from position"}:
                raise ValueError(f"Game {number}: unsupported variant {variant!r}. Use standard chess.")
            if game.errors:
                raise ValueError(f"Game {number}: {game.errors[0]}")
            root = game.board()
            if type(root) is not chess.Board or root.chess960 or not root.is_valid():
                raise ValueError(f"Game {number}: invalid or unsupported starting position.")
            trainee = side or game.headers.get("Orientation", "white").strip().lower()
            if trainee not in ("white", "black"):
                raise ValueError(f"Game {number}: invalid Orientation {trainee!r}. Use --side.")
            opponent = chess.BLACK if trainee == "white" else chess.WHITE
            yield from study_forks(game, opponent)
        if not number:
            raise ValueError("No games found in the PGN.")


def study_forks(game, opponent):
    """Match savedMoves() in maia.ts. Never replace the actual move stack."""
    def position(board):
        return board.fen().rsplit(" ", 2)[0]

    root = game.board()
    prefix = position(root) + "|"
    index, local = {}, {}
    pending = [game]
    while pending:
        node = pending.pop()
        board = node.board()
        moves = local[node] = {}
        alternatives = index.setdefault(position(board), {})
        for child in node.variations:
            if not board.is_legal(child.move):
                raise ValueError(f"Illegal or null move {child.move} in study.")
            san = board.san(child.move)
            moves.setdefault(san, child)
            alternatives.setdefault(san, child)
        pending.extend(reversed(node.variations))

    # Visit original lines and new routes created by a transposition. Limit
    # pathological graphs explicitly instead of emitting a partial policy.
    stack = [(game, root, (), frozenset())]
    visited = 0
    while stack:
        node, board, path, seen = stack.pop()
        visited += 1
        if visited > 250_000:
            raise ValueError("Too many transposed lines. Split this study before caching.")
        key = position(board)
        moves = local[node].copy()
        if (board.turn != opponent or not moves) and key not in seen:
            for san, child in index[key].items():
                moves.setdefault(san, child)
        for san, child in reversed(list(moves.items())):
            next_board = board.copy()
            next_board.push(child.move)
            stack.append((child, next_board, (*path, san), seen | {key}))
        if board.turn == opponent and len(moves) > 1:
            yield prefix + " ".join(path), board, {san: child.move for san, child in moves.items()}


def predict(pgn: Path, side: str | None, checkpoint: Path):
    import torch
    from maia3 import uci
    from maia3.dataset import get_historical_tokens, get_legal_moves_mask, tokenize_board
    from maia3.utils import get_all_possible_moves, mirror_move

    torch.set_num_threads(min(3, torch.get_num_threads()))
    config = uci.parse_args([
        "--model", MODEL.lower(), "--checkpoint-path", str(checkpoint),
        "--local-files-only", "--use-uci-history", "--device", "cpu", "--no-use-amp",
    ])
    model = uci.load_model(config)
    vocabulary = {move: i for i, move in enumerate(get_all_possible_moves())}
    positions = {}
    batch = []

    def flush():
        boards, masks, ratings, targets = zip(*batch)
        elos = torch.tensor(ratings, dtype=torch.long)
        logits, _, _ = model(torch.stack(boards), elos, elos)
        masked = logits.float().masked_fill(~torch.stack(masks), float("-inf"))
        policies = masked.softmax(dim=-1)
        for (key, moves), rating, policy in zip(targets, ratings, policies):
            # Merge distinct replies to the same history across chapters.
            entry = positions.setdefault(key, {})
            column = RATINGS.index(rating)
            for san, index in moves.items():
                entry.setdefault(san, [0.0] * len(RATINGS))[column] = float(policy[index])
        batch.clear()

    with torch.inference_mode():
        for key, board, replies in opponent_forks(pgn, side):
            mask = get_legal_moves_mask(board, vocabulary)
            if int(mask.sum()) != board.legal_moves.count():
                raise ValueError(f"Maia3 cannot encode all legal moves at {key}")
            indices = {}
            for san, move in replies.items():
                uci_move = move.uci() if board.turn else mirror_move(move.uci())
                indices[san] = vocabulary[uci_move]

            # Recover the model's full input window, including the initial
            # position for short lines. Maia pads it with the oldest board.
            history = [tokenize_board(board)]
            while board.move_stack and len(history) < config.history:
                board.pop()
                history.append(tokenize_board(board))
            tokens = get_historical_tokens(history[::-1], config, 0, 0, 0, 0)
            for rating in RATINGS:
                batch.append((tokens, mask, rating, (key, indices)))
            if len(batch) >= 20:
                flush()
        if batch:
            flush()
    return {"version": 1, "model": MODEL, "ratings": RATINGS, "positions": positions}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pgn", type=Path, help="UTF-8 PGN with one or more games")
    parser.add_argument("--out", type=Path, help="Defaults to <file>.pgn.maia.json")
    parser.add_argument("--checkpoint", type=Path, help="Local Maia3-79M .pt file (default: HF cache)")
    parser.add_argument("--side", choices=["white", "black"], help="Trainee side (default: Orientation or white)")
    args = parser.parse_args()
    pgn = args.pgn.expanduser()
    out = args.out.expanduser() if args.out else Path(str(pgn) + ".maia.json")
    try:
        if not pgn.is_file():
            raise ValueError(f"PGN does not exist: {pgn}")
        checkpoint = find_checkpoint(args.checkpoint)
        if out.resolve() in (pgn.resolve(), checkpoint.resolve()):
            raise ValueError("Output must be separate from the PGN and the model.")
        data = predict(pgn, args.side, checkpoint)
        # Replace only after parsing all chapters and serializing successfully.
        payload = json.dumps(data, allow_nan=False, separators=(",", ":")) + "\n"
        with tempfile.TemporaryDirectory(dir=out.parent) as temp:
            pending = Path(temp) / "cache.json"
            pending.write_text(payload, encoding="utf-8")
            pending.replace(out)
        print(f"Wrote {len(data['positions'])} opponent forks to {out}")
    except (ImportError, OSError, ValueError, RuntimeError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
