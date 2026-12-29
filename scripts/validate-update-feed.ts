/** D22: vpx ./scripts/validate-update-feed.ts <feed-dir> [--platform linux|darwin|win32] */
import { validateGenericFeedDir } from "../electron/core/update/feed-validate";
const dir = process.argv[2];
if (!dir) {
  console.error("usage: validate-update-feed.ts <feed-dir> [--platform linux|darwin|win32]");
  process.exit(2);
}
const flag = process.argv.indexOf("--platform");
const platform = (flag >= 0 ? process.argv[flag + 1] : process.platform) as NodeJS.Platform;
const result = validateGenericFeedDir(dir, platform);
if (result.ok)
  console.log(
    `generic feed OK: ${result.ymlFile} version=${result.manifest?.version} files=${result.manifest?.files.length}`,
  );
else {
  for (const problem of result.problems) console.error(`FAIL: ${problem}`);
}
process.exit(result.ok ? 0 : 1);
