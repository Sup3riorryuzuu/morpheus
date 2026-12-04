# Publishing MORPHEUS on GitHub

This repository is prepared as a public source repository. It has not been pushed to GitHub by this
preparation step.

## 1. Create an empty GitHub repository

On GitHub, create a repository named `MORPHEUS`. Choose public or private as intended. Do not ask
GitHub to add a README, license, or `.gitignore`: those files are already present here.

## 2. Initialize and inspect Git locally

From the MORPHEUS project root:

```powershell
git init -b main
git status --short
git diff --check
git add .
git status --short
```

Before committing, inspect the staged file list. Confirm that no `.env`, API key, private key,
SQLite database, local `dist/` output, backup directory, log, or personal machine path is staged.

## 3. Run the release checks

```powershell
npm test
npm run test:integration
npm run check:syntax
node scripts/skills.mjs validate
node bin/morpheus.mjs doctor --json
node scripts/build-config.mjs --out "$env:TEMP\morpheus-opencode.jsonc"
```

## 4. Commit and push

Replace the URL with the URL of the empty repository you created:

```powershell
git commit -m "chore: prepare MORPHEUS 0.2.0 for public release"
git remote add origin https://github.com/YOUR_USERNAME/MORPHEUS.git
git push -u origin main
```

## 5. Check GitHub after the push

- Confirm the README renders and the repository license is detected as MIT.
- Confirm the Actions tab starts the CI workflow and that Linux/Windows jobs pass.
- Review the Security tab and enable private vulnerability reporting if available.
- Review repository visibility and branch protection settings.
- Create a `v0.2.0` release only after CI passes on GitHub and the release notes are reviewed.

Do not publish generated OpenCode configs or local plugin directories as defaults. Users should build
those on their own machine. Never commit credentials, personal state, or a local provider key.
