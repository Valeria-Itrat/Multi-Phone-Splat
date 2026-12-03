const fs = require('node:fs/promises');
const path = require('node:path');
const { originalUnityImage } = require('../lib/unity-captures');

// DA3 takes directories of images named by camera. Prepare only its selected
// frames here; Frame Review and official splat generation read the original PNGs.
async function prepare(session, imageRoot, selection) {
  const manifest = JSON.parse((await fs.readFile(path.join(session, 'frame-manifest.json'), 'utf8')).replace(/^\uFEFF/, ''));
  const frames = manifest.frames.filter(frame => !selection || selection === frame.folder);
  if (!frames.length || manifest.source !== 'unity') throw new Error('Select an available Unity frame.');
  const root = path.dirname(path.dirname(session));
  for (const frame of frames) {
    if (!/^frame[-_]\d+$/.test(frame.folder)) throw new Error('Unexpected Unity frame folder');
    const target = path.join(imageRoot, frame.folder);
    await fs.mkdir(target, { recursive: true });
    for (const view of frame.files) {
      if (!/^cam-\d+\.png$/.test(view.file)) throw new Error('Unexpected camera filename');
      const source = manifest.unity.layout === 'camera-folders'
        ? await originalUnityImage(root, manifest.unity.source, view.image)
        : path.join(session, frame.folder, view.file);
      if (!source) throw new Error('Missing Unity image: ' + view.file);
      await fs.copyFile(source, path.join(target, view.file));
    }
  }
}

if (require.main === module) prepare(...process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
