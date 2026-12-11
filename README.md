# Your Blurry SDK app

This app builds on the [Blurry SDK quickstart](https://www.useblurry.com/developers/sdk) with keyboard movement controls. It opens on Seven Dials; use the **Location** picker (top left) to switch between all the [demo models](https://www.useblurry.com/developers/sdk-demo-models). The choice is kept in the URL (`#place=<placeId>`), so you can link to a scene.

The included [Blurry SDK docs skill](.agents/skills/blurry-sdk-docs/SKILL.md) directs coding agents to official SDK guides and Markdown examples. Agents that support `.agents/skills/` can discover it automatically; for other agents, copy the skill to their supported location or reference the file in your prompt.

## Run locally

Use Node.js 22.12 or newer and a browser with WebGL2 support:

```sh
npm install
npm run dev
```

Open the URL Vite prints. Use W/S to move forward and back, A/D to turn left and right, Q/E to strafe left and right, and X/Y to fly up and down (no gravity). Loading requires an internet connection; no Blurry account, API key, or backend setup is needed.

## Change the scene

Edit `src/App.tsx`. Keep `SplatProvider` inside `Canvas` and place your `GaussianSplat` components inside the provider.

`KeyboardCamera` in `src/App.tsx` moves the camera (W/S forward and back, A/D turn, Q/E strafe, X/Y up and down). The SDK renders the splat while your app controls the camera.

Scenes are listed in `src/data/blurry_demo_scenes.json`. Each entry has the Blurry `placeId`/`modelId`, its GPS position, a column-major model→world `transform` (Blurry’s place × model matrices), a camera `start` position, and `northYawDeg` for aligning the fireworks with real-world bearings. Add an entry to add a scene to the picker. The [data loading guide](https://www.useblurry.com/developers/sdk-loading-models) covers your own files and loading callbacks.

The SDK handles model loading. In Three.js, dispose models and the runtime when you finish using them; React adapters handle cleanup when unmounted. Keep the exact SDK version in `package.json`, commit your lockfile, and run `npm run build` after changes.

`styles.css` contains the page sizing and background. You can replace it with your preferred styling approach. TypeScript and Vite are development tools; the build produces static HTML, CSS, and JavaScript.

# Deployment

Pushing to `main` deploys to GitHub Pages via `.github/workflows/deploy-pages.yml` (one-time setup: repo **Settings → Pages → Source: GitHub Actions**). The site is served at `https://<user>.github.io/<repo-name>/`; the workflow passes that subpath to Vite with `--base`.

To build the same thing locally: `npm run build -- --base=/<repo-name>/`, then `npx vite preview --base=/<repo-name>/`.

# License

The starter code is MIT licensed; see `LICENSE`. Model assets have their own usage terms.
