import argparse
from pathlib import Path

import numpy as np
from plyfile import PlyData, PlyElement


parser = argparse.ArgumentParser(description="Crop a Gaussian PLY with an axis-aligned 3D box.")
parser.add_argument("input")
parser.add_argument("output")
parser.add_argument("--min", nargs=3, type=float, required=True, dest="minimum")
parser.add_argument("--max", nargs=3, type=float, required=True, dest="maximum")
parser.add_argument("--min-luminance", type=float, default=0.0)
parser.add_argument("--min-opacity", type=float, default=0.0)
parser.add_argument("--largest-component-radius", type=float, default=0.0)
args = parser.parse_args()

source = PlyData.read(args.input)
vertices = source["vertex"].data
xyz = np.column_stack((vertices["x"], vertices["y"], vertices["z"]))
minimum = np.asarray(args.minimum)
maximum = np.asarray(args.maximum)
keep = np.all((xyz >= minimum) & (xyz <= maximum), axis=1)
if args.min_luminance > 0:
    colors = 0.5 + 0.28209479177387814 * np.column_stack(
        (vertices["f_dc_0"], vertices["f_dc_1"], vertices["f_dc_2"])
    )
    luminance = colors @ np.array([0.2126, 0.7152, 0.0722])
    keep &= luminance >= args.min_luminance
if args.min_opacity > 0:
    opacity = 1.0 / (1.0 + np.exp(-vertices["opacity"]))
    keep &= opacity >= args.min_opacity
if args.largest_component_radius > 0:
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components
    from scipy.spatial import cKDTree

    selected_indexes = np.flatnonzero(keep)
    selected_xyz = xyz[selected_indexes]
    pairs = cKDTree(selected_xyz).query_pairs(args.largest_component_radius, output_type="ndarray")
    rows = np.concatenate((pairs[:, 0], pairs[:, 1], np.arange(len(selected_xyz))))
    columns = np.concatenate((pairs[:, 1], pairs[:, 0], np.arange(len(selected_xyz))))
    graph = coo_matrix((np.ones(len(rows)), (rows, columns)), shape=(len(selected_xyz), len(selected_xyz)))
    _, labels = connected_components(graph, directed=False)
    component_sizes = np.bincount(labels)
    largest_label = int(component_sizes.argmax())
    component_keep = labels == largest_label
    keep[:] = False
    keep[selected_indexes[component_keep]] = True
    print(f"Largest component: {int(component_keep.sum())} Gaussians at radius {args.largest_component_radius}")

output = Path(args.output)
output.parent.mkdir(parents=True, exist_ok=True)
PlyData(
    [PlyElement.describe(vertices[keep], "vertex")],
    text=source.text,
    byte_order=source.byte_order,
).write(output)
print(f"Kept {int(keep.sum())} of {len(vertices)} Gaussians ({keep.mean() * 100:.2f}%)")
print(output)
