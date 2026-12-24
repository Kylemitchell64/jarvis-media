# Search sources

Find Downloads asks qBittorrent's own search, which runs small Python plugins. **Jarvis ships no plugins and no list of sites.** qBittorrent may come with some of its own. Which sources an install uses is up to the person running it, and stays out of this repository.

Use sources you trust, for things you have the right to download: public domain films, Creative Commons work, Linux images, your own files. You are responsible for following the law where you live.

## The folder

Everything about your sources goes in one folder: `search-sources` inside the Jarvis folder (git ignores it), or any folder you name in `downloads.searchSourcesFolder` in `jarvis-config.json` (`SEARCH_SOURCES_DIR` in `.env`). It may be missing or empty. All files are optional:

| File | What it does |
|---|---|
| `*.py` | qBittorrent search plugins. Setup and `server-tools\install-search-plugins.ps1` install them. A plugin is a program that runs on your PC: read it first |
| `sources.json` | `community`: plugin name to the address of its upstream copy, so Jarvis can say when a newer version exists (it never installs one). `switchedOff`: plugins to turn off |
| `jackett-sites.json` | A list of [Jackett](https://github.com/Jackett/Jackett) site ids for `server-tools\install-search-tools.ps1` to add |

```json
{
  "community": { "examplesite": "https://example.org/examplesite.py" },
  "switchedOff": ["oldsite"]
}
```

## What Jarvis does with them

- **Daily** it updates qBittorrent's official plugins through qBittorrent's own updater and compares the ones in `community` with their upstream copy. It does not contact the sites themselves.
- `POST /api/sources/check` test-searches every plugin. One that fails twice in a row is switched off, and one that works again is switched back on. The last report is at `GET /api/sources`.
- Results are untrusted: see the security model in the [README](../README.md).

Do not open issues or pull requests that add plugins, site lists or links to sites.
