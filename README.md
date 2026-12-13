# gaiya_uncap

GAIYA cap try-on: a phone camera filter that puts a 3D GAIYA bottle-opener cap on your head.

## Files

| Path | What it is |
|---|---|
| `index.html` | The page: camera, colour swatches, capture, cap fit panel |
| `cap3d.js` | The 3D cap: procedural geometry, textures, head occluder, pose smoothing, rendering |
| `caps/` | Product photos (colour reference), `wordmark.png` (the embroidery artwork) |
| `mp/` | MediaPipe Face Landmarker, served locally |
| `vendor/three/` | Three.js r170 (MIT), served locally. The addon imports point at `../../three.module.min.js`, so no import map is needed |
| `backup/index.original.html` | The flat-PNG version before the 3D upgrade |

## Run it in Codespaces and open it on an iPhone

1. In the Codespace terminal: `python3 -m http.server 8000`
2. Open the **Ports** tab, right-click port 8000, then **Port Visibility → Public** (a private port asks Safari to sign in to GitHub first).
3. Open the forwarded `https://…-8000.app.github.dev` address in Safari on the iPhone. The camera needs HTTPS, which the forwarded address provides.

Needs iOS 15 or later for WebGL2. Without it the page falls back to the flat cap image.

## How the 3D cap works

- **Head pose**: Face Landmarker runs with `outputFacialTransformationMatrixes`. The matrix maps MediaPipe's canonical face space (cm; +x subject's left, +y up, +z out of the face) into camera space. Three.js renders with the same camera MediaPipe assumes (63° vertical field of view), cropped exactly like the video, so the cap lines up with the face at any yaw, pitch or roll.
- **Skull anchor**: the cap is placed on an ellipsoid skull fitted to the canonical face mesh inside `face_landmarker.task` (`SKULL` and `FIT` in `cap3d.js`). The band sits about 2.5 cm above the brows and drops over the back of the head.
- **Occlusion**: the skull ellipsoid is drawn depth-only before the cap, so the far side of the cap disappears behind the head.
- **Smoothing**: One Euro filters on position and rotation: steady when you're still, little lag when you move.
- **Lighting**: the camera image's average brightness and colour scale the cap's lights, so it doesn't glow in a dark room.
- **Capture**: the 3D render is drawn into the same canvas as the video, so photos and videos include it.
- **Front camera**: the preview is mirrored like a mirror, and the logo artwork is flipped back so "Gaiya" still reads correctly.

## Cap fit panel

The sliders icon (top right) opens the fit panel: size, width, height, depth, up/down, forward/back, left/right, tilt, turn, lean, head size (the occluder) and smoothing. Settings are saved on the device. **Show head mesh** draws the occluder as a wireframe, which helps when lining it up.

## Replacing the procedural cap with a GLB

Put the model in the repo, for example `models/gaiya-cap.glb`, then either open the page with `?glb=models/gaiya-cap.glb` or set `CAP_GLB` in `index.html`. The page only loads GLBs from its own site.

Model conventions:

- glTF defaults: Y up, metres (scaled ×100 to cm).
- Origin at the centre of the band opening, brim pointing **+Z**, wearer's right towards **−X** (where the bottle opener sits).
- Material or mesh names containing `fabric`, `crown`, `brim`, `panel`, `button` or `cap` get the colourway's fabric colour. Names containing `thread`, `embroid`, `logo` or `stitch` get its thread colour. Anything else keeps its own material, which suits the metal opener. Use a light grey base colour on tinted materials: the tint multiplies it.
- With the front camera, the GLB is mirrored so baked-in text reads correctly. Pass `{mirrorWithSelfie: false}` to `loadModel` to turn that off.

The depth-only head occluder and forehead shadow stay in place with a GLB.

## Rolling back

`cp backup/index.original.html index.html` restores the flat version. `cap3d.js` and `vendor/` are then unused.
