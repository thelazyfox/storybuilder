# Storybuilder

A personal harness for developing short fiction on Android. You give instructions; an AI agent edits the brief, outline and story files, which are stored on the device so they never degrade the way a long chat does.

Spec: [SPEC.md](SPEC.md)

## Use it

Open https://thelazyfox.github.io/storybuilder/ in Chrome on Android, then choose **Install app**. Add your Venice API key in Settings.

All stories live in the browser's storage on that device. Use **Export all** in Settings for backups.

## Develop

Plain HTML, CSS and ES modules in `docs/` (the folder GitHub Pages serves); no build step. Serve it locally with any static server, e.g. `python3 -m http.server -d docs`.

GitHub Pages publishes `docs/` from `main` (Settings → Pages → Deploy from a branch → `main` / `docs`). **Bump `VERSION` in `docs/sw.js` on every change** so installed copies pick up the update.

The deployed origin (`thelazyfox.github.io`) must not change: browser storage is tied to it. Data schema changes go through `MIGRATIONS` in `docs/js/db.js`.
