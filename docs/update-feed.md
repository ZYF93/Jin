# Auto-update feed (D22)

Status / decision needed from the user:

- Default hosting is **GitHub Releases** (`publish` in
  `electron-builder.json5`, owner ZYF93 / repo Jin). The packaged app's
  `app-update.yml` points there; `RELEASES_FEED_URL` is the fallback.
- The feed is **configurable**: Settings → updates feed URL, or
  `JIN_UPDATE_FEED_URL` env override. A configured URL switches
  electron-updater to the **generic provider** (`latest.yml` /
  `latest-mac.yml` / `latest-linux.yml` + artifacts under one base URL).
- Feed URLs must be HTTPS (plain HTTP only for localhost testing) — see
  `feedUrlProblem` in `electron/core/update/feed-validate.ts`.
- Before pointing users at a self-hosted generic feed, validate the
  directory locally: `vpx ./scripts/validate-update-feed.ts <dir>`
  (yml parse, file existence, size, sha512).

**Hosting decision is the user's**: staying on GitHub Releases needs no
action; moving to self-hosted generic (own domain/CDN) needs a host that
serves the yml + installers over HTTPS with range-request support. No
hosting was provisioned by this change.
