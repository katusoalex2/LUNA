"""Standalone PrusaSlicer integration and KES quotation calculations."""

from decimal import Decimal, InvalidOperation, ROUND_HALF_UP, localcontext
import math
import os
from pathlib import Path
import re
import subprocess
import tempfile


_MAX_GCODE_BYTES = 128 * 1024 * 1024
_MAX_LINE_BYTES = 1024 * 1024
_MAX_NUMBER = Decimal("1e12")
_MONEY = Decimal("0.01")
_NUMBER = re.compile(r"(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?\Z", re.ASCII)
_TIME_PART = re.compile(r"(\d+)\s*([dhms])", re.ASCII | re.IGNORECASE)
_METADATA = re.compile(
    r"^\s*;\s*(filament used \[(?:mm|g)\]|"
    r"estimated printing time(?: \(normal mode\))?)\s*=\s*(.*?)\s*$",
    re.IGNORECASE,
)


def _number(value, name):
    if isinstance(value, bool):
        raise ValueError(f"{name} must be a non-negative finite number")
    text = str(value)
    if len(text) > 128:
        raise ValueError(f"{name} is too long")
    try:
        number = Decimal(text)
    except (InvalidOperation, ValueError):
        raise ValueError(f"{name} must be a non-negative finite number") from None
    if not number.is_finite() or number < 0 or number > _MAX_NUMBER:
        raise ValueError(f"{name} must be between 0 and {_MAX_NUMBER}")
    if len(number.as_tuple().digits) > 32 or number.as_tuple().exponent < -32:
        raise ValueError(f"{name} exceeds numeric precision limits")
    return abs(number) if number.is_zero() else number


def _parse_duration(value):
    parts = list(_TIME_PART.finditer(value))
    if not parts:
        raise ValueError("Malformed estimated printing time")
    units = {"d": (86400, 0), "h": (3600, 1), "m": (60, 2), "s": (1, 3)}
    previous_end = 0
    previous_order = -1
    seconds = 0
    for part in parts:
        if value[previous_end:part.start()].strip():
            raise ValueError("Malformed estimated printing time")
        unit = part.group(2).lower()
        factor, order = units[unit]
        if order <= previous_order or len(part.group(1)) > 12:
            raise ValueError("Malformed estimated printing time")
        seconds += int(part.group(1)) * factor
        previous_end = part.end()
        previous_order = order
    if value[previous_end:].strip() or seconds > _MAX_NUMBER:
        raise ValueError("Malformed estimated printing time")
    return seconds


def _parse_gcode(path):
    """Read bounded G-code metadata, returning floats for filament and integer seconds."""
    values = {}
    with path.open("rb") as stream:
        consumed = 0
        while True:
            line = stream.readline(_MAX_LINE_BYTES + 1)
            if not line:
                break
            consumed += len(line)
            if len(line) > _MAX_LINE_BYTES or consumed > _MAX_GCODE_BYTES:
                raise ValueError("G-code output exceeds size limits")
            text = line.decode("utf-8", errors="replace")
            match = _METADATA.match(text)
            if not match:
                continue
            label, value = match.groups()
            label = label.lower()
            key = ("filament_mm" if label == "filament used [mm]" else
                   "grams" if label == "filament used [g]" else "seconds")
            if key in values:
                raise ValueError(f"Duplicate G-code estimate: {key}")
            if key == "seconds":
                values[key] = _parse_duration(value)
                continue
            numbers = value.split(",")
            if not numbers or any(not _NUMBER.fullmatch(part.strip()) for part in numbers):
                raise ValueError(f"Malformed G-code estimate: {key}")
            with localcontext() as context:
                context.prec = 150
                total = sum((_number(part.strip(), key) for part in numbers), Decimal(0))
            if total > _MAX_NUMBER:
                raise ValueError(f"G-code estimate too large: {key}")
            result = float(total)
            if not math.isfinite(result):
                raise ValueError(f"Malformed G-code estimate: {key}")
            values[key] = result
    missing = {"grams", "filament_mm", "seconds"} - values.keys()
    if missing:
        raise ValueError(f"Missing or unsupported G-code estimates: {', '.join(sorted(missing))}")
    return values


def slice_model(model_path: Path, profile_path: Path, slicer_executable: str,
                timeout_seconds: int = 120) -> dict:
    """Slice a model using PrusaSlicer and return grams, filament_mm, and seconds.

    The model and profile must be existing files; the executable is passed directly,
    never through a shell. The output is a private temporary file in the current
    working directory, removed on every exit. G-code is limited to 128 MiB and
    1 MiB per line. Filament metadata may contain comma-separated extruder values,
    which are summed. Time must be a sequence of d/h/m/s units in descending order.
    Filament values are floats and seconds is an integer; all must be non-negative.
    Missing, malformed, duplicate, or unsupported estimates raise ValueError.
    An invalid timeout raises ValueError; missing inputs raise FileNotFoundError;
    execution or output errors raise RuntimeError; timeout raises TimeoutError.
    """
    if isinstance(timeout_seconds, bool) or not isinstance(timeout_seconds, int) or timeout_seconds <= 0:
        raise ValueError("timeout_seconds must be a positive integer")
    model = Path(model_path).resolve()
    profile = Path(profile_path).resolve()
    for path in (model, profile):
        if not path.is_file():
            raise FileNotFoundError(f"Input file not found: {path}")
    if not isinstance(slicer_executable, str) or not slicer_executable.strip():
        raise ValueError("slicer_executable must be a non-empty string")

    try:
        with tempfile.NamedTemporaryFile(
            prefix=".luna-slice-", suffix=".gcode", dir=os.getcwd(), delete=False
        ) as output:
            output_path = Path(output.name)
    except OSError as exc:
        raise RuntimeError(f"Could not create temporary G-code output: {exc}") from exc
    try:
        command = [slicer_executable, "--load", str(profile), "--export-gcode",
                   "--output", str(output_path), str(model)]
        try:
            completed = subprocess.run(command, shell=False, stdin=subprocess.DEVNULL,
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                       timeout=timeout_seconds, check=False)
        except subprocess.TimeoutExpired as exc:
            raise TimeoutError(f"PrusaSlicer timed out after {timeout_seconds} seconds") from exc
        except OSError as exc:
            raise RuntimeError(f"Could not start PrusaSlicer: {exc}") from exc
        if completed.returncode != 0:
            raise RuntimeError(f"PrusaSlicer failed with exit code {completed.returncode}")
        try:
            return _parse_gcode(output_path)
        except OSError as exc:
            raise RuntimeError(f"Could not read PrusaSlicer output: {exc}") from exc
    finally:
        output_path.unlink(missing_ok=True)


def calculate_quote(estimates: dict, rates: dict) -> dict:
    """Calculate a KES quote using Decimal and return two-decimal strings.

    Required estimates: grams and seconds. Required non-negative rates:
    material_per_gram, machine_per_hour, electricity_per_kwh, power_kw, labour,
    quality_charge, finishing_charge, delivery, and tax_percent. Monetary rates
    and fixed charges are in KES; power is kW and tax_percent is a percentage
    (e.g. 16 means 16%). Inputs must be finite numbers no greater than 1e12,
    with at most 32 significant digits and no exponent below -32.

    Material = grams * material_per_gram; machine = hours * machine_per_hour;
    electricity = hours * power_kw * electricity_per_kwh. Each component is
    rounded half-up to cents before summing the subtotal; tax is calculated on
    that subtotal and rounded likewise. Deposit is 50% of total, rounded half-up;
    remaining is total minus deposit. Missing/invalid inputs raise ValueError.
    The returned keys are currency, material, machine, electricity, labour,
    quality_charge, finishing_charge, delivery, subtotal, tax, total, deposit,
    and remaining; currency is 'KES', all other values are two-decimal strings.
    """
    if not isinstance(estimates, dict) or not isinstance(rates, dict):
        raise ValueError("estimates and rates must be dictionaries")
    required = ("material_per_gram", "machine_per_hour", "electricity_per_kwh",
                "power_kw", "labour", "quality_charge", "finishing_charge",
                "delivery", "tax_percent")
    for key in ("grams", "seconds"):
        if key not in estimates:
            raise ValueError(f"Missing estimate: {key}")
    for key in required:
        if key not in rates:
            raise ValueError(f"Missing rate: {key}")
    grams = _number(estimates["grams"], "grams")
    seconds = _number(estimates["seconds"], "seconds")
    rate = {key: _number(rates[key], key) for key in required}
    with localcontext() as context:
        context.prec = 150
        def money(amount):
            return amount.quantize(_MONEY, rounding=ROUND_HALF_UP)

        components = {
            "material": money(grams * rate["material_per_gram"]),
            "machine": money(seconds * rate["machine_per_hour"] / Decimal(3600)),
            "electricity": money(seconds * rate["power_kw"] * rate["electricity_per_kwh"] / Decimal(3600)),
            **{key: money(rate[key]) for key in
               ("labour", "quality_charge", "finishing_charge", "delivery")},
        }
        subtotal = sum(components.values(), Decimal(0))
        tax = money(subtotal * rate["tax_percent"] / Decimal(100))
        total = subtotal + tax
        deposit = money(total / Decimal(2))
        result = {**components, "subtotal": subtotal, "tax": tax, "total": total,
                  "deposit": deposit, "remaining": total - deposit}
        return {"currency": "KES", **{key: format(value, ".2f") for key, value in result.items()}}
