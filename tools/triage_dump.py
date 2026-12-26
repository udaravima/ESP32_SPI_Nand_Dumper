"""Fast post-dump triage: SHA-256, entropy, erased/zero %, and firmware signatures.

Pure Python 3 standard library. Can run standalone or from verify_dump.py --triage.

Usage:
    python3 tools/triage_dump.py target/nand_raw_dump.bin
    python3 tools/triage_dump.py target/nor_raw_dump.bin --json
"""
import argparse
import hashlib
import json
import math
import mmap
import os
import sys
from collections import Counter

SIGNATURES = (
    ("UBI#", b"UBI#", "UBI erase counter header"),
    ("UBI!", b"UBI!", "UBI volume identifier header"),
    ("SquashFS (LE)", b"hsqs", "SquashFS filesystem (little-endian)"),
    ("SquashFS (BE)", b"sqsh", "SquashFS filesystem (big-endian)"),
    ("U-Boot uImage", b"\x27\x05\x19\x56", "U-Boot legacy uImage header"),
    ("FDT / DTB", b"\xD0\x0D\xFE\xED", "Flattened Device Tree blob"),
    ("JFFS2 (LE)", b"\x85\x19", "JFFS2 node marker (little-endian)"),
    ("gzip", b"\x1F\x8B\x08", "gzip compressed stream"),
    ("XZ", b"\xFD7zXZ\x00", "XZ compressed stream"),
    ("cpio newc", b"070701", "cpio newc archive"),
    ("ELF", b"\x7FELF", "ELF executable/library"),
)

# 2-byte markers like JFFS2 produce noise if scanned blindly; check them only on
# 4 KiB boundaries. 4+ byte magics are scanned on 512-byte boundaries.
ALIGN_4K_NAMES = {"JFFS2 (LE)", "gzip"}


def shannon_entropy(data: bytes) -> float:
    """Return Shannon entropy in bits/byte (0.0 = constant, 8.0 = uniform random)."""
    n = len(data)
    if n == 0:
        return 0.0
    counts = Counter(data)
    return -sum((c / n) * math.log2(c / n) for c in counts.values())


def scan_signatures(data: bytes | mmap.mmap, max_hits: int = 64,
                    step: int = 512) -> list[dict]:
    """Scan aligned offsets for common embedded firmware magic headers."""
    hits: list[dict] = []
    size = len(data)
    for off in range(0, size, step):
        if len(hits) >= max_hits:
            break
        for name, magic, desc in SIGNATURES:
            if name in ALIGN_4K_NAMES and (off % 4096) != 0:
                continue
            if off + len(magic) <= size and data[off:off + len(magic)] == magic:
                hits.append({"offset": off, "name": name, "description": desc})
                if len(hits) >= max_hits:
                    break
    return hits


def _load_meta_geometry(dump_path: str) -> tuple[int | None, int | None]:
    try:
        with open(dump_path + ".meta.json") as f:
            g = json.load(f).get("geometry", {})
        return g.get("page_size"), g.get("pages_per_block")
    except (OSError, ValueError):
        return None, None


def triage_file(dump_path: str, page_size: int | None = None,
                pages_per_block: int | None = None,
                chunk_size: int = 65536, max_hits: int = 64) -> dict:
    """Compute a fast integrity & structure summary for a firmware dump file."""
    size = os.path.getsize(dump_path)
    meta_ps, meta_ppb = _load_meta_geometry(dump_path)
    ps = page_size or meta_ps
    ppb = pages_per_block or meta_ppb

    sha = hashlib.sha256()
    erased = 0
    zeros = 0
    total_counts: Counter[int] = Counter()
    ent_values: list[float] = []

    with open(dump_path, "rb") as f:
        while True:
            chunk = f.read(chunk_size)
            if not chunk:
                break
            sha.update(chunk)
            c = Counter(chunk)
            total_counts.update(c)
            erased += c.get(0xFF, 0)
            zeros += c.get(0x00, 0)
            ent_values.append(shannon_entropy(chunk))

        sigs: list[dict] = []
        planes_check = None
        if size > 0:
            with mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as mm:
                sigs = scan_signatures(mm, max_hits=max_hits)
                if ps and ppb and size >= ps * ppb * 2:
                    from tools.check_planes import classify_odd_blocks
                    aff, clean, inc = classify_odd_blocks(mm, ps, ppb)
                    planes_check = {
                        "affected": len(aff),
                        "clean": len(clean),
                        "inconclusive": len(inc),
                        "first_affected": aff[:10],
                    }

    if size > 0:
        overall_ent = -sum((v / size) * math.log2(v / size) for v in total_counts.values())
    else:
        overall_ent = 0.0

    return {
        "path": dump_path,
        "size": size,
        "sha256": sha.hexdigest(),
        "entropy_overall": round(overall_ent, 4),
        "entropy_min": round(min(ent_values), 4) if ent_values else 0.0,
        "entropy_max": round(max(ent_values), 4) if ent_values else 0.0,
        "erased_pct": round(100.0 * erased / size, 2) if size else 0.0,
        "zero_pct": round(100.0 * zeros / size, 2) if size else 0.0,
        "planes_check": planes_check,
        "signatures": sigs,
    }


def format_triage_report(report: dict) -> str:
    lines = [
        f"[*] Triage: {os.path.basename(report['path'])} ({report['size']:,} bytes)",
        f"    SHA-256:  {report['sha256']}",
        f"    Entropy:  {report['entropy_overall']:.3f} bits/byte "
        f"(chunk range {report['entropy_min']:.3f}..{report['entropy_max']:.3f})",
        f"    Padding:  {report['erased_pct']:.2f}% 0xFF (erased) | "
        f"{report['zero_pct']:.2f}% 0x00 (zero)",
    ]
    pc = report.get("planes_check")
    if pc is not None:
        status = "AFFECTED" if pc["affected"] else "clean"
        lines.append(
            f"    Planes:   {status} "
            f"(affected={pc['affected']}, clean={pc['clean']}, inconclusive={pc['inconclusive']})"
        )
    sigs = report["signatures"]
    if sigs:
        lines.append(f"    Signatures ({len(sigs)} hit(s)):")
        for s in sigs[:16]:
            lines.append(f"      0x{s['offset']:08X}  {s['name']} — {s['description']}")
        if len(sigs) > 16:
            lines.append(f"      ... ({len(sigs) - 16} more)")
    else:
        lines.append("    Signatures: none detected at aligned offsets")
    return "\n".join(lines)


def main(argv=None):
    ap = argparse.ArgumentParser(description="Fast post-dump firmware triage summary.")
    ap.add_argument("dump", help="path to raw dump binary")
    ap.add_argument("--page-size", type=int)
    ap.add_argument("--pages-per-block", type=int)
    ap.add_argument("--json", action="store_true", help="output JSON report")
    args = ap.parse_args(argv)

    rep = triage_file(args.dump, args.page_size, args.pages_per_block)
    if args.json:
        print(json.dumps(rep, indent=2))
    else:
        print(format_triage_report(rep))


if __name__ == "__main__":
    main()
