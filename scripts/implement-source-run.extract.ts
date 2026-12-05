import { $, argv } from 'zx';

const program = `
import pathlib, sys, tarfile

root = pathlib.Path(sys.argv[2]).resolve()
seen = set()
prefix = None
count = 0
size = 0
with tarfile.open(sys.argv[1], mode="r|gz") as archive:
    for member in archive:
        count += 1
        size += member.size
        if count > 20000 or size > 536870912:
            raise ValueError("Source archive exceeds limits")
        name = member.name
        if name.startswith("/") or "\\\\" in name:
            raise ValueError("Unsafe archive path")
        parts = name.rstrip("/").split("/")
        if not parts or any(part in ("", ".", "..", ".git") for part in parts):
            raise ValueError("Unsafe archive path")
        if prefix is None:
            prefix = parts[0]
        if parts[0] != prefix:
            raise ValueError("Unexpected archive root")
        if not member.isfile() and not member.isdir():
            raise ValueError("Archive links and special files are not allowed")
        if len(parts) == 1:
            if not member.isdir():
                raise ValueError("Invalid archive root")
            continue
        member.name = "/".join(parts[1:])
        if member.name in seen:
            raise ValueError("Duplicate archive path")
        seen.add(member.name)
        archive.extract(member, root, filter="data")
`;
await $`python3 -c ${program} ${String(argv.archive || '')} ${String(argv.destination || '')}`;
