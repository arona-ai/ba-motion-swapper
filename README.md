# BA Motion Swapper

A browser-based Blue Archive motion swapper with motion swapping, the MX toon shader, mobile controls, animated exports, and AR playback.

## Features

- Browse Blue Archive models from the [lihaohong6/BlueArchiveModels](https://github.com/lihaohong6/BlueArchiveModels) catalog.
- Load any catalog model as the target.
- Transfer an animation from another model as the source.
- Keep the selected source and clip when switching the target model.
- MX toon shader with adjustable shadow, rim, hair specular, ink outline, and dither settings.
- Color or image background, with optional transparent export background.
- Export GIF, APNG, or MP4 with duration, FPS, and live progress.
- AR playback through WebXR/ARCore when available, with an AR.js marker fallback.
- Mobile layout with full-screen stage and slide-in Models/Controls drawers.

## Requirements

- Node.js 18 or newer.
- A modern browser with WebGL.
- Internet access for the model catalog and model files.
- HTTPS for camera and AR features.
- WebXR AR needs a compatible Android device with ARCore and a supporting browser.
- Marker AR works without ARCore, but still needs camera access.

## Setup

```bash
npm install
npm run dev
```

Open `https://localhost` and accept the self-signed development certificate.

To use a phone on the same network, open `https://<your-computer-ip>` and accept the certificate on the phone.

## Build

```bash
npm run build
npm run preview
```

The production build is written to `dist/`. The preview server also uses HTTPS on port 443.

## Usage

1. Pick a model in the left sidebar. It becomes the target.
2. Choose a source model and a clip in the Animation card.
3. Press **Play**, then adjust speed, timeline, or loop.
4. Adjust lighting, background, and MX shader settings in the Controls panel.
5. Choose an export format and press **Export animation**.

The target model keeps its own body while the source animation drives the pose. Missing bones fall back to the target idle animation.

## Background

- Pick a color with the background color input.
- Use **Image…** to upload a background image.
- Press **×** to return to the color background.
- Enable **Transparent background** for GIF/APNG exports with alpha.

MP4 does not support transparency. MP4 exports use the current background color.

## Export

| Format | Transparency | Notes |
| --- | --- | --- |
| GIF | Yes | 256-color palette. 60 FPS is approximated because GIF frame delays use centiseconds. |
| APNG | Yes | True frame delays; best choice for transparent 60 FPS. |
| MP4 | No | Uses WebCodecs and the current background color. Chrome/Edge recommended. |

GIF cannot store exact 60 FPS timing. The encoder alternates 10 ms and 20 ms delays to average 60 FPS. Use APNG or MP4 when exact 60 FPS matters.

## AR

The AR card offers four modes:

- **Auto**: uses WebXR/ARCore when supported, otherwise marker mode.
- **WebXR / ARCore**: immersive AR with hit testing. Tap a detected surface to place the model.
- **Marker**: AR.js Hiro marker tracking. Print the marker or show it on another screen, then point the camera at it.
- **Off**: disables AR.

Use **Download Hiro marker** to get the printable marker image.

Marker sensitivity:

- **Low / fast**: 640x480, 30 Hz. Best for slower phones.
- **Normal**: 960x720, 60 Hz. Default.
- **High / small or far marker**: 1280x720 source, 960x720 detection, 60 Hz. Better for distant or small markers, but heavier.

The BlackBerry KEY2 is not ARCore-certified, so **Auto** selects marker mode on that device.

## Credits

- Models: [lihaohong6/BlueArchiveModels](https://github.com/lihaohong6/BlueArchiveModels)
- MX shader: adapted from [kotonbu/ba-motion-swap](https://github.com/kotonbu/ba-motion-swap) (`mx-shaders.js`)
- AR marker tracking: [AR.js](https://github.com/AR-js-org/AR.js)
- 3D rendering: [three.js](https://threejs.org/)
- GIF encoding: [gifenc](https://github.com/mattdesl/gifenc)
- APNG encoding: [UPNG.js](https://github.com/photopea/UPNG.js)
- MP4 muxing: [mp4-muxer](https://github.com/Vanilagy/mp4-muxer)

## Notes

- Camera and WebXR require HTTPS. The development server uses a self-signed certificate.
- High marker sensitivity increases CPU and camera resolution, which can lower the frame rate on older phones.
- The app has no backend. Model files are fetched directly from the public catalog.

## License

MIT, see [LICENSE](LICENSE). The 8th Wall engine binary is installed from npm under its own license.
