# Roadmap

What is being worked on, what comes after it, and what is only an idea so far. The order can change and there are no dates. What is already released is in the [changelog](../CHANGELOG.md).

A line is removed once it is released. To report a problem or suggest something, open an [issue](https://github.com/Kylemitchell64/jarvis-media/issues).

## Now: fixes

- **Play in Plex opens the title.** On the TV and on phones it should land on that movie or show, not wherever Plex was last.
- **Search opens on the first press.** On the TV the search box and keyboard need a second press today.
- **The remote goes where you expect.** Moving down from search should land on the first result, and other pages with odd jumps get the same care.
- **No visual glitches** when scrolling fast or reloading on the TV.
- **Titles that are not out yet say so.** Unreleased movies get a clear notice instead of search results that cannot be right, and Now in Theaters says when nothing is available yet.

## Next: finding and choosing

- **Search as you type**, with no need to press Search.
- **Library filter by drive or computer**, for libraries spread over more than one.
- **Fuller pages for titles you have:** the same description, genres and cast as in search, and which computer or drive the title is on.
- **Thumbs up and thumbs down** on every title, used for Recommended for you, and shared with Plex where Plex allows it.
- **Hold a title for quick choices:** add it to My List, or do not recommend it. A title you turn down leaves the rows and is not suggested again, but search still finds it.
- **Artwork behind title pages** instead of plain black, with text that stays easy to read.

## Later

- **Holiday episodes.** Shortly before a holiday, Jarvis offers the holiday episodes of the shows you watch, and asks again on the day. A seasonal icon in the header lists them, to add all at once, by show or one by one. A show's page gets a button for its holiday episodes too.
- **Connection check in the apps.** If Tailscale is off on the device you are using, Jarvis says so and helps you turn it on.
- **Better Jellyfin setup:** skipping intros and credits, and a look at which plugins are worth having.
- **One installer for Windows** in place of the ZIP and script.

## Ideas

Not decided, and some may never happen.

- IMDb and Rotten Tomatoes ratings
- Subtitles from OpenSubtitles
- Plex watchlist and My List kept in step
- Android phones as extra storage
- A Raspberry Pi as a travel player, or as a small status screen
- Several computers that share one library with no main server
