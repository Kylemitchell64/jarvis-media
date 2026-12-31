# Captions without descriptions

Captions made for people who cannot hear often describe sounds and actions: `[door slams]`, `(sighs)`. Jarvis can take those out of English captions and leave what is said. It is off until the owner turns it on: **Settings > Downloads > Captions**, or `captions.removeDescriptions` in the config.

It covers the films and shows Plex lists: what is there already, and each new download a minute or two after Plex was told about it, before older titles still to be done.

## What to do in Plex

- **A caption file that was beside the video** is cleaned in place. If it was already your choice in Plex, there is nothing to do.
- **Captions inside the video** cannot be changed without rewriting it, and Jarvis never does that. It puts a cleaned file beside the video, `<video>.en.srt` (or `.en.ass`). The track inside is still listed too, and Plex does not document which of the two it prefers. **So you may have to pick the new one once for a title**: in the player's subtitle menu, the English one marked as external. Plex [keeps to a choice made by hand](https://support.plex.tv/articles/204985278-account-audio-subtitle-language-settings/).
- Plex shows captions by itself only when "Automatically Select Audio and Subtitle Tracks" and a subtitle mode are set in the account.

## What goes and what stays

Losing a spoken word is worse than leaving a description, so when it is not clear, the text stays. The exception is short text in square brackets. It is taken to be a description, because that is what those brackets are nearly always for, so a rare spoken or on-screen line in them can go. The original file, or the track inside the video, still has it.

| | |
|---|---|
| Text in `( )` | Goes only when it has the shape of a description: `(sighs)`, `(door slams)`, `(Ann begins humming)`, `(Ann and Ben laughing)`. Whole sentences (`(He cries every night.)`), short replies (`(Hello)`) and asides (`(a lot)`) stay |
| Text in `[ ]` | Goes, also over two lines or beside speech. Stays when it is easily told to be speech (`[Stop crying.]`, `[Hello]`, `[The door is open]`, `[Call the police]`) or has no words (`[12]`) |
| Descriptions without brackets | Go only when the whole caption is in capitals and ends in a sound (`DOORBELL CHIMES`), in a file that is not all capitals. Commands, titles and things stay (`STOP SINGING`, `KEEPER OF THE RINGS`, `WEDDING RINGS`). In ordinary writing they cannot be told from speech, so they stay |
| Speaker labels (`ANN:`) | Stay. One goes when all it introduced went |
| Lyrics (`♪ … ♪`) | Stay. Notes without words go |

Times, order, styling and encoding stay as they were. SRT, WebVTT and ASS/SSA files are cleaned, and SRT, ASS, WebVTT and MP4 text tracks are taken out of videos.

## What is skipped

- **Captions that are pictures** (PGS, VobSub), as on most discs: there is no text to clean. Settings shows how many titles that is.
- Other languages, forced captions inside a video, and videos with a plain English track that has no descriptions: choose that one in Plex.
- **Captions with no language stated that may not be English.** A caption file without a language in its name (`Film.srt`), or the only text track without one inside a video, is used when its words are clearly English. A track titled "English" counts as English. When a video has several tracks without a language and none says English, none is used. Settings shows how many were skipped; naming the file `Film.en.srt` settles it.
- Caption files in a `Subs` folder.
- **A caption file that is part of a download qBittorrent still lists**, because qBittorrent would take the changed file for damaged. It is cleaned within an hour after the download leaves the list (`downloads.seedRemoveMinutes`; with `0` that never happens).
- **Titles on another computer**, which are mounted read-only. A computer with its own Plex cleans its own. A contributor ([DEVICES.md](DEVICES.md)) cannot tell whether somebody is watching, so nothing is cleaned there.

## While somebody watches

Nothing runs while anything plays in Plex, Jellyfin or Live TV, a pause included, or while another computer reads a file from here. If Jarvis cannot tell, it waits. Taking captions out means reading the whole video once. That happens one video at a time, at the lowest priority and no faster than 40 times playing speed, without decoding picture or sound. When somebody starts to watch, it stops within a few seconds, and that video is begun again later. Files that were done are remembered in `data/captions.json` and not read again unless they change. ffmpeg comes with Jellyfin; without it only caption files are cleaned.

## Getting the original back

The original of a cleaned file is beside it as `<name>.jarvis-original`. Players do not see it. Rename it to the old name, over the cleaned file, and Jarvis leaves it alone from then on, as long as the title stays where it is. A file Jarvis made for a video can simply be deleted; it is not made again unless the video changes or moves. Turning the switch off stops the work and changes nothing back.

When a title is deleted in Jarvis, the originals and the files Jarvis made for it go too.

**A title moved to another drive is treated as new.** A caption file you put back may be cleaned again there, and one you deleted may be made again. A file Jarvis made before the move counts as yours after it: it is not replaced when the video changes, and may stay behind when the title is deleted.
