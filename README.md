# Bug Reports

A Discord bot that takes bug reports and gives staff a menu to work through them. One copy of the bot serves
several servers, and each server has its own bug list, numbering, channels and staff.

## Commands

| Command | Who | What it does |
| --- | --- | --- |
| `/bugreport` | Everyone, in any channel | Opens the report form. |
| `/reportbutton` | Manage Messages or report staff | Posts a button that opens the same form. It deletes itself after one report. Add `keep:True` to leave it up. |
| `/bugsettings` | Manage Server | Picks the server's style, its channels and who counts as staff. |
| `/resettesting` | The alpha testing server's owner, only there | Ends a testing period. See below. |

Discord hides `/reportbutton` from people without Manage Messages. To show it to other staff, change it under
**Server Settings > Integrations**.

## Styles

Each server has a style, which you pick in `/bugsettings`. The form is the same in all of them.

| | Support | Testing | Alpha testing |
| --- | --- | --- | --- |
| **Channels** | Report button, staff reports, staff logs | One bug channel | One bug channel |
| **Who sees reports** | Staff | Everyone, with a thread on each | Everyone, with a thread on each |
| **Buttons** | Test, Info, Devs, Put on Notion, Fixed, Remove, Reward | Bug Fixed, Deployed, Regression, Remove | Remove bug |
| **Who can press them** | Staff | Staff | Developers, or whoever reported the bug |
| **DMs to the reporter** | Questions, fixed and removed | None | When a developer removes their bug |

The report button is a message the bot keeps at the bottom of its channel. In testing and alpha testing, the reports go
in that same channel, above the button.

`/bugsettings` lists any permissions the bot is missing. In the channel with the button, turn off Send Messages for
@everyone and allow it for the bot's role. If reports go there too, turn on Send Messages in Threads for @everyone.

## How a report moves

Every report is saved to the database first, with up to 10 images, videos, `.txt` or `.log` files posted alongside it.
If Discord is down, the report is posted the next time the bot starts, unless it's over a month old by then. Closed reports always stay in the database, but
their files only exist on Discord.

**Support**

1. The report goes to staff reports.
2. **Test**, **Info**, **Devs** and **Put on Notion** change its status. **Info** DMs a question to the reporter, and
   their answer moves the card to the bottom of the channel and pings whoever asked.
3. **Fixed** and **Remove** move the card to the staff logs and DM the reporter. **Remove** asks for a reason and has a
   "Don't notify" option. Spam never sends a DM.
4. **Reward** in the logs marks the report as worth rewarding.

**Testing**

1. **Bug Fixed** marks the post as waiting to be deployed.
2. **Deployed** deletes the post and its thread. **Regression** opens the bug again.
3. **Remove** asks to confirm, then deletes the post and its thread.

**Alpha testing**

- When a developer presses **Remove bug**, it asks for a reason, such as fixed or already reported, and DMs the reporter.
- When the reporter presses it, it only asks to confirm.
- Both delete the post and its thread.

## Resetting the alpha testing server

`/resettesting` shows what it's about to do and waits for a button press. Then it:

1. Posts how many bug reports, feedback posts and question posts each person made. Bug reports count from the last reset.
2. Deletes every post in the feedback and question forums, and removes the open bugs.
3. Deletes and remakes `#general` and `#test-1` to `#test-5` with the same settings and position.
4. Moves `#changelog` to the archive category, hides it, names it after its last post (such as `6-26-changelog`), and
   makes a new one.
5. DMs and kicks everyone without the `dank` or `long term tester` role. Bots and the owner stay.
6. Posts a summary, including anything that failed.

It checks everything first. If a channel or role is missing, or two match, it lists the problem and changes nothing.
The bot needs Administrator there, and its role has to be above the testers' roles. The forum and log channel IDs are in
`src/reset/plan.ts`.

It finds members by searching for each letter, because listing them needs the Server Members Intent, which Discord
reviews for larger bots. That takes about 30 seconds.

## Run it

Needs Node 24 and Docker.

1. `npm install`
2. Copy `example-env` to `.env` and `example-config.json` to `config.json`, then fill them in. The bot ignores
   servers that aren't in `guildIds`.
3. `docker compose up -d`
4. `npm run db:migrate`
5. `npm run deploy` to register the commands. Run it again after changing a command or adding a server.
6. `npm start`, then run `/bugsettings` in each server.

`npm test` runs against the database in `.env` and removes what it adds. It doesn't connect to Discord.

## Import from the old bots

Stop the old bots, and add the bot to both servers. Then run this once per old database:

```sh
npm run import -- --from postgresql://user:password@127.0.0.1:5433/database \
  --guild <server ID> --style support --reports <old reports channel ID> \
  --logs <logs channel ID> --button <report button channel ID> \
  --staff <user ID>,<user ID> --dry-run
```

For a testing server, use `--style testing` and leave out `--logs` and `--button`. Everything stays in the
`--reports` channel.

`--dry-run` prints the totals without saving. Remove it to import. The old database and messages aren't changed.

- Reports keep their numbers, and the buttons on the old messages keep working if the same bot account posted them.
- Reports staff never touched are closed once they're 6 months old. Change that with `--months`.
- Open reports without a usable message, such as ones another bot account posted, get a new card when the bot starts.
  Ones over a month old are closed instead, without a post or a DM.

## Code

- `src/ui`: DisUI helpers and a small version of Dank Memer's `menu()`.
- `src/reports`: the form, the staff card, DMs and files.
- `src/reset`: `/resettesting`.
- `src/style.ts`: what each server style is called and which channels it uses.
- `src/sticky.ts`: the message with the report button.
- `src/settings.ts`, `src/commands.ts` and `src/router.ts`: settings, slash commands and where button presses go.
- `npm run typecheck`, `npm run lint` and `npm run format` check the code. Node runs the TypeScript directly, so
  there's no build step.
