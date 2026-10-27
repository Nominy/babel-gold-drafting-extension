import { readFile, writeFile, rename } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseAnnouncementConfig, normalizeYouTubeVideoId, UPDATE_ANNOUNCEMENT_SCHEMA } from '../src/core/update-announcement.ts';

const usage = `Schedule a release-bundled Gold update announcement (does not build, publish, or change website state):
  npm run announcement:schedule -- --id UPDATE_ID --title "Update title" --description "Explanation" [--youtube URL_OR_ID] --starts-at ISO_DATE [--ends-at ISO_DATE]
  Without --youtube the announcement is a text-only instruction.
  npm run announcement:schedule -- --remove UPDATE_ID
  npm run announcement:schedule -- --list
Dates must include Z or an explicit UTC offset. Reuse an ID to edit its schedule; use a new ID for a new announcement.
An extension update containing the configuration must be installed before it can display.`;
const args = new Map();
for (let i = 2; i < process.argv.length; i++) {
  const key = process.argv[i];
  if (!['--id','--title','--description','--youtube','--starts-at','--ends-at','--remove','--list','--help'].includes(key) || args.has(key)) throw new Error(usage);
  if (key === '--list' || key === '--help') args.set(key, true);
  else {
    if (!process.argv[i + 1] || process.argv[i + 1].startsWith('--')) throw new Error(usage);
    args.set(key, process.argv[++i]);
  }
}
if (args.has('--help')) { console.log(usage); process.exit(0); }
const filename = fileURLToPath(new URL('../src/core/update-announcements.json', import.meta.url));
const config = parseAnnouncementConfig(JSON.parse(await readFile(filename, 'utf8')));
if (args.has('--list')) {
  if (args.size !== 1) throw new Error(usage);
  console.log(JSON.stringify(config, null, 2));
  process.exit(0);
}
let announcements;
if (args.has('--remove')) {
  if (args.size !== 1) throw new Error(usage);
  const id = args.get('--remove');
  if (!config.announcements.some(entry => entry.id === id)) throw new Error(`No announcement with ID ${id}`);
  announcements = config.announcements.filter(entry => entry.id !== id);
} else {
  const id = args.get('--id'), title = args.get('--title'), description = args.get('--description');
  const youtubeVideoId = args.has('--youtube') ? normalizeYouTubeVideoId(args.get('--youtube')) : null;
  if (!id || !title || !description || (args.has('--youtube') && !youtubeVideoId) || !args.get('--starts-at')) throw new Error(usage);
  const entry = { id, title, description, youtubeVideoId, startsAt: args.get('--starts-at'), endsAt: args.get('--ends-at') ?? null };
  announcements = [...config.announcements.filter(previous => previous.id !== id), entry];
}
const next = parseAnnouncementConfig({ schema: UPDATE_ANNOUNCEMENT_SCHEMA, announcements });
const temporary = filename + '.partial';
await writeFile(temporary, JSON.stringify(next, null, 2) + '\n');
await rename(temporary, filename);
console.log(`Saved ${next.announcements.length} announcement(s). Build and distribute the extension update to deliver this schedule. No popup was activated on the website.`);
