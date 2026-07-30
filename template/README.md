# Angular project template

Base Angular workspace that new projects under `makable-projects/` are copied from.
Generated with Angular CLI 22.0.9.

**Do not build features in here.** Anything added to this folder lands in every project
created afterwards. Edit it only to change what all new projects start with.

## What's configured

| Setting    | Value                                      |
| ---------- | ------------------------------------------ |
| Components | Standalone (no NgModules)                  |
| Routing    | Enabled — `src/app/app.routes.ts`          |
| Styling    | CSS                                        |
| Change det | Zoneless (no `zone.js`)                    |
| Tests      | Vitest                                     |

The root component is intentionally blank: `app.html` contains only `<router-outlet />`.
Add routes in `app.routes.ts` and build pages as standalone components.

## Shell files

Left in place and normally not edited:

- `src/main.ts` — bootstraps `App` with `appConfig`
- `src/app/app.config.ts` — providers, including `provideRouter(routes)`
- `src/index.html` — document shell
- `angular.json` — build and serve targets

## Commands

```bash
npm start        # dev server on http://localhost:4200
npm run build    # production build into dist/
npm test         # unit tests
```

`node_modules` is committed to the working copy but gitignored; `package-lock.json` **is**
committed so installs stay reproducible. A project copied from this template already has
its dependencies and can build without running `npm install`.
