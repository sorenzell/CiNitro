#!/usr/bin/env python3
"""Read and update Cinnamon's enabled-desklets list without hardcoded IDs or paths."""
import argparse
import ast
import subprocess
import sys

SCHEMA = "org.cinnamon"
KEY = "enabled-desklets"


def read_entries():
    out = subprocess.check_output(
        ["gsettings", "get", SCHEMA, KEY], text=True
    ).strip()
    try:
        value = ast.literal_eval(out)
    except (SyntaxError, ValueError):
        value = []
    if not isinstance(value, list):
        return []
    return [str(item) for item in value]


def write_entries(entries):
    quoted = ", ".join("'" + entry.replace("'", "") + "'" for entry in entries)
    subprocess.run(
        ["gsettings", "set", SCHEMA, KEY, "[" + quoted + "]"],
        check=True,
    )


def find_entry(entries, uuid):
    for index, entry in enumerate(entries):
        parts = entry.split(":")
        if len(parts) == 4 and parts[0] == uuid:
            return index, parts
    return None, None


def next_id(entries):
    highest = 0
    for entry in entries:
        parts = entry.split(":")
        if len(parts) >= 2:
            try:
                highest = max(highest, int(parts[1]))
            except ValueError:
                pass
    return highest + 1


def next_position(width, height, margin):
    fallback = (40, 40)
    try:
        out = subprocess.check_output(
            [
                "gdbus", "call", "--session",
                "--dest", "org.Cinnamon",
                "--object-path", "/org/Cinnamon",
                "--method", "org.Cinnamon.GetMonitors",
            ],
            text=True, stderr=subprocess.DEVNULL,
        ).strip()
        monitors = ast.literal_eval(out)[0]
        if not monitors:
            return fallback
        out = subprocess.check_output(
            [
                "gdbus", "call", "--session",
                "--dest", "org.Cinnamon",
                "--object-path", "/org/Cinnamon",
                "--method", "org.Cinnamon.GetMonitorWorkRect",
                str(int(monitors[0])),
            ],
            text=True, stderr=subprocess.DEVNULL,
        ).strip()
        rect = ast.literal_eval(out)[0]
        wx, wy, ww, wh = (int(v) for v in rect[:4])
    except Exception:
        return fallback

    x = wx + ww - width - margin if ww >= width + 2 * margin else wx + margin
    y = wy + wh - height - margin if wh >= height + 2 * margin else wy + margin
    return (max(wx, x), max(wy, y))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("list")

    p_position = sub.add_parser("position")
    p_position.add_argument("uuid")

    p_ensure = sub.add_parser("ensure")
    p_ensure.add_argument("uuid")
    p_ensure.add_argument("--x", type=int, required=True)
    p_ensure.add_argument("--y", type=int, required=True)

    p_move = sub.add_parser("set-position")
    p_move.add_argument("uuid")
    p_move.add_argument("x", type=int)
    p_move.add_argument("y", type=int)

    p_remove = sub.add_parser("remove")
    p_remove.add_argument("uuid")

    p_replace = sub.add_parser("replace-uuid")
    p_replace.add_argument("old_uuid")
    p_replace.add_argument("new_uuid")

    p_next = sub.add_parser("next-position")
    p_next.add_argument("--width", type=int, default=414)
    p_next.add_argument("--height", type=int, default=950)
    p_next.add_argument("--margin", type=int, default=16)

    args = parser.parse_args()

    if args.command == "list":
        for entry in read_entries():
            print(entry)
        return 0

    if args.command == "next-position":
        x, y = next_position(args.width, args.height, args.margin)
        print(x, y)
        return 0

    entries = read_entries()

    if args.command == "position":
        _, parts = find_entry(entries, args.uuid)
        if parts is None:
            return 1
        print(parts[1], parts[2], parts[3])
        return 0

    if args.command == "ensure":
        index, parts = find_entry(entries, args.uuid)
        if parts is not None:
            print(parts[1], parts[2], parts[3])
            return 0
        desklet_id = next_id(entries)
        entries.append("%s:%d:%d:%d" % (args.uuid, desklet_id, args.x, args.y))
        write_entries(entries)
        print(desklet_id, args.x, args.y)
        return 0

    if args.command == "set-position":
        index, parts = find_entry(entries, args.uuid)
        if parts is None:
            print("Desklet is not enabled: " + args.uuid, file=sys.stderr)
            return 1
        entries[index] = "%s:%s:%d:%d" % (args.uuid, parts[1], args.x, args.y)
        write_entries(entries)
        print(parts[1], args.x, args.y)
        return 0

    if args.command == "remove":
        kept = []
        removed = 0
        for entry in entries:
            parts = entry.split(":")
            if len(parts) == 4 and parts[0] == args.uuid:
                removed += 1
            else:
                kept.append(entry)
        if removed:
            write_entries(kept)
        print(removed)
        return 0

    if args.command == "replace-uuid":
        old_index, old_parts = find_entry(entries, args.old_uuid)
        new_index, new_parts = find_entry(entries, args.new_uuid)
        if old_parts is None:
            if new_parts is None:
                return 1
            print(new_parts[1], new_parts[2], new_parts[3])
            return 0
        if new_parts is not None:
            entries.pop(old_index)
            write_entries(entries)
            print(new_parts[1], new_parts[2], new_parts[3])
            return 0
        entries[old_index] = "%s:%s:%s:%s" % (
            args.new_uuid, old_parts[1], old_parts[2], old_parts[3]
        )
        write_entries(entries)
        print(old_parts[1], old_parts[2], old_parts[3])
        return 0

    return 1


if __name__ == "__main__":
    sys.exit(main())
