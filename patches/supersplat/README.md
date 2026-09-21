# Embedded SuperSplat temporal playback

The dashboard's **Splat review** embeds SuperSplat for trained 4DGS sequences.
The server provides `/api/supersplat/sequence`, and the editor loads its manifest
through the `sequence` URL parameter. Frames are fetched on demand as Gaussian
PLY files, using SuperSplat's timeline and persistent scene.

`temporal-sequence.patch` preserves the local editor changes required by this
integration. It modifies `src/file-handler.ts`, `src/main.ts`, and
`src/sequence.ts` to accept frame URLs, load a manifest, initialize frame zero,
and update the timeline through its setter events.

- Upstream: https://github.com/playcanvas/supersplat
- Version: 3.3.0
- Base commit: `f345ae5d667f4134e21be7dec01b09b78893203a`
- License: MIT; the upstream notice is included in `LICENSE`.

The editor remains an external dependency. This repository stores the patch,
not its generated `dist` bundle or `node_modules`.

## Install from a fresh checkout

Use Node.js 20.19 or newer. Run these PowerShell commands from the
Multi-Phone-Splat project directory, using a new directory for the editor:

```powershell
$projectRoot = (Get-Location).Path
$supersplatRoot = Join-Path $env:USERPROFILE 'repo\supersplat'
$sequencePatch = Join-Path $projectRoot 'patches\supersplat\temporal-sequence.patch'

git clone https://github.com/playcanvas/supersplat.git $supersplatRoot
git -C $supersplatRoot checkout --detach f345ae5d667f4134e21be7dec01b09b78893203a
git -C $supersplatRoot apply --check $sequencePatch
git -C $supersplatRoot apply $sequencePatch

Push-Location $supersplatRoot
npm ci
npm run build
Pop-Location

$env:SUPERSPLAT_ROOT = $supersplatRoot
npm start
```

`SUPERSPLAT_ROOT` points to the editor repository, whose `dist` directory is
served by the dashboard. Set it in the same shell before starting the server.
The existing workstation defaults to `C:\Users\EXP_Research\repo\supersplat`.

An existing installation with these edits already applied needs no second
application. Check its patch state with:

```powershell
git -C $supersplatRoot apply --reverse --check $sequencePatch
```

Successful completion confirms that the patched hunks are present. Rebuild with
`npm run build` inside the editor repository after changing its source.
