"""Write a portable release archive independent of checkout paths, mtimes and owners."""
import gzip
from pathlib import Path
import sys
import tarfile


def archive(tree, target):
    with target.open("xb") as raw, gzip.GzipFile(fileobj=raw, filename="", mode="wb", mtime=0) as compressed:
        with tarfile.open(fileobj=compressed, mode="w|", format=tarfile.USTAR_FORMAT) as out:
            for path in sorted(tree.rglob("*")):
                if not path.is_file():
                    continue
                name = path.relative_to(tree).as_posix()
                entry = tarfile.TarInfo("codex-relay/" + name)
                entry.size = path.stat().st_size
                entry.mode = 0o755 if name == "scripts/run-node.sh" else 0o644
                with path.open("rb") as source:
                    out.addfile(entry, source)


if __name__ == "__main__":
    archive(Path(sys.argv[1]), Path(sys.argv[2]))
