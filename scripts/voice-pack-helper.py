"""Install previously hash-verified Windows wheels into the embedded runtime."""

import shutil
import stat
import sys
from pathlib import Path
from zipfile import ZipFile


def unpack_wheel(wheel: Path, destination: Path) -> None:
    with ZipFile(wheel) as archive:
        for item in archive.infolist():
            if item.is_dir():
                continue
            parts = item.filename.split("/")
            if any(part in {"", ".", ".."} or ":" in part or "\\" in part for part in parts):
                raise ValueError(f"Unsafe wheel path: {item.filename}")
            if stat.S_ISLNK(item.external_attr >> 16):
                raise ValueError("Symlinks are not supported in wheels")
            if parts[0].endswith(".data"):
                if len(parts) > 2 and parts[1] in {"purelib", "platlib"}:
                    parts = parts[2:]
                else:
                    # Scripts, headers and ancillary files are not used by the bridge.
                    continue
            target = destination.joinpath(*parts)
            target.parent.mkdir(parents=True, exist_ok=True)
            with archive.open(item) as source, target.open("xb") as output:
                shutil.copyfileobj(source, output)


if __name__ == "__main__":
    dest, *wheels = sys.argv[1:]
    for filename in wheels:
        unpack_wheel(Path(filename), Path(dest))
