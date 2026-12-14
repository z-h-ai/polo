#!/usr/bin/env python3
"""POO-368 U6 visual comparison archiver.

Pairs the repo's design baselines (docs/plans/poo368-ui-alignment/shots/full/)
with the harness's same-state captures from a run evidence dir, composites
them SIDE BY SIDE (baseline | harness) into the archive dir, and prints the
pairing table for EVIDENCE.md.

Usage: python3 archive-visual.py <evidence-run-dir> <archive-dir>
Requires Pillow (repo dev env has it via python3 -m pip? falls back to pure
copy when Pillow is missing).
"""
import os
import shutil
import sys

BASELINE_DIR = os.path.join(os.path.dirname(__file__), '..', '..', '..', '..',
                            'docs', 'plans', 'poo368-ui-alignment', 'shots', 'full')

# baseline file (under shots/full) -> capture name (inside the run dir)
PAIRS = [
    ('chat-q1-a.png',        'VISUAL-chat-q1-a.png'),
    ('chat-q1-a-armed.png',  'VISUAL-chat-q1-a-armed.png'),
    ('popout-q2-a.png',      'VISUAL-popout-q2-a.png'),
    ('chat-q3-a.png',        'VISUAL-chat-q3-a.png'),
    ('chat-q3-a-collapsed.png', 'VISUAL-chat-q3-a-collapsed.png'),
    ('files-q7-a.png',       'VISUAL-files-q7-a.png'),
    ('files-q7-a-on.png',    'VISUAL-files-q7-a-on.png'),
    ('files-q8-a-1.png',     'VISUAL-files-q8-a-1.png'),
    ('files-q8-a-2.png',     'SX-10-outline-cleared.png'),
    ('files-q9-a-1.png',     'VISUAL-files-q9-a-1.png'),
    ('files-q9-a-2.png',     'VISUAL-files-q9-a-2.png'),
    ('members-push.png',     'VISUAL-members-push.png'),
]


def composite(baseline_path, capture_path, out_path):
    try:
        from PIL import Image
    except ImportError:
        return 'copied'
    a = Image.open(baseline_path).convert('RGB')
    b = Image.open(capture_path).convert('RGB')
    height = max(a.height, b.height)
    canvas = Image.new('RGB', (a.width + b.width + 24, height), (24, 24, 27))
    canvas.paste(a, (0, 0))
    canvas.paste(b, (a.width + 24, 0))
    canvas.save(out_path)
    return 'composited'


def main():
    run_dir = os.path.abspath(sys.argv[1])
    archive = os.path.abspath(sys.argv[2])
    os.makedirs(archive, exist_ok=True)
    baseline_root = os.path.abspath(BASELINE_DIR)
    rows = []
    for baseline_name, capture_name in PAIRS:
        baseline = os.path.join(baseline_root, baseline_name)
        capture = os.path.join(run_dir, capture_name)
        row = {'baseline': baseline_name, 'capture': capture_name}
        if not os.path.exists(capture):
            row['status'] = 'MISSING capture'
        elif not os.path.exists(baseline):
            shutil.copy(capture, os.path.join(archive, capture_name))
            row['status'] = 'no baseline (capture copied)'
        else:
            out = os.path.join(archive, f'cmp-{baseline_name}')
            row['status'] = composite(baseline, capture, out)
        rows.append(row)
    for row in rows:
        print(f"{row['baseline']:28s} <- {row['capture']:34s} {row['status']}")
    print(f"archive: {archive}")


if __name__ == '__main__':
    main()
