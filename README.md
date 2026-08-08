# Monke / Wake

**Why is monke awake?**

Monke / Wake is a local-first ResMed EDF workbench for finding sustained shifts into awake-like breathing and looking backward for PAP-circuit-visible suspects.

![Monke / Wake preview](public/og.png)

## What it does

- Reads individual ResMed EDF files or an exported folder in the browser.
- Combines multiple PAP sessions into sleep nights and discards sessions shorter than 30 minutes.
- Detects breath-morphology transitions that resemble wakefulness.
- Looks backward for leak, flow limitation, central wobble, apnea or pause, pressure movement, and timing compatible with possible PLMS.
- Preserves tiny leak and flow-limitation blips as potential precursors instead of requiring clinically dramatic excursions.
- Stops scoring after the inferred final awakening so post-sleep mask-on wallowing does not inflate the result.
- Provides per-night inspection, duration-scaled event jewels, cause colors, and zoomable longitudinal counts and awake-like duration.
- Includes a quiet personal filter for resonant breathing at the beginning of a session.

## Important interpretation boundary

This tool identifies breathing-pattern transitions that resemble wakefulness; it does not score cortical arousals. PAP flow can show useful physiology, but it cannot see EEG-defined sleep state or causes outside the PAP circuit.

This is an exploratory analysis tool, not medical software, diagnosis, or treatment guidance.

## Privacy and scope

- Analysis happens locally in the browser.
- EDF data is not uploaded to an application server.
- ResMed only. Philips data does not provide the same accessible high-resolution signal set used by this detector.
- Results are heuristic and intentionally inspectable rather than presented as ground truth.

## Run locally

Requires Node.js 22.13 or newer.

```bash
npm install
npm run dev
```

For a production build:

```bash
npm run build
```

The hosted build is available at [monke-wake.eblu.chatgpt.site](https://monke-wake.eblu.chatgpt.site/).

## License

[MIT](LICENSE) © 2026 existentialblu
