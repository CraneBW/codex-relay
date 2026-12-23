"""A disposable directory in place of removable media. All file I/O uses production code."""


def media_server(folder, stage):
    # Mock inventory only. Exercise the real per-file subprocess, descriptors,
    # versions, digest verification, exclusive creation and stream framing.
    drive = folder / "CARD"
    drive.mkdir(parents=True)
    (drive / "note.txt").write_text("verified")
    (drive / "ptr").symlink_to(folder)
    for i in range(69):
        (drive / str(i)).touch()
    script = folder / "server.py"
    script.write_text(
        "import sys,json\nfrom pathlib import Path\nsys.path.insert(0," + repr(str(stage / "arch")) + ")\n"
        "import media_files as m\nm.ROOT=Path(" + repr(str(folder)) + ")\n"
        "if sys.platform!='linux': m.mountid=lambda fd:'123'\n"
        "with (m.ROOT/'CARD/note.txt').open() as f: ident=m.mountid(f.fileno())\n"
        "m.drives=lambda:{'CARD':dict(name='CARD',mountId=ident,writable=True)}\n"
        "try:m.run(json.loads(sys.stdin.buffer.readline()))\nexcept Exception as e:m.output(dict(error=str(e)))\n"
    )
    return script
