"""Pack a native three-dimensional Athena++ MRI run for the optical disk."""
import argparse
import hashlib
import json
import math
from pathlib import Path
import subprocess

from grmhd3d_io import merge_vtk, read_parameters

ROOT = Path(__file__).resolve().parents[1]
CONFIG = ROOT / "tools/grmhd3d/athinput.afterglow"
COMMIT = "053bc738d5c85dac717326b4338b34c7db4e715d"
NX, NY, NZ = 48, 96, 24
LAYERS = 8


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def pack_row(values, heat):
    # Preserve the mean of the analytic annulus at every sampled height.
    # The isothermal solver has no radiative energy equation. Compress rare
    # stress peaks before using them as an intermittent heating proxy.
    mean = sum(values) / NY
    if mean <= 0:
        raise ValueError("Empty MRI row")
    if heat:
        # Use a superlinear response to stress. Let the saturation
        # level absorb their excess while preserving weaker fluctuations.
        values = [(v / mean) ** 1.6 for v in values]
    else:
        values = [v / mean for v in values]
    # Find one gain for the row *after* bounding it to the RG8 range.
    # This keeps isolated extremes from washing out the rest of the ring.
    lo, hi = 0., 1 / min(values)
    for _ in range(32):
        gain = (lo + hi) * .5
        if sum(min(2.98, max(.05, gain * v)) for v in values) < NY:
            lo = gain
        else:
            hi = gain
    return [round(85 * min(2.98, max(.05, gain * v))) for v in values]


def pack_frame(frame):
    if frame["shape"] != [NX, NY, NZ]:
        raise ValueError("Unexpected MRI mesh")
    fields = frame["fields"]
    density, magnetic = fields["rho"]["data"], fields["Bcc"]["data"]
    if min(density) <= 0 or not all(math.isfinite(v) for v in density):
        raise ValueError("Invalid density in MRI output")
    if not all(math.isfinite(v) for v in magnetic):
        raise ValueError("Invalid magnetic field in MRI output")
    output = bytearray()
    stress = energy = 0.
    # Athena VTK uses x-fast (radial) order. Store periodic y (azimuth)
    # fastest. Reduce only z, averaging the quadratic quantities, not B.
    for layer in range(LAYERS):
        for x in range(NX):
            heat, column = [0.] * NY, [0.] * NY
            for z in range(layer * (NZ // LAYERS), (layer + 1) * (NZ // LAYERS)):
                for y in range(NY):
                    i = (z * NY + y) * NX + x
                    bx, by, bz = magnetic[3*i:3*i+3]
                    work = -bx * by
                    pressure = .5 * (bx*bx + by*by + bz*bz)
                    energy += pressure
                    stress += work
                    heat[y] += max(0., work) + .25 * pressure
                    column[y] += density[i]
            for pair in zip(pack_row(heat, True), pack_row(column, False)):
                output.extend(pair)
    return output, energy / len(density), stress / len(density)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", required=True, type=Path)
    parser.add_argument("--run", required=True, type=Path)
    parser.add_argument("--output", type=Path, default=ROOT / "dist/data")
    args = parser.parse_args()
    revision = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=args.source, text=True).strip()
    if revision != COMMIT:
        raise ValueError("Use the pinned Athena++ revision")
    subprocess.run(["git", "diff", "--exit-code", "HEAD", "--", "src", "configure.py"], cwd=args.source, check=True)
    params = read_parameters(CONFIG)
    history = [[float(v) for v in line.split()] for line in
               (args.run / "afterglow.hst").read_text().splitlines() if line and not line.startswith("#")]
    if not history or abs(history[0][0]) > 1e-6 or history[-1][0] < 47900:
        raise ValueError("Incomplete native MRI history")
    drift = max(abs(row[2] / history[0][2] - 1) for row in history)
    if drift > 1e-4 or not all(math.isfinite(v) for row in history for v in row):
        raise ValueError("Invalid native history or excessive mass drift")
    data, times, energies, stresses, sources = bytearray(), [], [], [], []
    # Discard the linear seed phase. Preserve 31 consecutive native outputs,
    # enough for four overlapping 12-interval windows plus their endpoint.
    for index in range(89, 120):
        paths = sorted(args.run.glob(f"afterglow.block*.out2.{index:05d}.vtk"))
        frame = merge_vtk(paths)
        if abs(frame["time"] - index * float(params["output2"]["dt"])) > 20:
            raise ValueError("Unexpected native output time")
        packed, energy, stress = pack_frame(frame)
        data.extend(packed)
        times.append(frame["time"])
        energies.append(energy)
        stresses.append(stress)
        sources.append([sha256(path) for path in paths])
    initial_energy = sum(history[0][9:12]) / history[0][2]
    if min(energies) <= initial_energy or sum(stresses) <= 0:
        raise ValueError("Neither field growth nor outward transport may be assumed")
    digest = hashlib.sha256(data).hexdigest()
    metadata = {
        "solver": "Athena++", "commit": COMMIT, "problem": "hgb",
        "inputSha256": sha256(CONFIG), "binarySha256": sha256(args.source / "bin/athena"),
        "historySha256": sha256(args.run / "afterglow.hst"), "blockSha256": sources,
        "resolution": [NX, NY, NZ], "layers": LAYERS, "times": times,
        "packing": "time,z,x,y,RG8", "channels": ["heating proxy / 3", "relative density / 3"],
        "initialMagneticPressure": initial_energy, "magneticPressure": energies,
        "maxwellStress": stresses, "maxRelativeMassDrift": drift,
        "sha256": digest, "bytes": len(data),
    }
    args.output.mkdir(exist_ok=True, parents=True)
    (args.output / "afterglow-mri.bin").write_bytes(data)
    (args.output / "afterglow-mri.json").write_text(json.dumps(metadata, indent=2) + "\n")
    print(len(data), digest, "magnetic amplification", min(energies)/initial_energy,
          max(energies)/initial_energy, "mass drift", drift)


if __name__ == "__main__":
    main()
