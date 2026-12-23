---
"@solidjs/prerender": minor
"prerender-crawler": minor
---

A hybrid build's live server now answers `prerendered()` calls from their artifacts.

**`@solidjs/prerender`.** Before, only the browser read artifacts: a page the live server rendered ran the function again, so a first load could be slower than a navigation and show different data. The server now reads the artifact too, and runs the function only when there is none. A server component is answered from its artifact when it rendered to plain markup; one with slots, streamed boundaries or live holes still runs.

The build writes these artifacts into the server output as modules (`_prerendered/`), so a host that bundles the server carries them along and no file system is read.

Behavior change: a first load in a hybrid build is now as old as the build, and so is a prerendered call made inside another server function. Use an ordinary server function for a read that has to be fresher.

**`prerender-crawler`.** Integrations can declare `bundle` (packages compiled into the server build) and `serverModule` (a module of the server build written in `teardown`), and receive the server output directory as `context.serverDir`.
