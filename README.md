# Storybuilder

A personal harness for developing short fiction on Android. You give instructions; an AI agent edits the outline, characters and story files, which are stored on the device so they never degrade the way a long chat does.

Spec: [SPEC.md](SPEC.md)

## Use it

Open https://thelazyfox.github.io/storybuilder/ in Chrome on Android, then choose **Install app**. Add your Venice API key in Settings.

All stories live in the browser's storage on that device. Use **Export all** in Settings for backups.

## Develop

Plain HTML, CSS and ES modules at the repo root, which GitHub Pages serves directly; no build step. Serve it locally with any static server, e.g. `python3 -m http.server`.

GitHub Pages publishes the root of `main` (Settings → Pages → Deploy from a branch → `main` / `(root)`). **Bump `VERSION` in `sw.js` on every change** so installed copies pick up the update.

The deployed origin (`thelazyfox.github.io`) must not change: browser storage is tied to it. Data schema changes go through `MIGRATIONS` in `js/db.js`.

## Third-party

`skills/humanizer/` is the [Humanizer](https://github.com/blader/humanizer) skill by Siqi Chen (MIT, see its LICENSE), vendored at commit a32f244 as `SKILL.md`. `FICTION.md` is Storybuilder's fiction adaptation of it, which is what the app runs on story prose after drafting.
