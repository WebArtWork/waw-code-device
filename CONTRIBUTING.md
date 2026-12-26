# Contributing

## Local setup

Node.js 24 or newer:

```shell
npm install
npm test     # builds and tests with stand-ins for Codex and Claude Code, without network
npm start    # build and start the device
```

## From pull request to release

Every change reaches npm the same way, as in the framework packages (`WebArtWork/ngx-packages`). People who use
it find each change in `CHANGELOG.md` and in its GitHub release, with a link to the pull request.

1. **Branch** from `master` (`fix/<topic>`, `feat/<topic>`, `docs/<topic>`, `chore/<topic>`).
2. **Change and test:** `npm test`. Say in the pull request which real CLI you tried it with.
3. **Add a changeset:** `npm run changeset`, pick `patch` (fix) or `minor` (feature), write one or two sentences
   for the people who use it, and commit the file in `.changeset/` with the change. Without a terminal, write
   it by hand as `.changeset/<topic>.md`:

   ```md
   ---
   '@wawjs/waw-code-device': patch
   ---

   `waw-code-device status` now shows when a limit resets.
   ```

   `src/`, `package.json`, `README.md` and `LICENSE` ship in the package, so a change to them needs a changeset. A change that ships nothing for users (a dev dependency, a script) gets an
   empty one: `npx changeset --empty`. CI, tests and repository docs need none.
4. **Open the pull request** and fill in the template. The title is a conventional commit (`fix: ...`).
5. **CI** builds, runs the tests, checks that a changeset is there and shows it in the run summary, and lists the
   files the release would publish.
6. **Review and merge** (squash). The changesets wait on `master`.
7. **Release pull request.** The Release workflow opens or updates "chore(release): publish": it bumps the version
   and writes `CHANGELOG.md`, every entry with its pull request link and author.
8. **Release.** Merging the release pull request publishes to npm (`scripts/release.mjs`: trusted publishing over
   OIDC with provenance, no npm token in the repository), tags `@wawjs/waw-code-device@<version>` and creates the GitHub
   release.

Nobody publishes, tags or creates a GitHub release by hand. `npm run release:dry-run` shows what would ship.

## Dependencies

Exact versions, without `^`. Update one in a pull request with a changeset.
