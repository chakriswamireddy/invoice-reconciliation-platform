#!/usr/bin/env python3
"""Extraction accuracy benchmark for the invoice pipeline.

Generates synthetic invoices with known ground truth, renders them as clean
PDFs and as rasterized "photos", then calls the extraction-only bench workflow
(workflows/05_extraction_bench.json) and reports per-field accuracy split by
source type.

Usage:
  python3 scripts/measure_extraction.py                 # 15 PDF + 15 photo
  python3 scripts/measure_extraction.py --pdf 3 --photo 3
  python3 scripts/measure_extraction.py --no-photo

The n8n container must be able to download fixtures from
http://localhost:8099/bench/* (see scripts/bench_static_server.js).
"""
from __future__ import annotations

import argparse
import csv
import json
import os
import random
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CONTAINER = os.environ.get("N8N_CONTAINER", "recon-n8n")
STATIC_ROOT = "/tmp/e2e"
BENCH_SUBDIR = "bench"
FIELDS = ["invoice_id", "po_number", "vendor_id", "total_amount", "tax_rate", "line_items"]

VENDORS = {
    "VEND-01": ("Acme Cloud Services", "Cloud Hosting"),
    "VEND-02": ("Global Logistics Ltd", "Freight Services"),
    "VEND-03": ("Northwind Supplies", "Office Supplies"),
    "VEND-04": ("Zenith Analytics", "Data Analytics"),
    "VEND-05": ("Blue Harbor Media", "Media Production"),
}
DESCRIPTIONS = [
    "Cloud Hosting", "Freight Services", "Office Supplies", "Data Analytics",
    "Media Production", "Security Audit", "Support Retainer", "Hardware Refresh",
]
CURRENCIES = ["USD", "USD", "USD", "EUR"]
TAX_RATES = [0.05, 0.08, 0.12, 0.18, 0.20]


def load_env() -> None:
    env = ROOT / ".env"
    if not env.exists():
        return
    for line in env.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


def make_case(idx: int, rng: random.Random) -> dict:
    vendor_id = rng.choice(sorted(VENDORS))
    vendor_name, _ = VENDORS[vendor_id]
    invoice_id = f"INV-BENCH-{idx:04d}"
    po_number = f"PO-2026-{2000 + idx}"
    currency = rng.choice(CURRENCIES)
    tax_rate = rng.choice(TAX_RATES)
    n_lines = rng.randint(1, 3)
    lines = []
    for _ in range(n_lines):
        qty = rng.randint(1, 4)
        unit = round(rng.uniform(50, 3000), 2)
        lines.append({
            "description": rng.choice(DESCRIPTIONS),
            "quantity": qty,
            "unit_price": unit,
            "line_total": round(qty * unit, 2),
        })
    total = round(sum(l["line_total"] for l in lines), 2)

    # A few records intentionally omit a required field so we can measure the
    # model's abstention rate (it must return null, not invent a value).
    drop_po = idx % 11 == 0
    drop_vendor = idx % 13 == 0

    return {
        "invoice_id": invoice_id,
        "po_number": None if drop_po else po_number,
        "vendor_id": None if drop_vendor else vendor_id,
        "vendor_name": vendor_name,
        "currency": currency,
        "tax_rate": tax_rate,
        "line_items": lines,
        "total_amount": total,
    }


def amount_str(x: float, rng: random.Random) -> str:
    if x >= 1000 and rng.random() < 0.5:
        return f"{x:,.2f}"
    return f"{x:.2f}"


def tax_str(rate: float, rng: random.Random) -> str:
    variant = rng.randrange(3)
    if variant == 0:
        return f"Tax Rate: {rate * 100:.0f}%"
    if variant == 1:
        return f"Tax Rate: {rate:.2f}"
    return f"Tax: {rate * 100:.1f}%"


def render_pdf(path: Path, case: dict, rng: random.Random) -> None:
    lines = ["INVOICE", f"Invoice ID: {case['invoice_id']}"]
    if case["po_number"]:
        lines.append(f"PO Number: {case['po_number']}")
    if case["vendor_id"]:
        lines.append(f"Vendor ID: {case['vendor_id']}")
    lines.append(f"Vendor: {case['vendor_name']}")
    lines.append(f"Currency: {case['currency']}")
    for i, li in enumerate(case["line_items"], 1):
        lines.append(
            f"Line {i}: {li['description']} | Qty {li['quantity']} | "
            f"Unit Price {amount_str(li['unit_price'], rng)} | Line Total {amount_str(li['line_total'], rng)}"
        )
    lines.append(tax_str(case["tax_rate"], rng))
    lines.append(f"Total: {amount_str(case['total_amount'], rng)}")

    ps = ["%!PS-Adobe-3.0", "%%Pages: 1", "/Helvetica findfont 12 scalefont setfont"]
    y = 760
    for line in lines:
        esc = line.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
        ps.append(f"60 {y} moveto")
        ps.append(f"({esc}) show")
        y -= 18
    ps += ["showpage", "%%EOF", ""]
    ps_path = path.with_suffix(".ps")
    ps_path.write_text("\n".join(ps))
    subprocess.run(["ps2pdf", str(ps_path), str(path)], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    ps_path.unlink(missing_ok=True)


def render_photo(pdf: Path, out: Path) -> None:
    subprocess.run(
        ["pdftoppm", "-png", "-r", "150", "-singlefile", str(pdf), str(out.with_suffix(""))],
        check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    if out.exists() and shutil.which("convert"):
        # Light handheld-photo degradation; still a clean raster if ImageMagick is absent.
        deg = out.with_name(out.stem + "_deg.png")
        subprocess.run(
            ["convert", str(out), "-rotate", "1.2", "-colorspace", "Gray", "-attenuate", "0.35", "+noise", "Gaussian", str(deg)],
            check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
        if deg.exists():
            deg.replace(out)


def _server_up() -> bool:
    probe = subprocess.run(
        ["docker", "exec", CONTAINER, "node", "-e",
         "require('http').get('http://localhost:8099/', r => { r.resume(); process.exit(0); }).on('error', () => process.exit(1));"],
        capture_output=True,
    )
    return probe.returncode == 0


def ensure_server() -> None:
    if _server_up():
        return
    server = ROOT / "scripts" / "bench_static_server.js"
    subprocess.run(["docker", "cp", str(server), f"{CONTAINER}:/tmp/bench_static_server.js"], check=True)
    subprocess.run(
        ["docker", "exec", CONTAINER, "sh", "-c",
         "nohup node /tmp/bench_static_server.js /tmp/e2e 8099 >/tmp/bench_static_server.log 2>&1 &"],
        check=True,
    )
    for _ in range(20):
        time.sleep(0.5)
        if _server_up():
            return
    raise RuntimeError("could not start the in-container static server on :8099")


def post_json(url: str, payload: dict, headers: dict, timeout: int = 180) -> tuple[int, dict | str]:
    data = json.dumps(payload).encode()
    req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json", **headers}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read().decode(errors="replace")
            try:
                return resp.status, json.loads(body)
            except json.JSONDecodeError:
                return resp.status, body
    except urllib.error.HTTPError as e:
        body = e.read().decode(errors="replace")
        try:
            return e.code, json.loads(body)
        except json.JSONDecodeError:
            return e.code, body
    except Exception as e:  # noqa: BLE001 - benchmark records transport errors
        return 0, f"{type(e).__name__}: {e}"


def norm_id(v) -> str:
    return re.sub(r"\s+", " ", str(v or "")).strip().upper()


def norm_text(v) -> str:
    return re.sub(r"\s+", " ", str(v or "")).strip().lower()


def compare(expected: dict, got: dict) -> dict[str, bool]:
    ok = {}
    ok["invoice_id"] = norm_id(got.get("invoice_id")) == norm_id(expected["invoice_id"])
    ok["po_number"] = norm_id(got.get("po_number")) == norm_id(expected["po_number"]) if expected["po_number"] else not got.get("po_number")
    ok["vendor_id"] = norm_id(got.get("vendor_id")) == norm_id(expected["vendor_id"]) if expected["vendor_id"] else not got.get("vendor_id")
    try:
        ok["total_amount"] = abs(float(got.get("total_amount")) - float(expected["total_amount"])) <= 0.01
    except (TypeError, ValueError):
        ok["total_amount"] = False
    try:
        ok["tax_rate"] = abs(float(got.get("tax_rate")) - float(expected["tax_rate"])) <= 0.001
    except (TypeError, ValueError):
        ok["tax_rate"] = False
    exp_lines = expected.get("line_items") or []
    got_lines = got.get("line_items") or []
    def line_ok(e, g):
        try:
            return (
                norm_text(e.get("description")) == norm_text(g.get("description"))
                and int(float(e.get("quantity"))) == int(float(g.get("quantity")))
                and abs(float(e.get("line_total")) - float(g.get("line_total"))) <= 0.01
            )
        except (TypeError, ValueError):
            return False

    if not isinstance(got_lines, list) or len(exp_lines) != len(got_lines):
        ok["line_items"] = False
    else:
        ok["line_items"] = all(line_ok(e, g) for e, g in zip(exp_lines, got_lines))
    return ok


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--pdf", type=int, default=15)
    ap.add_argument("--photo", type=int, default=15)
    ap.add_argument("--no-photo", action="store_true")
    ap.add_argument("--seed", type=int, default=42)
    ap.add_argument("--webhook", default=os.environ.get("BENCH_WEBHOOK", "http://localhost:5678/webhook/bench/extract"))
    ap.add_argument("--out", default=str(ROOT / "benchmarks"))
    ap.add_argument("--delay", type=float, default=3.0,
                    help="Seconds between webhook calls (Gemini free tier allows 15/min)")
    args = ap.parse_args()
    if args.no_photo:
        args.photo = 0

    load_env()
    secret = os.environ.get("INGEST_WEBHOOK_SECRET", "")
    if not secret:
        print("ERROR: INGEST_WEBHOOK_SECRET is not set (add it to .env)", file=sys.stderr)
        return 2
    headers = {"X-Webhook-Secret": secret}

    ensure_server()
    rng = random.Random(args.seed)
    tmp = Path(tempfile.mkdtemp(prefix="inv-bench-"))
    bench_dir = tmp / BENCH_SUBDIR
    bench_dir.mkdir(parents=True)

    cases: list[dict] = []
    idx = 0
    for _ in range(args.pdf + args.photo):
        idx += 1
        case = make_case(idx, rng)
        source = "pdf" if idx <= args.pdf else "photo"
        case["source"] = source
        pdf_path = bench_dir / f"{case['invoice_id']}.pdf"
        render_pdf(pdf_path, case, rng)
        if source == "photo":
            png_path = bench_dir / f"{case['invoice_id']}.png"
            render_photo(pdf_path, png_path)
            case["file"] = png_path.name
        else:
            case["file"] = pdf_path.name
        cases.append(case)

    subprocess.run(["docker", "exec", CONTAINER, "mkdir", "-p", f"{STATIC_ROOT}/{BENCH_SUBDIR}"], check=True)
    subprocess.run(["docker", "cp", f"{bench_dir}/.", f"{CONTAINER}:{STATIC_ROOT}/{BENCH_SUBDIR}/"], check=True)

    results = []
    for i, case in enumerate(cases, 1):
        url = f"http://localhost:8099/{BENCH_SUBDIR}/{case['file']}"
        code, body = post_json(args.webhook, {"file_url": url}, headers)
        got = body if isinstance(body, dict) else {}
        if code != 200:
            ok = {f: False for f in FIELDS}
            results.append({**{k: case[k] for k in ("invoice_id", "po_number", "vendor_id", "total_amount", "tax_rate", "line_items", "source", "file")},
                            "http_status": code, "error": body if isinstance(body, str) else body.get("message"), "got": got,
                            "fields": ok, "exact": False, "confidence": None})
        else:
            ok = compare(case, got)
            results.append({**{k: case[k] for k in ("invoice_id", "po_number", "vendor_id", "total_amount", "tax_rate", "line_items", "source", "file")},
                            "http_status": code, "error": None, "got": got,
                            "fields": ok, "exact": all(ok.values()), "confidence": got.get("confidence_score")})
        status = "OK" if code == 200 else f"HTTP {code}"
        print(f"[{i:02d}/{len(cases)}] {case['source']:<5} {case['invoice_id']} {status} exact={results[-1]['exact']}")
        time.sleep(args.delay)

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    stem = f"extraction_bench_{args.seed}_{stamp}"
    (out_dir / f"{stem}.json").write_text(json.dumps({"args": vars(args), "results": results}, indent=2))
    with (out_dir / f"{stem}.csv").open("w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["source", "invoice_id", "http_status", "exact", "confidence", *FIELDS, "error"])
        for r in results:
            w.writerow([r["source"], r["invoice_id"], r["http_status"], r["exact"], r["confidence"],
                        *[r["fields"][k] for k in FIELDS], r["error"] or ""])

    def summarize(label: str, rows: list[dict]) -> None:
        if not rows:
            return
        n = len(rows)
        errors = sum(1 for r in rows if r["http_status"] != 200)
        exact = sum(1 for r in rows if r["exact"])
        conf = [r["confidence"] for r in rows if isinstance(r["confidence"], (int, float))]
        print(f"\n{label}: n={n} transport_errors={errors} exact_match={exact}/{n} ({exact / n:.0%})"
              + (f" mean_confidence={sum(conf) / len(conf):.3f}" if conf else ""))
        for field in FIELDS:
            c = sum(1 for r in rows if r["fields"][field])
            print(f"  {field:<14} {c:>3}/{n}  {c / n:>6.1%}")

    summarize("PDF", [r for r in results if r["source"] == "pdf"])
    summarize("PHOTO", [r for r in results if r["source"] == "photo"])
    summarize("ALL", results)
    if args.photo:
        print("\nNOTE: photos are OCR'd locally by the `ocr` service before Gemini extraction; 500s are usually upstream LLM rate limits.")
    print(f"\nwrote {out_dir / (stem + '.json')}")
    print(f"wrote {out_dir / (stem + '.csv')}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
