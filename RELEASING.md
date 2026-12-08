# Releasing Notchy

Notchy follows [Semantic Versioning](https://semver.org/). For as long as the version is `0.x`, the rules are:
- a **minor** bump (`0.3.0`) for new user-facing features or a schema change;
- a **patch** bump (`0.3.1`) for fixes only;
- `-rc.N` for a candidate that you want to dogfood before the real release.

## 1. Prepare the release branch

```bash
git checkout main && git pull --ff-only
git checkout -b release/vX.Y.Z
pnpm release:version bump X.Y.Z
```

`scripts/release-version.mjs` is the only owner of the version number. It rewrites every file that declares the version and refuses to run if those files already disagree or if the new version is not newer than the current one:
- `package.json`
- `src-tauri/tauri.conf.json`
- `src-tauri/Cargo.toml`
- `src-tauri/Cargo.lock`
- `settings_version` in `messages/en.json` and `messages/vi.json`

Never edit these version fields by hand. CI runs `pnpm test:release-tooling`, which fails when they drift.

## 2. Write the release documents

1. Add a `## [X.Y.Z] - YYYY-MM-DD` section at the top of `CHANGELOG.md`, in Keep a Changelog format. Use the headings Added, Changed, Fixed and Upgrade.
2. Create `specs/notes/YYYY-MM-DD-vX.Y.Z.md` with these sections:
   - `**Serves:**` the stories it ships
   - Changes
   - Distribution scope
   - Data and upgrade policy (schema version, backup and downgrade advice)
   - an Acceptance checklist
3. Point `README.md`, `README.vi.md` and `ROADMAP.md` at the new version.
4. Run `pnpm test:roadmap` and commit the regenerated `specs/STATUS.md` if it changed.

## 3. Run the local gate

```bash
pnpm release:dogfood
```

This command:
- refuses a dirty tree;
- runs the full release gate in order (`RELEASE_GATE_ORDER` in `scripts/release-dogfood.mjs`: contracts, clippy, cargo tests, type check, unit, E2E, DB mutation tests, build);
- builds the DEB into `artifacts/X.Y.Z/` with a checksum.

Install that DEB and run the [desktop smoke checklist](specs/2026-07-27-desktop-release-smoke-checklist.md) before you tag.

## 4. Merge

Open a PR from `release/vX.Y.Z` to `main` titled `chore(release): vX.Y.Z`. Merge it with a merge commit once CI (quality, rust, e2e) is green.

## 5. Tag

```bash
git checkout main && git pull --ff-only
git tag -a vX.Y.Z -m "Notchy vX.Y.Z: <one-line headline>"
git push origin vX.Y.Z
```

The tag triggers `.github/workflows/release.yml`. It re-runs the CI gates on the tagged commit, then builds unsigned Linux x86_64 DEB and RPM packages into a **draft** GitHub release.

## 6. Verify and publish

The workflow also uploads `SHA256SUMS`, hashed from the uploaded assets.

```bash
gh run watch                                  # wait for the Release workflow
mkdir -p artifacts/X.Y.Z/release && cd artifacts/X.Y.Z/release
gh release download vX.Y.Z --pattern '*.deb' --pattern '*.rpm' --pattern SHA256SUMS
sha256sum -c SHA256SUMS                       # the packages you test are the ones published
```

1. Install the downloaded packages. Tick the Acceptance checklist in the release note.
2. Paste the release note's highlights into the release body. Upgrade advice is mandatory whenever the schema changed.
3. Publish the release:

```bash
gh release edit vX.Y.Z --draft=false --latest --notes-file <body.md>
```

## If something goes wrong

- **CI or the Release workflow fails before publishing:**
  1. Delete the draft release.
  2. Delete the tag: `git push origin :refs/tags/vX.Y.Z && git tag -d vX.Y.Z`.
  3. Fix the problem on `main`.
  4. Tag again.
- **After publishing:** never move a published tag. Ship a patch release instead.
