#!/bin/zsh
set -eu
cd "${0:A:h}"
export PATH="$PWD/node_modules/.bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
profile="$PWD/.t3"
mkdir -p "$profile/workflows" "$profile/userdata"
cp examples/workflows/pr-feedback.ts "$profile/workflows/pr-feedback.ts"
node --input-type=module - "$profile/userdata/settings.json" <<'JS'
import fs from 'node:fs';
const file = process.argv[2];
const settings = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
if (!settings.workflowsEnabled) fs.writeFileSync(file, JSON.stringify({...settings, workflowsEnabled: true}, null, 2));
JS
app="$PWD/apps/desktop/.electron-runtime/T3 Code (Dev).app"
if [[ -d "$app" ]] && pgrep -f "dev-runner.ts dev:desktop --home-dir $profile" >/dev/null; then
  exec /usr/bin/open -a "$app"
fi
exec node scripts/dev-runner.ts dev:desktop --home-dir "$profile" --no-seed
