![Preview](screenshots/damage-v2.png)

## Features
- **Time-segment damage**: pick start/end minutes and see each player's physical / magic / true damage to champions in that window (or damage taken), drawn as in-client bars
- **Works in ARAM Mayhem** and other modes the public Riot API does not support, via Riot's SGP service
- **Items held at segment end**, reconstructed from purchase / sell / combine / shop-undo events — not the final build
- **Pings tab**: per-player counts for all 14 ping types with official icons
- **Spell Casts tab**: per-player D/F/Q/W/E/R cast counts with official spell icons
- **PNG export** for all three tabs, ready to share
- Entry button on the match detail page auto-detects the match — no game ID typing
- 5 languages: 繁體中文 / 简体中文 / English / 日本語 / 한국어, auto-detected from the client

## Install
1. Download the latest release from the post
2. Extract it into your Pengu Loader `plugins` folder
3. Restart the League client

## Usage
1. Open any match from your match history — the detail page with the scoreboard.
2. Look at the **empty area on the right side** of the page: there is a gold **Teamfight Damage** button ([see screenshot](screenshots/entry-v2.png)). Click it; the plugin detects this match automatically.
3. Adjust the start/end minutes and press **Query**, or switch to the **Pings** ([screenshot](screenshots/pings-v2.png)) / **Spell Casts** ([screenshot](screenshots/casts-v2.png)) tabs.
4. `Ctrl+Shift+D` toggles the panel. It hides automatically during champ select and in game.

> Time resolution is 1 minute (timeline frames): 41.0–41.5 computes the 41–42 minute frames. Pings and spell casts are full-game totals, since the timeline has no ping/cast events.

Exported PNG examples: [damage](screenshots/chart-damage.png) · [pings](screenshots/chart-pings.png) · [spell casts](screenshots/chart-casts.png)

## Settings
Language can be switched in the panel's top-right dropdown; the choice is remembered. No other configuration needed.

## Support
Questions or bugs: reply in this thread or open an issue on GitHub.
