"""Pack one UTF-8 repertoire PGN and its Maia3 cache into a new standalone PGN."""

import argparse
import base64
import io
import json
from pathlib import Path
import re

import chess.pgn


def pack(source, cache):
    stream = io.StringIO(source)
    game = chess.pgn.read_game(stream)
    if not game or game.errors or chess.pgn.read_game(stream) is not None:
        raise ValueError("Expected one legal game with a PGN header.")
    if any(re.fullmatch(r"MaiaPractice|MaiaData\d{4}", k) for k in game.headers):
        raise ValueError("Use the original PGN without embedded data.")
    if cache.get("model") != "Maia3-79M" or cache.get("version") != 1 or not cache.get("ratings"):
        raise ValueError("Expected a Maia3 v1 prediction file.")
    start = game.board().fen().rsplit(" ", 2)[0]
    player = game.headers.get("Orientation", "white") == "white"
    stack = [(game, [])]
    while stack:
        node, moves = stack.pop()
        board = node.board()
        if board.turn != player and len(node.variations) > 1:
            key = start + "|" + " ".join(moves)
            row = cache["positions"].get(key, {})
            for child in node.variations:
                values = row.get(child.san(), [])
                if len(values) != len(cache["ratings"]) or not all(0 < v <= 1 for v in values):
                    raise ValueError(f"Missing or invalid predictions at {key} for {child.san()}")
        stack.extend((child, moves + [child.san()]) for child in node.variations)
    payload = json.dumps(cache, separators=(",", ":"), allow_nan=False).encode()
    encoded = base64.b64encode(payload).decode("ascii")
    if len(encoded) > 2_000_000:
        raise ValueError("Split large studies before packaging.")
    newline = "\r\n" if "\r\n" in source else "\n"
    header, separator, body = source.partition(newline * 2)
    if not separator or not header.startswith("["):
        raise ValueError("Expected a header followed by a blank line.")
    tags = ['[MaiaPractice "1"]']
    for i in range(0, len(encoded), 200):
        tags.append(f'[MaiaData{i // 200:04d} "{encoded[i:i+200]}"]')
    return header + newline + newline.join(tags) + separator + body


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pgn", type=Path)
    parser.add_argument("out", type=Path)
    parser.add_argument("--cache", type=Path, help="Defaults to <file>.pgn.maia.json")
    args = parser.parse_args()
    path = args.cache or Path(str(args.pgn) + ".maia.json")
    try:
        combined = pack(args.pgn.read_bytes().decode("utf-8-sig"), json.loads(path.read_bytes()))
        with args.out.open("xb") as target:
            target.write(combined.encode("utf-8"))
    except (OSError, KeyError, TypeError, ValueError) as error:
        parser.error(str(error))
