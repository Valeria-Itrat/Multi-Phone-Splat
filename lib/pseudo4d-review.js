const fs = require('fs');

const TYPE_INFO = {
  char: ['Int8', 1], int8: ['Int8', 1], uchar: ['UInt8', 1], uint8: ['UInt8', 1],
  short: ['Int16', 2], int16: ['Int16', 2], ushort: ['UInt16', 2], uint16: ['UInt16', 2],
  int: ['Int32', 4], int32: ['Int32', 4], uint: ['UInt32', 4], uint32: ['UInt32', 4],
  float: ['Float', 4], float32: ['Float', 4], double: ['Double', 8], float64: ['Double', 8]
};

function quantile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.min(sorted.length - 1, Math.round((sorted.length - 1) * fraction)))];
}

function readPlyBounds(filename, maximumSamples = 4096) {
  const descriptor = fs.openSync(filename, 'r');
  try {
    const head = Buffer.alloc(65536);
    const headLength = fs.readSync(descriptor, head, 0, head.length, 0);
    const text = head.subarray(0, headLength).toString('latin1');
    const marker = text.indexOf('end_header');
    if (marker < 0) throw new Error(`PLY header is too large or invalid: ${filename}`);
    const lineEnd = text.indexOf('\n', marker);
    const dataOffset = lineEnd + 1;
    const lines = text.slice(0, marker).split(/\r?\n/);
    const format = lines.find(line => line.startsWith('format '))?.split(/\s+/)[1];
    const vertexLine = lines.find(line => line.startsWith('element vertex '));
    const count = Number(vertexLine?.split(/\s+/)[2]);
    if (!count) throw new Error(`PLY contains no vertices: ${filename}`);
    let inVertex = false;
    const properties = [];
    for (const line of lines) {
      if (line.startsWith('element ')) inVertex = line.startsWith('element vertex ');
      else if (inVertex && line.startsWith('property ') && !line.startsWith('property list ')) {
        const [, type, name] = line.trim().split(/\s+/);
        properties.push({ type, name });
      }
    }
    const coordinates = [[], [], []];
    const step = Math.max(1, Math.floor(count / maximumSamples));
    if (format === 'ascii') {
      const body = fs.readFileSync(filename, 'utf8').slice(dataOffset).split(/\r?\n/);
      const indexes = ['x', 'y', 'z'].map(name => properties.findIndex(item => item.name === name));
      for (let index = 0; index < Math.min(count, body.length); index += step) {
        const values = body[index].trim().split(/\s+/);
        indexes.forEach((propertyIndex, axis) => coordinates[axis].push(Number(values[propertyIndex])));
      }
    } else if (format === 'binary_little_endian' || format === 'binary_big_endian') {
      let stride = 0;
      for (const property of properties) {
        const info = TYPE_INFO[property.type];
        if (!info) throw new Error(`Unsupported PLY property type ${property.type}`);
        property.offset = stride;
        property.reader = `read${info[0]}${info[1] === 1 ? '' : format === 'binary_little_endian' ? 'LE' : 'BE'}`;
        stride += info[1];
      }
      const xyz = ['x', 'y', 'z'].map(name => properties.find(item => item.name === name));
      if (xyz.some(item => !item)) throw new Error(`PLY has no xyz coordinates: ${filename}`);
      const row = Buffer.alloc(stride);
      for (let index = 0; index < count; index += step) {
        if (fs.readSync(descriptor, row, 0, stride, dataOffset + index * stride) !== stride) break;
        xyz.forEach((property, axis) => coordinates[axis].push(row[property.reader](property.offset)));
      }
    } else throw new Error(`Unsupported PLY format ${format}`);
    if (!coordinates[0].length) throw new Error(`Could not sample PLY coordinates: ${filename}`);
    const low = coordinates.map(values => quantile(values.filter(Number.isFinite), 0.02));
    const high = coordinates.map(values => quantile(values.filter(Number.isFinite), 0.98));
    const center = low.map((value, axis) => (value + high[axis]) / 2);
    const extent = Math.max(...high.map((value, axis) => value - low[axis]), 1e-6);
    return { center, extent, sampled: coordinates[0].length, count };
  } finally { fs.closeSync(descriptor); }
}

function buildStabilization(frames) {
  const usable = frames.map(frame => {
    try { return { ...frame, bounds:readPlyBounds(frame.path) }; }
    catch (error) { return { ...frame, bounds:null, stabilizationWarning:error.message }; }
  });
  const valid = usable.filter(frame => frame.bounds);
  if (!valid.length) throw new Error('No readable Gaussian PLY frames were found for pseudo-4D review');
  const canonicalCenter = [0, 1, 2].map(axis => quantile(valid.map(frame => frame.bounds.center[axis]), 0.5));
  const canonicalExtent = quantile(valid.map(frame => frame.bounds.extent), 0.5);
  const maximumTranslation = canonicalExtent * 0.025;
  const raw = usable.map(frame => {
    if (!frame.bounds) return { translation:[0, 0, 0], scale:1 };
    const scale = Math.max(0.98, Math.min(1.02, canonicalExtent / frame.bounds.extent));
    const translation = canonicalCenter.map((value, axis) => value - frame.bounds.center[axis] * scale);
    const length = Math.hypot(...translation);
    const limited = length > maximumTranslation ? translation.map(value => value * maximumTranslation / length) : translation;
    return { translation: limited, scale };
  });
  // A zero-phase forward/backward EMA avoids lag while suppressing frame-to-frame jitter.
  const smooth = sequence => {
    const pass = values => values.reduce((out, value, index) => {
      out.push(index ? out[index - 1] * 0.72 + value * 0.28 : value);
      return out;
    }, []);
    const forward = pass(sequence);
    const backward = pass([...forward].reverse()).reverse();
    return forward.map((value, index) => (value + backward[index]) / 2);
  };
  const axes = [0, 1, 2].map(axis => smooth(raw.map(item => item.translation[axis])));
  const scales = smooth(raw.map(item => item.scale));
  return {
    schemaVersion: 1,
    mode: 'pseudo-4d-da3-per-frame',
    coordinateFrame: 'apriltag:0-when-calibrated',
    stabilization: 'robust-bounds-conservative-translation-scale-zero-phase-ema',
    canonicalCenter,
    canonicalExtent,
    frames: usable.map((frame, index) => ({
      ...frame,
      path: undefined,
      gaussianCount: frame.bounds?.count ?? null,
      transform: { position: axes.map(values => values[index]), scale: [scales[index], scales[index], scales[index]], rotation: [0, 0, 0, 1] }
    }))
  };
}

module.exports = { buildStabilization, readPlyBounds };
