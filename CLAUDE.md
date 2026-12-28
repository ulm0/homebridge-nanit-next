# homebridge-nanit-next

Homebridge plugin for Nanit baby cameras. TypeScript (ESM), published to npm.

## Commands

- `npm ci`, then `npm test`. `npm test` deletes `dist/`, recompiles and runs `node --test`. The tests import from `dist/`, so `node --test` alone after editing `src/` tests stale code.
- There is no lint or format script. CI runs `npm test` on Node 20, 22 and 24.

## Things that break silently

- `src/nanit/protobuf/nanit.proto` is reverse engineered and read from `src/` at runtime, so it is listed in `files` in package.json. Do not renumber or retype fields without a capture from a camera.
- A config option lives in four places: `config.schema.json`, `src/settings.ts`, the README table and the default in the code.
- Changing accessory UUIDs (from `camera_uid`) or service names breaks users' existing HomeKit setups.
- `nanit-tokens.json` is written by both `src/nanit/auth.ts` and `homebridge-ui/server.js`.
- `homebridge-ui/` is plain JavaScript. Nothing type-checks or tests it.

## Testing limits

There is no camera in CI, and no test covers FFmpeg streaming, recording or login. Say what was not tried on a real camera.

## Security

This is a baby monitor. Report vulnerabilities privately (see SECURITY.md), never in a public issue or pull request. Never log tokens.

## Release

Bump `version` in package.json and package-lock.json, tag it `X.Y.Z` (no `v`) and publish a GitHub release. `publish.yml` then runs the tests and publishes to npm.
